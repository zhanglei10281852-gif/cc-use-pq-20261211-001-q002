import assert from 'node:assert/strict';
import test from 'node:test';

import { loadTimingEvidence, projectInterval, measurementsAgree, intervalsOverlap, intersectIntervals } from '../trace/timing.mjs';

const EPOCH = 1_790_000_000_000_000n;

function timing(overrides = {}) {
  return {
    schema: 1,
    device: 730,
    observations: [
      { boot: 7, tick: 100, utcStartUs: EPOCH.toString(), utcEndUs: (EPOCH + 1000n).toString() }
    ],
    ...overrides
  };
}

test('timing evidence loader accepts a well formed document', () => {
  const parsed = loadTimingEvidence(Buffer.from(JSON.stringify(timing())));
  assert.equal(parsed.device, 730);
  assert.equal(parsed.observations[0].utcStartUs, EPOCH);
  assert.equal(parsed.observations[0].tick, 100);
});

test('timing evidence loader rejects schema, range and shape violations', () => {
  const bad = [
    [timing({ schema: 2 }), /schema 1/],
    [timing({ device: 0 }), /device/],
    [timing({ observations: [] }), /1 to/],
    [timing({ extra: 1 }), /unknown field/],
    [timing({ observations: [{ boot: 7, tick: 100, utcStartUs: '5', utcEndUs: '6' }] }), /epoch/],
    [timing({ observations: [{ boot: 7, tick: 100, utcStartUs: (EPOCH + 10n).toString(), utcEndUs: EPOCH.toString() }] }), /invalid measured UTC interval/],
    [timing({ observations: [{ boot: 7, tick: 100, utcStartUs: EPOCH.toString(), utcEndUs: 'not-a-number' }] }), /decimal string/]
  ];
  for (const [value, error] of bad) {
    assert.throws(() => loadTimingEvidence(Buffer.from(JSON.stringify(value))), error);
  }
  assert.throws(() => loadTimingEvidence(Buffer.from([0x80])), /JSON|encoded|token/i);
});

test('forward projection enforces the 900 second holdover and grows drift allowance', () => {
  const observation = { utcStartUs: EPOCH, utcEndUs: EPOCH + 1000n, elapsed: 10 };
  assert.equal(projectInterval(observation, 9), null);
  const atAnchor = projectInterval(observation, 10);
  assert.equal(atAnchor.start, EPOCH);
  assert.equal(atAnchor.end, EPOCH + 1000n);
  const later = projectInterval(observation, 10 + 900_000);
  assert.ok(later.end > later.start);
  assert.equal(projectInterval(observation, 10 + 900_001), null);
});

test('measurement agreement combines interval radius, reference uncertainty and drift', () => {
  const observation = { utcStartUs: EPOCH + 1900n, utcEndUs: EPOCH + 2100n, elapsed: 3 };
  assert.equal(measurementsAgree(observation, 1, EPOCH, 250n), true);
  assert.equal(measurementsAgree(observation, 1, EPOCH + 10_000_000n, 250n), false);
  // beyond holdover cannot be compared at all
  assert.equal(measurementsAgree(observation, 3 + 900_001, EPOCH, 250n), null);
});

test('interval overlap and intersection use half open big integer ranges', () => {
  assert.equal(intervalsOverlap({ start: 0n, end: 5n }, { start: 5n, end: 9n }), true);
  assert.equal(intervalsOverlap({ start: 0n, end: 4n }, { start: 5n, end: 9n }), false);
  assert.deepEqual(
    intersectIntervals([{ start: 0n, end: 10n }, { start: 3n, end: 12n }, { start: 2n, end: 8n }]),
    { start: 3n, end: 8n }
  );
});
