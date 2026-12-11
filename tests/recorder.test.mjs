import assert from 'node:assert/strict';
import test from 'node:test';

import { loadCalibration } from '../optics/calibration.mjs';
import { applyEvent, emptyRecorder, finishCapture } from '../trace/recorder.mjs';
import { readCapture } from '../wire/frame.mjs';
import { adc, begin, benchFrames, boot, calibration, end, EPOCH, frame, kind, sync, windowFrames } from '../samples/bench.mjs';

const catalog = loadCalibration(Buffer.from(JSON.stringify(calibration())));

function replay(parts, close = true) {
  const bytes = Buffer.concat(parts);
  const state = emptyRecorder();
  for (const event of readCapture(bytes)) {
    applyEvent(state, event, catalog);
  }
  if (close) {
    finishCapture(state, bytes.length);
  }
  return state;
}

test('independent recorder emits a capture with counter wrap, exact retry, loss and new boot', () => {
  const state = replay(benchFrames());
  assert.equal(state.device, 730);
  assert.deepEqual(state.cycles.map(cycle => [cycle.key, cycle.status, cycle.closure.reason]), [
    ['7:31', 'usable', 'sealed'],
    ['7:32', 'interrupted', 'discarded-bytes'],
    ['8:31', 'rejected', 'sealed']
  ]);
  const first = state.cycles[0];
  assert.deepEqual(first.estimate.value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.equal(first.begin.time.utc.utcUs, String(EPOCH + 1000n));
  assert.equal(first.passes[0].evidence.time.rawTick, 0xffffffff);
  assert.equal(first.passes[1].evidence.time.rawTick, 0);
  assert.equal(first.passes[1].evidence.time.wraps, 1);
  assert.equal(first.closure.time.elapsedTicks - first.begin.time.elapsedTicks, 4);
  assert.equal(first.closure.time.utc.utcUs, String(EPOCH + 5000n));
  assert.equal(first.closure.time.utc.uncertaintyUs, 251);
  assert.equal(state.events.filter(event => event.outcome === 'retry').length, 1);
  assert.equal(state.events.find(event => event.outcome === 'unmatched-close').missing, 1);
  assert.equal(state.events.find(event => event.outcome === 'unmatched-close').time.utc, null);
  assert.deepEqual(state.cycles[2].estimate.flags, ['saturated']);
  assert.deepEqual(state.boots.map(boot => boot.endReason), ['reboot', 'shutdown']);
  assert.equal(state.boots[0].endedAt, state.boots[1].opened.offset);
});

test('same sequence with different valid payload interrupts its window without taking the losing time', () => {
  const opening = frame(kind.boot, 0, 9, boot());
  const first = frame(kind.begin, 1, 10, begin(41));
  const dark = frame(kind.adc, 2, 11, adc(41, 0, [10, 10, 10]));
  const alternative = frame(kind.adc, 2, 11, adc(41, 0, [10, 9, 10]));
  const result = replay([opening, first, dark, alternative, frame(kind.seal, 3, 12, end(41))]);
  assert.equal(result.cycles[0].closure.reason, 'sequence-conflict');
  assert.equal(result.cycles[0].passes.length, 1);
  assert.equal(result.cycles[0].passes[0].readings[1], 10);
  assert.equal(result.events[3].outcome, 'sequence-conflict');
  assert.equal(result.events[3].time, null);
  assert.equal(result.events[4].outcome, 'unmatched-close');
  assert.equal(result.events[4].time.elapsedTicks, 3);
});

test('same boot duplicate, stale sequences and half-range ticks have distinct consequences', () => {
  const opening = frame(kind.boot, 100, 50, boot());
  const state = replay([
    opening, opening,
    frame(kind.begin, 101, 51, begin(4)),
    frame(kind.adc, 100, 50, adc(4, 0, [10, 10, 10])),
    frame(kind.adc, 102, 0x80000033, adc(4, 0, [10, 10, 10])),
    frame(kind.begin, 102, 52, begin(5)),
    frame(kind.cancel, 103, 53, end(5, 2))
  ]);
  assert.deepEqual(state.events.map(event => event.outcome), [
    'boot', 'retry', 'window-open', 'stale-sequence', 'ambiguous-tick', 'window-open', 'cancel'
  ]);
  assert.equal(state.cycles[0].closure.reason, 'ambiguous-tick');
  assert.equal(state.cycles[1].closure.reason, 'lamp-interlock');
  assert.equal(state.cycles[1].status, 'cancelled');
  assert.equal(state.cycles[1].closure.time.elapsedTicks, 3);
});

test('a rejected sync retains the prior anchor until holdover expires', () => {
  const state = replay([
    frame(kind.boot, 11, 0, boot()),
    frame(kind.sync, 12, 1, sync()),
    frame(kind.sync, 13, 3, sync(EPOCH + 2_000_000n)),
    ...windowFrames(14, 4, 10),
    ...windowFrames(19, 900_000, 11),
    frame(kind.sync, 24, 900_010, sync(EPOCH - 1n)),
    frame(kind.sync, 25, 900_011, sync(EPOCH + 901_000_000n)),
    ...windowFrames(26, 900_012, 12)
  ]);
  assert.equal(state.cycles[0].begin.time.utc.anchorOffset, state.events[1].offset);
  assert.equal(state.cycles[1].begin.time.utc.utcUs, String(EPOCH + 899999000n));
  assert.equal(state.cycles[1].closure.time.utc, null);
  assert.equal(state.events[2].outcome, 'sync-disagreement');
  assert.equal(state.events.at(-7).outcome, 'sync-disagreement');
  assert.equal(state.events.at(-6).outcome, 'sync');
  assert.equal(state.cycles[2].begin.time.utc.utcUs, String(EPOCH + 901001000n));
});

test('foreign and repeated boot IDs cannot relabel cycles or confirm a missing calibration', () => {
  const foreign = { boot: 8 };
  const valid = { boot: 9 };
  const state = replay([
    frame(kind.boot, 1, 1, boot()),
    frame(kind.begin, 2, 2, begin(10, 2)),
    frame(kind.begin, 3, 3, begin(11, 1, 1000, 4)),
    frame(kind.boot, 0, 0, boot(701), foreign),
    ...windowFrames(4, 4, 12),
    frame(kind.boot, 0, 0, boot(), valid),
    frame(kind.boot, 9, 9, boot()),
    frame(kind.begin, 1, 1, begin(12), valid)
  ]);
  assert.deepEqual(state.boots.map(boot => boot.boot), [7, 9]);
  assert.equal(state.events[3].outcome, 'foreign-device');
  assert.equal(state.events.at(-2).outcome, 'boot-id-reused');
  assert.deepEqual(state.cycles.map(cycle => cycle.closure.reason), [
    'calibration-unavailable', 'channel-layout', 'sealed', 'capture-ended'
  ]);
  assert.equal(state.cycles[3].key, '9:12');
  assert.equal(state.cycles[3].closure.offset, state.cursor);
});

test('only complete windows seal; overlaps, malformed packets, retries and stale ADCs are attributable', () => {
  const state = replay([
    frame(kind.boot, 0, 0, boot()),
    frame(kind.begin, 1, 1, begin(5)),
    frame(kind.adc, 2, 2, adc(5, 0, [10, 10, 10])),
    frame(kind.begin, 3, 3, begin(6)),
    frame(kind.adc, 4, 4, adc(5, 1, [20, 20, 20])),
    frame(kind.seal, 5, 5, end(6)),
    frame(kind.begin, 6, 6, begin(5)),
    frame(kind.begin, 7, 7, begin(7)),
    frame(kind.adc, 8, 8, adc(7, 2, [40, 30, 45])),
    frame(kind.begin, 9, 9, begin(8)),
    frame(kind.adc, 10, 10, adc(8, 0, [5, 5, 5, 5])),
    frame(kind.begin, 11, 11, begin(9)),
    frame(kind.adc, 12, 12, adc(9, 0, [0, 5000, 0]))
  ]);
  assert.deepEqual(state.cycles.map(cycle => cycle.closure.reason), [
    'overlapping-window', 'incomplete-window', 'adc-pass-order', 'adc-channel-layout', 'adc-code-range'
  ]);
  assert.equal(state.events[4].outcome, 'unmatched-adc');
  assert.equal(state.events[6].outcome, 'cycle-id-reused');
  assert.equal(state.cycles[0].passes.length, 1);
  assert.ok(state.cycles.every(cycle => !cycle.estimate));
});

test('unseen packet with no corrupt bytes still breaks scope and UTC provenance', () => {
  const state = replay([
    frame(kind.boot, 0, 10, boot()),
    frame(kind.sync, 1, 11, sync()),
    frame(kind.begin, 2, 12, begin(5)),
    frame(kind.adc, 4, 14, adc(5, 0, [10, 10, 10])),
    ...windowFrames(5, 15, 6)
  ]);
  assert.equal(state.cycles[0].closure.reason, 'sequence-gap');
  assert.equal(state.cycles[0].missing, 1);
  assert.equal(state.events[3].outcome, 'unmatched-adc');
  assert.equal(state.events[3].missing, 1);
  assert.equal(state.cycles[1].status, 'usable');
  assert.equal(state.cycles[1].begin.time.utc, null);
  assert.deepEqual(state.cycles[1].estimate.value, { dissolvedProxy: 20, scatteringProxy: 5 });
});

test('recorder cannot close at an unprocessed offset or consume after capture close', () => {
  const bytes = frame(kind.boot, 1, 1, boot());
  const [event] = [...readCapture(bytes)];
  const state = emptyRecorder();
  assert.throws(() => finishCapture(state, bytes.length), /exact end/);
  assert.throws(() => applyEvent(state, { ...event, offset: 1 }, catalog), /cursor/);
  applyEvent(state, event, catalog);
  finishCapture(state, bytes.length);
  assert.throws(() => finishCapture(state, bytes.length), /once/);
  assert.throws(() => applyEvent(state, event, catalog), /cursor/);
});
