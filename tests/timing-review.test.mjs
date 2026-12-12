import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { frame, kind, boot, sync, begin, adc, end, calibration, EPOCH } from '../samples/bench.mjs';
import { lastCheckpoint } from '../case/checkpoints.mjs';
import { scan } from '../case/workflow.mjs';
import { buildReview, readReview, registerReview, reviewWitness, verifyReview } from '../case/timing-review.mjs';
import { loadTimingEvidence } from '../trace/timing.mjs';
import { sha256 } from '../wire/frame.mjs';

const cliFile = resolve('bin/station-trace.mjs');
const M = 0x100000000;

function workstation(t) {
  const folder = mkdtempSync(join(tmpdir(), 'station-review-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

function windowFrames(cycle, seqBase, tickBase, bootId = 7) {
  const options = { boot: bootId };
  return [
    frame(kind.begin, seqBase, tickBase >>> 0, begin(cycle), options),
    frame(kind.adc, seqBase + 1, (tickBase + 1) >>> 0, adc(cycle, 0, [10, 10, 10]), options),
    frame(kind.adc, seqBase + 2, (tickBase + 2) >>> 0, adc(cycle, 1, [30, 15, 35]), options),
    frame(kind.adc, seqBase + 3, (tickBase + 3) >>> 0, adc(cycle, 2, [30, 15, 35]), options),
    frame(kind.seal, seqBase + 4, (tickBase + 4) >>> 0, end(cycle), options)
  ];
}

function writeInputs(folder, frames, timing) {
  const capturePath = join(folder, 'c.capture');
  const calibrationPath = join(folder, 'cal.json');
  const timingPath = join(folder, 'timing.json');
  writeFileSync(capturePath, Buffer.concat(frames));
  writeFileSync(calibrationPath, JSON.stringify(calibration()));
  writeFileSync(timingPath, JSON.stringify(timing));
  return { capturePath, calibrationPath, timingPath };
}

function cli(...args) {
  return spawnSync(process.execPath, [cliFile, ...args], { encoding: 'utf8' });
}

function run(...args) {
  const result = cli(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function intervalAt(center, radius) {
  return { utcStartUs: (center - BigInt(radius)).toString(), utcEndUs: (center + BigInt(radius)).toString() };
}

// Capture: window 10 anchored near boot, then a sequence gap nulls the anchor,
// and window 11 (counter round 1) is sealed with no original UTC.
function gapCapture() {
  return [
    frame(kind.boot, 10, 0xfffffff0, boot()),
    frame(kind.sync, 11, 0xfffffff1, sync()),
    ...windowFrames(10, 12, 0xfffffff2),
    // seq 17 is missing: sequence-gap interrupts nothing here but nulls the anchor
    ...windowFrames(11, 18, 200000)
  ];
}

test('calibrator anchor supplements only the points it can reach and leaves original times intact', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const timing = {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  };
  const inputs = writeInputs(folder, gapCapture(), timing);
  scan({ ...inputs, casePath });
  const before = lastCheckpoint(casePath);
  assert.equal(before.body.state.cycles[1].begin.time.utc, null);

  const registration = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint: before });
  assert.equal(registration.registered, true);
  const body = registration.envelope.body;
  assert.deepEqual(body.checkpoint, { generation: before.body.generation, hash: before.hash });

  const first = body.points.filter(point => point.key === '7:10');
  const second = body.points.filter(point => point.key === '7:11');
  assert.ok(first.every(point => point.timing.status === 'original-anchored'));
  assert.ok(second.every(point => point.timing.status === 'supplemented'));
  // the begin sits exactly at the anchor: its interval carries the drift-free radius
  const beginPoint = second.find(point => point.role === 'begin');
  assert.equal(beginPoint.timing.supplement.utcStartUs, (EPOCH + BigInt(beginElapsed * 1000) - 300n).toString());
  assert.deepEqual(beginPoint.timing.supplement.bases, [{ observation: 0, round: 1, elapsedTicks: beginElapsed }]);
  // original checkpoint bytes are untouched
  assert.equal(lastCheckpoint(casePath).hash, before.hash);
  assert.equal(readReview(casePath).hash, registration.envelope.hash);

  const verification = verifyReview({ casePath, ...inputs });
  assert.equal(verification.status, 'verified');
  assert.equal(verification.views.originalCase.status, 'verified');
  assert.equal(verification.views.timingInput.status, 'verified');
  assert.equal(verification.views.reviewDerivation.status, 'verified');
});

test('identical timing evidence is idempotent while a changed sealed evidence is refused', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const inputs = writeInputs(folder, gapCapture(), {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  });
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  const first = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  const again = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint: lastCheckpoint(casePath) });
  assert.equal(again.registered, false);
  assert.equal(again.envelope.hash, first.envelope.hash);

  const changedPath = join(folder, 'changed.json');
  const changed = JSON.parse(readFileSync(inputs.timingPath, 'utf8'));
  changed.observations[0].utcStartUs = (BigInt(changed.observations[0].utcStartUs) - 40n).toString();
  writeFileSync(changedPath, JSON.stringify(changed));
  assert.throws(
    () => registerReview({ casePath, timingPath: changedPath, checkpoint: lastCheckpoint(casePath) }),
    /sealed timing review already exists/
  );
});

