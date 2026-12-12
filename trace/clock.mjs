const HALF_COUNTER = 0x80000000;
export const MODULUS = 0x100000000;
const TICK_US = 1000;
export const HOLDOVER_TICKS = 900_000;
export const DRIFT_PPM = 50;

function forwardDistance(previous, current) {
  return (current - previous) >>> 0;
}

export function startClock(packet) {
  return {
    seq: packet.seq,
    digest: packet.digest,
    rawTick: packet.tick,
    ticks: 0,
    anchor: null
  };
}

export function observeClock(clock, packet) {
  const distance = forwardDistance(clock.seq, packet.seq);
  if (distance === 0) {
    return { kind: packet.digest === clock.digest ? 'retry' : 'sequence-conflict' };
  }
  if (distance >= HALF_COUNTER) {
    return { kind: 'stale-sequence' };
  }
  const elapsed = forwardDistance(clock.rawTick, packet.tick);
  if (elapsed >= HALF_COUNTER) {
    return { kind: 'ambiguous-tick' };
  }
  if (!Number.isSafeInteger(clock.ticks + elapsed)) {
    throw new Error('elapsed tick counter overflow');
  }
  clock.seq = packet.seq;
  clock.digest = packet.digest;
  clock.rawTick = packet.tick;
  clock.ticks += elapsed;
  return { kind: 'advance', missing: distance - 1 };
}

function fromAnchor(anchor, ticks) {
  const elapsed = ticks - anchor.ticks;
  if (elapsed < 0 || elapsed > HOLDOVER_TICKS) {
    return null;
  }
  const deltaUs = elapsed * TICK_US;
  return {
    utcUs: String(BigInt(anchor.utcUs) + BigInt(deltaUs)),
    uncertaintyUs: anchor.uncertaintyUs + Math.ceil(deltaUs * DRIFT_PPM / 1_000_000),
    anchorOffset: anchor.offset
  };
}

export function currentTime(clock) {
  return clock.anchor ? fromAnchor(clock.anchor, clock.ticks) : null;
}

export function anchorClock(clock, packet) {
  const oldTime = currentTime(clock);
  const nextTime = BigInt(packet.body.utcUs);
  if (oldTime) {
    const oldCenter = BigInt(oldTime.utcUs);
    const oldError = BigInt(oldTime.uncertaintyUs);
    const nextError = BigInt(packet.body.uncertaintyUs);
    if (nextTime + nextError < oldCenter - oldError ||
        nextTime - nextError > oldCenter + oldError) {
      return false;
    }
  } else if (clock.anchor && nextTime < BigInt(clock.anchor.utcUs)) {
    return false;
  }
  clock.anchor = {
    ticks: clock.ticks,
    offset: packet.offset,
    utcUs: packet.body.utcUs,
    uncertaintyUs: packet.body.uncertaintyUs
  };
  return true;
}

export function packetTime(clock, packet) {
  return {
    rawTick: packet.tick,
    elapsedTicks: clock.ticks,
    wraps: Math.floor((clock.ticks - packet.tick + MODULUS - 1) / MODULUS),
    utc: currentTime(clock)
  };
}
