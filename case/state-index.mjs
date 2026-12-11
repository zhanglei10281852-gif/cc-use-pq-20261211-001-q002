import { MAX_EVENTS } from '../trace/recorder.mjs';

function assertCoverage(state, generation) {
  if (state.events.length > MAX_EVENTS) {
    throw new Error('checkpoint exceeds the event limit at generation ' + generation);
  }
  let offset = 0;
  const openers = new Map();
  for (const event of state.events) {
    if (!event || event.offset !== offset || !Number.isSafeInteger(event.end) ||
        event.end <= offset || event.end > state.cursor) {
      throw new Error('checkpoint contains a discontinuous event range at offset ' + offset);
    }
    if (event.type === 'packet' && event.name === 'BEGIN') {
      openers.set(offset, event);
    }
    offset = event.end;
  }
  if (offset !== state.cursor) {
    throw new Error('checkpoint coverage differs from its committed cursor');
  }
  return openers;
}

function assertBoots(state) {
  const boots = new Map();
  for (const boot of state.boots) {
    if (!boot || boots.has(boot.boot) || boot.identity?.device !== state.device ||
        !Number.isSafeInteger(boot.opened?.offset) ||
        (boot.endedAt !== null && (boot.endedAt < boot.opened.end || boot.endedAt >= state.cursor))) {
      throw new Error('checkpoint boot index is inconsistent');
    }
    boots.set(boot.boot, boot);
  }
  const tail = state.boots.at(-1);
  const expectedActive = tail?.endedAt === null ? tail.boot : null;
  if ((state.currentBoot?.boot ?? null) !== expectedActive ||
      (state.boots.length === 0 && state.device !== null)) {
    throw new Error('checkpoint active boot does not match its boot history');
  }
  return boots;
}

function assertWindow(state, window, openers, boots, seen) {
  const event = openers.get(window?.begin?.offset);
  if (!event || !boots.has(window.boot) || event.boot !== window.boot ||
      event.cycleKey !== window.key || event.digest !== window.begin.digest ||
      event.end !== window.begin.end || state.cycleKeys[window.key] !== event.offset ||
      seen.has(window.key) || !Array.isArray(window.passes) ||
      window.passes.length > window.repeats + 1) {
    throw new Error('checkpoint cycle does not match its indexed BEGIN evidence');
  }
  seen.add(window.key);
}

export function assertStateIndexes(state, generation) {
  if (!state.cycleKeys || Array.isArray(state.cycleKeys) || typeof state.cycleKeys !== 'object') {
    throw new Error('checkpoint has no valid cycle key index');
  }
  const openers = assertCoverage(state, generation);
  const boots = assertBoots(state);
  const seen = new Set();
  for (const window of state.cycles) {
    assertWindow(state, window, openers, boots, seen);
    if (!window.closure || window.closure.offset < window.begin.offset ||
        window.closure.end < window.closure.offset || window.closure.end > state.cursor) {
      throw new Error('checkpoint contains a closure outside its observation range');
    }
  }
  if (state.active) {
    assertWindow(state, state.active, openers, boots, seen);
    if (state.endOfCapture || state.active.boot !== state.currentBoot?.boot) {
      throw new Error('checkpoint active window does not belong to the active boot');
    }
  }
  if (seen.size !== Object.keys(state.cycleKeys).length) {
    throw new Error('checkpoint has orphan cycle keys');
  }
}