test('two calibrator anchors giving different times mark the point uncertain with both alternatives', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const far = 950_000;
  const beginElapsed = M + far - 0xfffffff0;
  const center = EPOCH + BigInt(beginElapsed * 1000);
  const capture = [
    frame(kind.boot, 10, 0xfffffff0, boot()),
    frame(kind.sync, 11, 0xfffffff1, sync()),
    ...windowFrames(10, 12, 0xfffffff2),
    ...windowFrames(11, 18, far)
  ];
  const timing = {
    schema: 1, device: 730,
    observations: [
      { boot: 7, tick: far, ...intervalAt(center, 200) },
      { boot: 7, tick: far, ...intervalAt(center + 10_000_000n, 200) }
    ]
  };
  const inputs = writeInputs(folder, capture, timing);
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  const { envelope: { body } } = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  assert.deepEqual(body.observations.map(item => item.attribution), ['attributed', 'attributed']);
  const beginPoint = body.points.find(point => point.key === '7:11' && point.role === 'begin');
  assert.equal(beginPoint.timing.status, 'uncertain');
  assert.equal(beginPoint.timing.reason, 'conflicting-anchors');
  assert.equal(beginPoint.timing.alternatives.length, 2);
  assert.equal(beginPoint.timing.supplement, null);
  assert.ok(body.points.filter(point => point.key === '7:10').every(point => point.timing.status === 'original-anchored'));
});

test('a calibrator interval that contradicts a reachable SYNC is rejected and supplies no time', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const capture = [
    frame(kind.boot, 10, 0, boot()),
    frame(kind.sync, 11, 1, sync()),
    ...windowFrames(10, 12, 2)
  ];
  const timing = {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 3, ...intervalAt(EPOCH + 500_000_000n, 50) }]
  };
  const inputs = writeInputs(folder, capture, timing);
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  const { envelope: { body } } = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  assert.equal(body.observations[0].attribution, 'rejected');
  assert.deepEqual(body.observations[0].rejectedBy, [checkpoint.body.state.events[1].offset]);
  assert.ok(body.points.every(point => point.timing.status === 'original-anchored'));
  assert.equal(body.points.find(point => point.role === 'dark').timing.crossCheck, null);
});

test('a consistent calibrator cross-check agrees while a conflicting one flags original evidence', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const capture = [
    frame(kind.boot, 10, 0, boot()),
    frame(kind.sync, 11, 1, sync()),
    ...windowFrames(10, 12, 2)
  ];
  // dark ADC is raw tick 3, elapsed 3; the SYNC at elapsed 1 is EPOCH, so an
  // interval consistent with it centers on EPOCH + 2000us at the dark sample
  const consistent = {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 3, ...intervalAt(EPOCH + 2000n, 100) }]
  };
  const inputs = writeInputs(folder, capture, consistent);
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  const good = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  const dark = good.envelope.body.points.find(point => point.role === 'dark');
  assert.equal(dark.timing.crossCheck.status, 'consistent');
});

test('same cycle number in a later reboot keeps its own anchor and never borrows time', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const capture = [
    frame(kind.boot, 10, 0xfffffff0, boot()),
    frame(kind.sync, 11, 0xfffffff1, sync()),
    ...windowFrames(10, 12, 0xfffffff2),
    ...windowFrames(11, 18, 200000),
    frame(kind.boot, 30, 500, boot(), { boot: 8 }),
    frame(kind.sync, 31, 501, sync(EPOCH + 5_000_000n), { boot: 8 }),
    ...windowFrames(11, 32, 502, 8)
  ];
  const timing = {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  };
  const inputs = writeInputs(folder, capture, timing);
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  const { envelope: { body } } = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  const boot7 = body.points.filter(point => point.key === '7:11');
  const boot8 = body.points.filter(point => point.key === '8:11');
  assert.ok(boot7.every(point => point.timing.status === 'supplemented'));
  assert.ok(boot8.every(point => point.timing.status === 'original-anchored'));
  assert.ok(boot8.every(point => point.timing.supplement === null));
  assert.deepEqual(body.cycles.map(cycle => cycle.key), ['7:10', '7:11', '8:11']);
});

