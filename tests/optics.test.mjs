import assert from 'node:assert/strict';
import test from 'node:test';

import { loadCalibration, selectCalibration } from '../optics/calibration.mjs';
import { estimateSpectrum } from '../optics/estimate.mjs';
import { calibration } from '../samples/bench.mjs';

const identity = { device: 730, board: 2, firmware: 4 };
const parse = value => loadCalibration(Buffer.from(JSON.stringify(value)));
const revision = value => selectCalibration(parse(value), identity, 1);

function window(readings, exposureUs = 1000) {
  return {
    exposureUs,
    repeats: readings.length - 1,
    passes: readings.map((values, pass) => ({ pass, readings: values }))
  };
}

test('firmware applicability includes endpoints and excludes a replacement board', () => {
  const raw = calibration();
  raw.revisions.push({ ...raw.revisions[0], firmwareMin: 8, firmwareMax: 11, maxDark: 17 });
  const catalog = parse(raw);
  const find = (firmware, board = 2, id = 1) => selectCalibration(catalog, { ...identity, board, firmware }, id);
  assert.equal(find(2), null);
  assert.equal(find(3).maxDark, 30);
  assert.equal(find(7).maxDark, 30);
  assert.equal(find(8).maxDark, 17);
  assert.equal(find(11).maxDark, 17);
  assert.equal(find(12), null);
  assert.equal(find(4, 8), null);
  assert.equal(find(4, 2, 8), null);
  raw.revisions[1].firmwareMin = 7;
  assert.throws(() => parse(raw), /overlapping/);
});

test('calibration rejects unsafe ranges and collinear optical responses', () => {
  const edits = [
    [draft => { draft.extra = 3; }, /unknown/],
    [draft => { draft.revisions = []; }, /up to 128/],
    [draft => { draft.revisions[0].channels[2].nm = 420; }, /duplicate wavelengths/],
    [draft => { draft.revisions[0].channels[1].weight = 0; }, /weight/],
    [draft => { draft.revisions[0].channels[1].response = [1]; }, /two-component/],
    [draft => { draft.revisions[0].channels[1].saturation = 500; }, /saturation/],
    [draft => { draft.revisions[0].channels.forEach(c => { c.response = [1, 2]; }); }, /separate/],
    [draft => { draft.revisions[0].channels[1].response = [1, -1]; }, /response/]
  ];
  for (const [edit, error] of edits) {
    const draft = calibration();
    edit(draft);
    assert.throws(() => parse(draft), error);
  }
  assert.throws(() => loadCalibration(Buffer.from([0xc0, 0x80])), /encoded data/);
});

test('dark subtraction, repeat median and exposure normalization recover an exact mixture', () => {
  const response = revision(calibration());
  const result = estimateSpectrum(window([
    [10, 11, 12],
    [48, 19, 60],
    [50, 21, 62],
    [52, 23, 64]
  ], 2000), response);
  assert.equal(result.status, 'usable');
  assert.deepEqual(result.value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.equal(result.residual, 0);
  assert.deepEqual(result.channels.map(channel => channel.signal), [20, 5, 25]);
  assert.deepEqual(result.channels.map(channel => channel.spread), [2, 2, 2]);
  assert.deepEqual(result.channels.map(channel => channel.dark), [10, 11, 12]);
  assert.deepEqual(result.flags, []);
});

test('the nonnegative boundary optimum is jointly refit, rather than clipping a solved coordinate', () => {
  const raw = calibration();
  raw.revisions[0].maxResidual = 20;
  const estimate = estimateSpectrum(window([[10, 10, 10], [20, 0, 20]]), revision(raw));
  assert.equal(estimate.status, 'usable');
  assert.deepEqual(estimate.value, { dissolvedProxy: 10, scatteringProxy: 0 });
  assert.equal(estimate.residual, 7.071068);
  assert.equal(estimate.channels[1].signal, -10);
});

test('saturation, dark and repeat failures keep per-channel evidence without numerical values', () => {
  const response = revision(calibration());
  const estimate = estimateSpectrum(window([
    [31, 8, 7],
    [51, 21, 4000],
    [51, 26, 4000]
  ]), response);
  assert.equal(estimate.status, 'rejected');
  assert.deepEqual(estimate.flags, ['dark-high', 'saturated', 'unstable-repeats']);
  assert.equal(estimate.value, null);
  assert.equal(estimate.residual, null);
  assert.deepEqual(estimate.channels.map(channel => channel.flags), [
    ['dark-high'], ['unstable-repeats'], ['saturated']
  ]);
  const nearLimit = estimateSpectrum(window([[30, 10, 10], [50, 15, 35], [50, 15, 35]]), response);
  assert.equal(nearLimit.status, 'usable');
});

test('model residual rejection differs from an instrument quality rejection', () => {
  const result = estimateSpectrum(window([[10, 10, 10], [30, 15, 60]]), revision(calibration()));
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result.flags, ['model-residual']);
  assert.ok(result.residual > 1.5);
  assert.equal(result.value, null);
  assert.ok(result.channels.every(channel => channel.flags.length === 0));
});

test('the estimator refuses reordered passes or a mismatching layout', () => {
  const response = revision(calibration());
  const wrongOrder = window([[10, 10, 10], [30, 15, 35]]);
  wrongOrder.passes.reverse();
  assert.throws(() => estimateSpectrum(wrongOrder, response), /ordered/);
  assert.throws(() => estimateSpectrum(window([[10, 10], [30, 15, 35]]), response), /ordered/);
  assert.throws(() => estimateSpectrum({ ...wrongOrder, passes: [] }, response), /ordered/);
});
