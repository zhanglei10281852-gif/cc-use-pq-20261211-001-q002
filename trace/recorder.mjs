import { anchorClock, observeClock, packetTime, startClock } from './clock.mjs';
import { selectCalibration } from '../optics/calibration.mjs';
import { estimateSpectrum } from '../optics/estimate.mjs';

export const MAX_EVENTS = 20_000;
const CANCEL_REASONS = ['operator', 'lamp-interlock', 'power-transition'];

export function emptyRecorder() {
  return {
    cursor: 0,
    device: null,
    currentBoot: null,
    boots: [],
    active: null,
    cycleKeys: {},
    cycles: [],
    events: [],
    endOfCapture: false
  };
}

function point(packet, clock) {
  return {
    offset: packet.offset,
    end: packet.end,
    seq: packet.seq,
    digest: packet.digest,
    time: packetTime(clock, packet)
  };
}

function recordCycle(state, status, closure, detail) {
  const { passes, ...window } = state.active;
  state.cycles.push({ ...window, passes, status, closure, ...detail });
  state.active = null;
}

function interrupt(state, reason, offset, end, extra = {}) {
  if (!state.active) {
    return;
  }
  recordCycle(state, 'interrupted', { reason, offset, end }, extra);
}

function rideBoot(state, packet) {
  if (state.boots.some(boot => boot.boot === packet.boot)) {
    return 'boot-id-reused';
  }
  const identity = packet.body;
  if (state.device !== null && state.device !== identity.device) {
    return 'foreign-device';
  }
  const previous = state.boots.at(-1);
  interrupt(state, 'reboot', packet.offset, packet.end);
  if (previous && previous.endedAt === null) {
    previous.endedAt = packet.offset;
    previous.endReason = 'reboot';
  }
  const clock = startClock(packet);
  const boot = {
    boot: packet.boot,
    identity,
    opened: point(packet, clock),
    endedAt: null,
    endReason: null
  };
  state.boots.push(boot);
  state.currentBoot = { ...boot, clock };
  state.device = identity.device;
  return 'boot';
}

function beginCycle(state, packet, catalog, details) {
  const { cycle, revision, exposureUs, channels, repeats } = packet.body;
  const boot = state.currentBoot;
  const key = boot.boot + ':' + cycle;
  details.cycleKey = key;
  if (Object.hasOwn(state.cycleKeys, key)) {
    return 'cycle-id-reused';
  }
  interrupt(state, 'overlapping-window', packet.offset, packet.end);
  const calibration = selectCalibration(catalog, boot.identity, revision);
  state.active = {
    key,
    boot: boot.boot,
    cycle,
    revision,
    exposureUs,
    channels,
    repeats,
    begin: point(packet, boot.clock),
    passes: []
  };
  state.cycleKeys[key] = packet.offset;
  if (!calibration || calibration.channels.length !== channels) {
    const reason = calibration ? 'channel-layout' : 'calibration-unavailable';
    interrupt(state, reason, packet.offset, packet.end);
    return reason;
  }
  return 'window-open';
}

function takeAdc(state, packet, details) {
  const window = state.active;
  if (!window || window.cycle !== packet.body.cycle) {
    return 'unmatched-adc';
  }
  details.cycleKey = window.key;
  const { pass, readings } = packet.body;
  if (pass !== window.passes.length || pass > window.repeats) {
    interrupt(state, 'adc-pass-order', packet.offset, packet.end);
    return 'adc-pass-order';
  }
  if (readings.length !== window.channels) {
    interrupt(state, 'adc-channel-layout', packet.offset, packet.end);
    return 'adc-channel-layout';
  }
  window.passes.push({
    pass,
    readings,
    evidence: point(packet, state.currentBoot.clock)
  });
  return 'adc';
}