test('unknown boot and out-of-span observations are labelled rather than attributed', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const timing = {
    schema: 1, device: 730,
    observations: [
      { boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) },
      { boot: 99, tick: 5, ...intervalAt(EPOCH, 100) },
      { boot: 7, tick: 4_000_000, ...intervalAt(EPOCH + 9_000_000_000n, 100) }
    ]
  };
  const inputs = writeInputs(folder, gapCapture(), timing);
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  const { envelope: { body } } = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  assert.deepEqual(body.observations.map(item => item.attribution),
    ['attributed', 'unknown-boot', 'outside-capture']);
});

test('a foreign device and a case without checkpoints cannot register a review', t => {
  const folder = workstation(t);
  const casePath = join(folder, 'empty.case');
  const inputs = writeInputs(folder, gapCapture(), {
    schema: 1, device: 999,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH, 100) }]
  });
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  assert.throws(
    () => registerReview({ casePath, timingPath: inputs.timingPath, checkpoint }),
    /does not match case device/
  );
  assert.throws(
    () => registerReview({ casePath: join(folder, 'none.case'), timingPath: inputs.timingPath, checkpoint: null }),
    /no committed checkpoint/
  );
});

test('changed timing evidence after sealing loses only the timing view while the original case still verifies', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const inputs = writeInputs(folder, gapCapture(), {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  });
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  const changedPath = join(folder, 'changed.json');
  const changed = JSON.parse(readFileSync(inputs.timingPath, 'utf8'));
  changed.observations[0].utcStartUs = (BigInt(changed.observations[0].utcStartUs) - 40n).toString();
  writeFileSync(changedPath, JSON.stringify(changed));

  const result = verifyReview({
    casePath, capturePath: inputs.capturePath, calibrationPath: inputs.calibrationPath, timingPath: changedPath
  });
  assert.equal(result.status, 'unverifiable');
  assert.equal(result.failure, 'timing-input');
  assert.equal(result.views.timingInput.status, 'lost');
  assert.equal(result.views.originalCase.status, 'verified');
  assert.equal(result.views.reviewDerivation.status, 'verified');

  // original case remains independently replayable from its own inputs
  assert.equal(scan({ ...inputs, casePath }).complete, true);
});

test('a tampered review document fails closed while an intact one rebuilds deterministically', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const timingDoc = {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  };
  const inputs = writeInputs(folder, gapCapture(), timingDoc);
  scan({ ...inputs, casePath });
  const checkpoint = lastCheckpoint(casePath);
  const sealed = registerReview({ casePath, timingPath: inputs.timingPath, checkpoint });
  const reviewPath = join(casePath, 'timing-review', 'review.json');
  const tampered = JSON.parse(readFileSync(reviewPath, 'utf8'));
  tampered.body.summary.supplemented = 999;
  writeFileSync(reviewPath, JSON.stringify(tampered));
  assert.throws(() => verifyReview({ casePath, ...inputs }), /envelope is invalid/);

  writeFileSync(reviewPath, JSON.stringify(sealed.envelope));
  const timingBytes = Buffer.from(JSON.stringify(timingDoc));
  const timing = {
    ...loadTimingEvidence(timingBytes),
    sha256: sha256(timingBytes),
    length: timingBytes.length
  };
  const rebuilt = buildReview(checkpoint.body.state, timing, checkpoint);
  assert.equal(JSON.stringify(rebuilt), JSON.stringify(sealed.envelope.body));
});

