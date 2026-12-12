import { DRIFT_PPM, HOLDOVER_TICKS } from './clock.mjs';

export const TIMING_SCHEMA = 1;
export const MAX_TIMING_BYTES = 4 * 1024 * 1024;
export const MAX_TIMING_OBSERVATIONS = 4096;
const MAX_UTC_US = 4_102_444_800_000_000n;
const MIN_UTC_US = 946_684_800_000_000n;
const MAX_INTERVAL_US = 60_000_000n;

function object(value, where, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(where + ' must be an object');
  }
  if (Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error(where + ' contains an unknown field');
  }
}

function integer(value, min, max, where) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(where + ' is out of range');
  }
  return value;
}

function bigInteger(field, where) {
  if (typeof field !== 'string' || !/^[1-9]\d*$/.test(field)) {
    throw new Error(where + ' must be a decimal string');
  }
  let value;
  try {
    value = BigInt(field);
  } catch {
    throw new Error(where + ' is not a valid integer');
  }
  if (value < MIN_UTC_US || value > MAX_UTC_US) {
    throw new Error(where + ' is outside the accepted UTC epoch');
  }
  return value;
}

function readObservation(value, index) {
  const where = 'observations[' + index + ']';
  object(value, where, ['boot', 'tick', 'utcStartUs', 'utcEndUs']);
  const boot = integer(value.boot, 1, 0xffffffff, where + '.boot');
  const tick = integer(value.tick, 0, 0xffffffff, where + '.tick');
  const start = bigInteger(value.utcStartUs, where + '.utcStartUs');
  const end = bigInteger(value.utcEndUs, where + '.utcEndUs');
  if (end <= start || end - start > MAX_INTERVAL_US) {
    throw new Error(where + ' has an invalid measured UTC interval');
  }
  return { boot, tick, utcStartUs: start, utcEndUs: end };
}

export function loadTimingEvidence(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_TIMING_BYTES) {
    throw new Error('timing evidence exceeds the input limit');
  }
  const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  object(parsed, 'timing evidence', ['schema', 'device', 'observations']);
  if (parsed.schema !== TIMING_SCHEMA) {
    throw new Error('expected schema ' + TIMING_SCHEMA + ' timing evidence');
  }
  const device = integer(parsed.device, 1, 0xffffffff, 'timing evidence.device');
  if (!Array.isArray(parsed.observations) || parsed.observations.length === 0 ||
      parsed.observations.length > MAX_TIMING_OBSERVATIONS) {
    throw new Error('timing evidence requires 1 to ' + MAX_TIMING_OBSERVATIONS + ' observations');
  }
  return { schema: TIMING_SCHEMA, device, observations: parsed.observations.map(readObservation) };
}

export function driftAllowanceUs(elapsedTicks) {
  return BigInt(Math.ceil((elapsedTicks * 1000) * DRIFT_PPM / 1_000_000));
}

export function projectInterval(observation, targetElapsed) {
  const elapsedAt = observation.elapsed;
  const deltaTicks = targetElapsed - elapsedAt;
  if (deltaTicks < 0 || deltaTicks > HOLDOVER_TICKS) {
    return null;
  }
  const deltaUs = BigInt(deltaTicks * 1000);
  const allowance = driftAllowanceUs(deltaTicks);
  return {
    start: (observation.utcStartUs + deltaUs) - allowance,
    end: (observation.utcEndUs + deltaUs) + allowance
  };
}

function bigAbs(value) {
  return value < 0n ? -value : value;
}

// Two time measurements agree when the shift between their centers is no larger
// than the sum of the calibrator interval radius, the reference uncertainty and
// the 50 ppm drift accumulated across the separating ticks.
export function measurementsAgree(observation, referenceElapsed, referenceCenter, referenceUncertainty) {
  const deltaTicks = Math.abs(observation.elapsed - referenceElapsed);
  if (deltaTicks > HOLDOVER_TICKS) {
    return null;
  }
  const shift = bigAbs(
    ((observation.utcStartUs + observation.utcEndUs) / 2n) +
    BigInt((referenceElapsed - observation.elapsed) * 1000) -
    referenceCenter
  );
  const radius = (observation.utcEndUs - observation.utcStartUs + 1n) / 2n;
  const tolerance = radius + BigInt(referenceUncertainty) + driftAllowanceUs(deltaTicks);
  return shift <= tolerance;
}

export function intervalsOverlap(first, second) {
  return first.start <= second.end && second.start <= first.end;
}

export function intersectIntervals(intervals) {
  if (intervals.length === 0) {
    throw new Error('cannot intersect an empty interval set');
  }
  return intervals.slice(1).reduce(
    (acc, item) => ({
      start: item.start > acc.start ? item.start : acc.start,
      end: item.end < acc.end ? item.end : acc.end
    }),
    { start: intervals[0].start, end: intervals[0].end }
  );
}