function endCycle(state, packet, catalog, details) {
  const window = state.active;
  if (!window || window.cycle !== packet.body.cycle) {
    return 'unmatched-close';
  }
  const boot = state.currentBoot;
  details.cycleKey = window.key;
  const closure = point(packet, boot.clock);
  if (packet.name === 'CANCEL') {
    recordCycle(state, 'cancelled', { ...closure, reason: CANCEL_REASONS[packet.body.reason - 1] }, {});
    return 'cancel';
  }
  if (window.passes.length !== window.repeats + 1) {
    recordCycle(state, 'interrupted', { ...closure, reason: 'incomplete-window' }, {});
    return 'incomplete-window';
  }
  const calibration = selectCalibration(catalog, boot.identity, window.revision);
  const estimate = estimateSpectrum(window, calibration);
  recordCycle(state, estimate.status, { ...closure, reason: 'sealed' }, { estimate });
  return estimate.status === 'usable' ? 'seal-usable' : 'seal-rejected';
}

function shutdown(state, packet) {
  const last = state.boots.at(-1);
  last.endedAt = packet.offset;
  last.endReason = 'shutdown';
  interrupt(state, 'shutdown', packet.offset, packet.end);
  state.currentBoot = null;
  return 'shutdown';
}

function handlePacket(state, packet, catalog, details) {
  if (packet.name === 'BOOT' && !packet.fault &&
      (!state.currentBoot || state.currentBoot.boot !== packet.boot)) {
    return rideBoot(state, packet);
  }
  const boot = state.currentBoot;
  if (!boot || boot.boot !== packet.boot) {
    return packet.fault ?? 'inactive-boot';
  }
  const movement = observeClock(boot.clock, packet);
  if (movement.kind !== 'advance') {
    if (movement.kind === 'sequence-conflict' || movement.kind === 'ambiguous-tick') {
      interrupt(state, movement.kind, packet.offset, packet.end);
    }
    return movement.kind;
  }
  if (movement.missing > 0) {
    details.missing = movement.missing;
    interrupt(state, 'sequence-gap', packet.offset, packet.end, { missing: movement.missing });
    boot.clock.anchor = null;
  }
  if (packet.fault || packet.name === 'BOOT') {
    const reason = packet.fault ?? 'boot-id-reused';
    interrupt(state, reason, packet.offset, packet.end);
    return reason;
  }
  switch (packet.name) {
    case 'SYNC':
      return anchorClock(boot.clock, packet) ? 'sync' : 'sync-disagreement';
    case 'BEGIN':
      return beginCycle(state, packet, catalog, details);
    case 'ADC':
      return takeAdc(state, packet, details);
    case 'SEAL':
    case 'CANCEL':
      return endCycle(state, packet, catalog, details);
    case 'SHUTDOWN':
      return shutdown(state, packet);
    default:
      throw new Error('decoder emitted an unhandled packet');
  }
}

export function applyEvent(state, event, catalog) {
  if (state.endOfCapture || event.offset !== state.cursor || event.end <= event.offset) {
    throw new Error('event does not continue the committed recorder cursor');
  }
  if (state.events.length >= MAX_EVENTS) {
    throw new Error('capture exceeds the forensic event limit');
  }
  if (event.type === 'discarded-bytes') {
    interrupt(state, 'discarded-bytes', event.offset, event.end);
    if (state.currentBoot) {
      state.currentBoot.clock.anchor = null;
    }
    state.events.push({ ...event });
  } else {
    const { body, ...header } = event;
    const details = {};
    const outcome = handlePacket(state, event, catalog, details);
    const boot = state.currentBoot;
    const accepted = boot?.boot === event.boot && boot.clock.digest === event.digest &&
      outcome !== 'retry' && outcome !== 'boot-id-reused';
    state.events.push({
      ...header,
      ...details,
      outcome,
      time: accepted ? packetTime(boot.clock, event) : null
    });
  }
  state.cursor = event.end;
}

export function finishCapture(state, length) {
  if (state.cursor !== length || state.endOfCapture) {
    throw new Error('capture can only close once at the exact end');
  }
  interrupt(state, 'capture-ended', length, length);
  state.endOfCapture = true;
}