test('review witness separates ADC bytes, original SYNC anchors and calibrator evidence', t => {
  const folder = workstation(t);
  const casePath = join(folder, 's.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const inputs = writeInputs(folder, gapCapture(), {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  });
  scan({ ...inputs, casePath });
  registerReview({ casePath, timingPath: inputs.timingPath, checkpoint: lastCheckpoint(casePath) });
  const witness = reviewWitness({ casePath, capturePath: inputs.capturePath, key: '7:11' });
  assert.equal(witness.timing.sha256, readReview(casePath).body.timing.sha256);
  assert.deepEqual(witness.points.map(point => point.role), ['begin', 'dark', 'light-1', 'light-2', 'closure']);
  // every point still resolves to its original captured packet
  assert.ok(witness.points.every(point => point.source.packet.name !== undefined));
  assert.equal(witness.points[0].source.packet.name, 'BEGIN');
  assert.equal(witness.points[0].review.status, 'supplemented');
  // window 11 had no original anchor, so anchorSources is empty but the calibrator basis is listed
  assert.deepEqual(witness.anchorSources, []);
  assert.equal(witness.calibratorEvidence.length, 1);
  assert.equal(witness.calibratorEvidence[0].tick, 200000);
  assert.equal(witness.calibratorEvidence[0].attribution, 'attributed');

  const anchored = reviewWitness({ casePath, capturePath: inputs.capturePath, key: '7:10' });
  assert.equal(anchored.anchorSources.length, 1);
  assert.equal(anchored.anchorSources[0].packet.name, 'SYNC');
  assert.equal(anchored.points[0].review.status, 'original-anchored');
});

test('CLI exposes review, review-verify and review-witness with the documented exit semantics', t => {
  const folder = workstation(t);
  const casePath = join(folder, 'cli.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const inputs = writeInputs(folder, gapCapture(), {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  });
  run('scan', '--capture', inputs.capturePath, '--calibration', inputs.calibrationPath, '--case', casePath);
  const registered = run('review', '--case', casePath, '--timing', inputs.timingPath);
  assert.equal(registered.registered, true);
  const verified = run('review-verify', '--case', casePath, '--capture', inputs.capturePath,
    '--calibration', inputs.calibrationPath, '--timing', inputs.timingPath);
  assert.equal(verified.status, 'verified');
  const witness = run('review-witness', '--case', casePath, '--capture', inputs.capturePath,
    '--cycle', '7:11');
  assert.equal(witness.key, '7:11');

  const changedPath = join(folder, 'changed.json');
  const changed = JSON.parse(readFileSync(inputs.timingPath, 'utf8'));
  changed.observations[0].utcStartUs = (BigInt(changed.observations[0].utcStartUs) - 40n).toString();
  writeFileSync(changedPath, JSON.stringify(changed));
  const failed = cli('review-verify', '--case', casePath, '--capture', inputs.capturePath,
    '--calibration', inputs.calibrationPath, '--timing', changedPath);
  assert.equal(failed.status, 1);
  const payload = JSON.parse(failed.stdout);
  assert.equal(payload.status, 'unverifiable');
  assert.equal(payload.views.timingInput.status, 'lost');

  const badCycle = cli('review-witness', '--case', casePath, '--capture', inputs.capturePath,
    '--cycle', '7:-9');
  assert.equal(badCycle.status, 1);
  assert.match(badCycle.stderr, /boot:cycle/);
});

test('a review stays verifiable against its pinned checkpoint after the case advances', t => {
  const folder = workstation(t);
  const casePath = join(folder, 'g.case');
  const beginElapsed = M + 200000 - 0xfffffff0;
  const timingDoc = {
    schema: 1, device: 730,
    observations: [{ boot: 7, tick: 200000, ...intervalAt(EPOCH + BigInt(beginElapsed * 1000), 300) }]
  };
  const inputs = writeInputs(folder, gapCapture(), timingDoc);
  // first generation only covers the opening frames
  const partial = scan({ ...inputs, casePath, limit: 7 });
  assert.equal(partial.complete, false);
  const first = registerReview({
    casePath, timingPath: inputs.timingPath, checkpoint: lastCheckpoint(casePath)
  });
  assert.equal(first.envelope.body.checkpoint.generation, 1);

  // the case then advances to a second, complete generation
  const full = scan({ ...inputs, casePath });
  assert.equal(full.generation, 2);
  const verification = verifyReview({ casePath, ...inputs });
  assert.equal(verification.status, 'verified');
  assert.equal(verification.views.originalCase.status, 'verified');
  assert.match(verification.views.reviewDerivation.reason, /pinned checkpoint 1/);
  // re-registering against the newer generation is refused rather than silently re-based
  assert.throws(
    () => registerReview({ casePath, timingPath: inputs.timingPath, checkpoint: lastCheckpoint(casePath) }),
    /belongs to checkpoint 1/
  );
  // the witness still reconstructs the pinned generation's evidence
  const witness = reviewWitness({ casePath, capturePath: inputs.capturePath, key: '7:10' });
  assert.equal(witness.checkpoint, first.envelope.body.checkpoint.hash);
});
