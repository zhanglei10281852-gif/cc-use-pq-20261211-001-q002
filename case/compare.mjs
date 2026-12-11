import { history } from './checkpoints.mjs';

function selectPair(casePath, from, to) {
  if (!Number.isSafeInteger(from) || from < 1 || !Number.isSafeInteger(to) || to <= from) {
    throw new Error('comparison requires two ascending positive checkpoint generations');
  }
  let left = null;
  let right = null;
  for (const item of history(casePath)) {
    if (item.body.generation === from) {
      left = item;
    } else if (item.body.generation === to) {
      right = item;
    }
  }
  if (!left || !right) {
    throw new Error('both comparison generations must exist in the same case');
  }
  return [left, right];
}

function visibleWindow(window) {
  if (!window) {
    return null;
  }
  return {
    key: window.key,
    beginOffset: window.begin.offset,
    passesObserved: window.passes.length,
    passesExpected: window.repeats + 1
  };
}

function addedCycles(left, right) {
  const closed = new Map(left.cycles.map(cycle => [cycle.key, cycle]));
  const changes = [];
  let continued = null;
  for (const cycle of right.cycles) {
    if (closed.has(cycle.key)) {
      if (JSON.stringify(closed.get(cycle.key)) !== JSON.stringify(cycle)) {
        throw new Error('previously closed cycle changed between generations: ' + cycle.key);
      }
      closed.delete(cycle.key);
      continue;
    }
    const wasOpen = left.active?.key === cycle.key;
    if (wasOpen) {
      continued = cycle.key;
    }
    changes.push({
      key: cycle.key,
      previouslyOpen: wasOpen,
      status: cycle.status,
      reason: cycle.closure.reason,
      beginOffset: cycle.begin.offset,
      closureOffset: cycle.closure.offset,
      passesObserved: cycle.passes.length
    });
  }
  if (closed.size || (left.active && !continued && right.active?.key !== left.active.key)) {
    throw new Error('prior sampling evidence disappeared between generations');
  }
  return changes;
}

function addedCoverage(left, right) {
  const before = left.events.length;
  for (let i = 0; i < before; i++) {
    if (JSON.stringify(left.events[i]) !== JSON.stringify(right.events[i])) {
      throw new Error('previously observed event changed at index ' + i);
    }
  }
  const added = right.events.slice(before);
  const counts = new Map();
  let discardedBytes = 0;
  for (const event of added) {
    if (event.type === 'discarded-bytes') {
      discardedBytes += event.end - event.offset;
    } else {
      counts.set(event.outcome, (counts.get(event.outcome) ?? 0) + 1);
    }
  }
  return {
    fromOffset: left.cursor,
    toOffset: right.cursor,
    events: added.length,
    discardedBytes,
    packetOutcomes: Object.fromEntries(counts)
  };
}

function bootChanges(left, right) {
  const existing = new Map(left.boots.map(boot => [boot.boot, boot]));
  const transitions = [];
  for (const boot of right.boots) {
    const previous = existing.get(boot.boot);
    if (previous && (previous.endedAt === null || previous.endedAt === boot.endedAt) &&
        previous.opened.digest === boot.opened.digest) {
      if (previous.endReason === null && boot.endReason !== null) {
        transitions.push({ boot: boot.boot, opened: false, endedAt: boot.endedAt, reason: boot.endReason });
      }
      existing.delete(boot.boot);
    } else if (!previous) {
      transitions.push({ boot: boot.boot, opened: true, endedAt: boot.endedAt, reason: boot.endReason });
    }
  }
  if (existing.size) {
    throw new Error('boot identity or closure changed between committed generations');
  }
  return transitions;
}

export function compare(casePath, from, to) {
  const [earlier, later] = selectPair(casePath, from, to);
  const left = earlier.body.state;
  const right = later.body.state;
  return {
    schema: 1,
    from: { generation: from, checkpoint: earlier.hash },
    to: { generation: to, checkpoint: later.hash, complete: right.endOfCapture },
    coverage: addedCoverage(left, right),
    windowBefore: visibleWindow(left.active),
    windowAfter: visibleWindow(right.active),
    resolvedCycles: addedCycles(left, right),
    boots: bootChanges(left, right)
  };
}
