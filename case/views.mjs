function requireCase(entry) {
  if (!entry) {
    throw new Error('case has no committed checkpoint');
  }
  return entry.body.state;
}

function increment(counts, key) {
  counts[key] = (counts[key] ?? 0) + 1;
}

function duration(cycle) {
  const first = cycle.begin.time.elapsedTicks;
  const last = cycle.closure.time?.elapsedTicks;
  return last === undefined ? null : last - first;
}

function timing(cycle) {
  if (!cycle.closure.time?.utc || !cycle.begin.time.utc) {
    return 'unbounded';
  }
  if (cycle.closure.time.utc.anchorOffset !== cycle.begin.time.utc.anchorOffset) {
    return 'anchor-changed';
  }
  return 'anchored';
}

function cycleSummary(cycle) {
  return {
    key: cycle.key,
    status: cycle.status,
    reason: cycle.closure.reason,
    calibrationRevision: cycle.revision,
    beginOffset: cycle.begin.offset,
    endOffset: cycle.closure.end,
    durationTicks: duration(cycle),
    timing: timing(cycle),
    value: cycle.estimate?.value ?? null,
    flags: cycle.estimate?.flags ?? []
  };
}

function summarizeBoots(state) {
  const counts = new Map();
  for (const cycle of state.cycles) {
    const statuses = counts.get(cycle.boot) ?? {};
    increment(statuses, cycle.status);
    counts.set(cycle.boot, statuses);
  }
  return state.boots.map(boot => ({
    ...boot,
    cycles: counts.get(boot.boot) ?? {},
    atCaptureEnd: boot.endedAt === null && state.endOfCapture
  }));
}

function summarizeEvents(events) {
  const outcomes = {};
  let discardedBytes = 0;
  let unseenPackets = 0;
  for (const event of events) {
    if (event.type === 'discarded-bytes') {
      discardedBytes += event.end - event.offset;
    } else {
      increment(outcomes, event.outcome);
      unseenPackets += event.missing ?? 0;
    }
  }
  return { outcomes, discardedBytes, unseenPackets };
}

export function report(entry) {
  const state = requireCase(entry);
  return {
    schema: 1,
    inputs: entry.body.identity,
    device: state.device,
    bytesExamined: state.cursor,
    complete: state.endOfCapture,
    boots: summarizeBoots(state),
    cycles: state.cycles.map(cycleSummary),
    openWindow: state.active ? {
      key: state.active.key,
      beginOffset: state.active.begin.offset,
      passesObserved: state.active.passes.length,
      passesExpected: state.active.repeats + 1
    } : null,
    telemetry: summarizeEvents(state.events)
  };
}

function firstIntersecting(events, offset) {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (events[mid].end <= offset) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

export function audit(entry, offset, limit) {
  const state = requireCase(entry);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > state.cursor) {
    throw new Error('audit offset is beyond committed evidence');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('audit page size must be between 1 and 1000');
  }
  const index = firstIntersecting(state.events, offset);
  const events = state.events.slice(index, index + limit);
  const continuation = index + events.length < state.events.length ? events.at(-1).end : null;
  return {
    schema: 1,
    checkpoint: entry.hash,
    examinedEnd: state.cursor,
    complete: state.endOfCapture,
    events,
    continuation
  };
}

export function explain(entry, key) {
  const state = requireCase(entry);
  const cycle = state.cycles.find(item => item.key === key);
  if (cycle) {
    return {
      schema: 1,
      checkpoint: entry.hash,
      summary: cycleSummary(cycle),
      evidence: {
        begin: cycle.begin,
        passes: cycle.passes,
        closure: cycle.closure,
        estimate: cycle.estimate ?? null,
        missing: cycle.missing ?? null
      }
    };
  }
  if (state.active?.key === key) {
    return {
      schema: 1,
      checkpoint: entry.hash,
      summary: { key, status: 'open' },
      evidence: { begin: state.active.begin, passes: state.active.passes, closure: null }
    };
  }
  throw new Error('no cycle with that key in the committed evidence');
}
