import { MAX_CAPTURE_BYTES, sha256, readCapture } from '../wire/frame.mjs';
import { readRegular } from './checkpoints.mjs';

export function matchCapture(entry, capturePath) {
  const bytes = readRegular(capturePath, MAX_CAPTURE_BYTES);
  const identity = entry.body.identity.capture;
  if (bytes.length !== identity.length || sha256(bytes) !== identity.sha256) {
    throw new Error('witness capture does not match the committed source');
  }
  return bytes;
}

export function indexedEvent(events, point) {
  let left = 0;
  let right = events.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (events[mid].offset < point.offset) {
      left = mid + 1;
    } else {
      right = mid;
    }
  }
  const event = events[left];
  if (!event || event.offset !== point.offset || event.end !== point.end) {
    throw new Error('cycle evidence does not resolve to an exact indexed event');
  }
  return event;
}

export function decodeSpan(bytes, event) {
  const span = bytes.subarray(event.offset, event.end);
  const digest = sha256(span);
  if (event.type === 'discarded-bytes') {
    return {
      offset: event.offset,
      end: event.end,
      digest,
      type: event.type,
      hex: null,
      reasons: event.candidates
    };
  }
  if (event.digest !== digest) {
    throw new Error('source bytes disagree with the indexed packet at ' + event.offset);
  }
  const [packet, ...extra] = readCapture(span);
  if (packet.type !== 'packet' || extra.length !== 0 || packet.end !== span.length ||
      packet.seq !== event.seq || packet.boot !== event.boot || packet.tick !== event.tick ||
      packet.name !== event.name || packet.fault !== event.fault) {
    throw new Error('indexed frame disagrees with the source at ' + event.offset);
  }
  return {
    offset: event.offset,
    end: event.end,
    digest,
    type: event.type,
    hex: span.toString('hex'),
    packet: {
      name: packet.name,
      boot: packet.boot,
      seq: packet.seq,
      tick: packet.tick,
      body: packet.body ?? null,
      fault: packet.fault ?? null
    }
  };
}

export function collectPoints(cycle) {
  const points = [{ role: 'begin', evidence: cycle.begin }];
  for (const pass of cycle.passes) {
    points.push({ role: pass.pass === 0 ? 'dark' : 'light-' + pass.pass, evidence: pass.evidence });
  }
  if (cycle.closure && cycle.closure.end > cycle.closure.offset) {
    points.push({ role: 'closure', evidence: cycle.closure });
  }
  return points;
}

function comparePoint(cycle, role, point, witness) {
  if (point.digest && point.digest !== witness.digest) {
    throw new Error('saved sampling point digest disagrees with the source');
  }
  if (role === 'begin' && (witness.packet?.name !== 'BEGIN' ||
      witness.packet.body?.cycle !== cycle.cycle ||
      witness.packet.body.revision !== cycle.revision ||
      witness.packet.body.exposureUs !== cycle.exposureUs ||
      witness.packet.body.channels !== cycle.channels ||
      witness.packet.body.repeats !== cycle.repeats)) {
    throw new Error('saved sampling window disagrees with its BEGIN packet');
  }
  if (role === 'dark' || role.startsWith('light-')) {
    const pass = role === 'dark' ? 0 : Number(role.slice('light-'.length));
    if (witness.packet?.name !== 'ADC' || witness.packet.body?.cycle !== cycle.cycle ||
        witness.packet.body.pass !== pass ||
        JSON.stringify(witness.packet.body.readings) !== JSON.stringify(cycle.passes[pass].readings)) {
      throw new Error('saved optical readings disagree with their ADC packet');
    }
  }
  if (role === 'closure' && ['usable', 'rejected', 'cancelled'].includes(cycle.status)) {
    const expected = cycle.status === 'cancelled' ? 'CANCEL' : 'SEAL';
    if (witness.packet?.name !== expected || witness.packet.body?.cycle !== cycle.cycle) {
      throw new Error('saved closure disagrees with its closing packet');
    }
  }
}

export function resolveAnchors(events, bytes, points) {
  const offsets = new Set();
  const anchors = [];
  for (const { evidence, source } of points) {
    const offset = evidence.time?.utc?.anchorOffset;
    if (offset === undefined || offsets.has(offset)) {
      continue;
    }
    const event = events.find(candidate => candidate.offset === offset);
    if (!event || event.name !== 'SYNC' || event.outcome !== 'sync' ||
        offset > source.offset || event.boot !== source.packet?.boot) {
      throw new Error('saved anchor does not resolve to an accepted SYNC packet');
    }
    offsets.add(offset);
    anchors.push(decodeSpan(bytes, event));
  }
  return anchors;
}

export function witnessCycle(entry, capturePath, key) {
  if (!entry) {
    throw new Error('case has no committed checkpoint');
  }
  const bytes = matchCapture(entry, capturePath);
  const { active, cycles, events, cursor } = entry.body.state;
  const cycle = cycles.find(candidate => candidate.key === key) ?? (active?.key === key ? active : null);
  if (!cycle) {
    throw new Error('no cycle with that key in the committed evidence');
  }
  const points = collectPoints(cycle).map(({ role, evidence }) => {
    const event = indexedEvent(events, evidence);
    const source = decodeSpan(bytes, event);
    comparePoint(cycle, role, evidence, source);
    return { role, evidence, source };
  });
  return {
    schema: 1,
    checkpoint: entry.hash,
    capture: entry.body.identity.capture,
    key,
    status: cycle.status ?? 'open',
    examinedEnd: cursor,
    points,
    anchorSources: resolveAnchors(events, bytes, points),
    terminalOffset: cycle.closure?.reason === 'capture-ended' ? cycle.closure.offset : null
  };
}
