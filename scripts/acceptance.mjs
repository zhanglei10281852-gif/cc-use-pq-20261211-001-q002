import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { writeBench } from '../samples/bench.mjs';

const cli = resolve('bin/station-trace.mjs');
const folder = mkdtempSync(join(tmpdir(), 'station-acceptance-'));

function command(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function args(casePath, inputs) {
  return ['--case', casePath, '--capture', inputs.capturePath, '--calibration', inputs.calibrationPath];
}

try {
  const inputs = writeBench(folder);
  const resumed = join(folder, 'resumed.case');
  const complete = join(folder, 'whole.case');
  const partialScan = command('scan', ...args(resumed, inputs), '--limit', '4');
  assert.equal(partialScan.complete, false);
  assert.equal(command('verify', ...args(resumed, inputs)).checkpoint, partialScan.checkpoint);
  const openReport = command('report', '--case', resumed);
  assert.equal(openReport.openWindow.key, '7:31');
  assert.equal(openReport.openWindow.passesObserved, 1);
  console.log('Partial report: ' + JSON.stringify(openReport));
  const partialWitness = command('witness', '--case', resumed, '--capture', inputs.capturePath, '--cycle', '7:31');
  assert.deepEqual(partialWitness.points.map(point => point.role), ['begin', 'dark']);

  const finalScan = command('scan', ...args(resumed, inputs));
  assert.equal(finalScan.complete, true);
  command('scan', ...args(complete, inputs));
  const finalReport = command('report', '--case', resumed);
  assert.deepEqual(finalReport, command('report', '--case', complete));
  assert.deepEqual(command('report', '--case', resumed, '--generation', '1'), openReport);
  assert.equal(command('verify', ...args(resumed, inputs)).checkpoint, finalScan.checkpoint);
  assert.deepEqual(finalReport.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:31', 'usable', 'sealed'],
    ['7:32', 'interrupted', 'discarded-bytes'],
    ['8:31', 'rejected', 'sealed']
  ]);
  assert.deepEqual(finalReport.cycles[0].value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.equal(finalReport.cycles[0].durationTicks, 4);
  assert.deepEqual(finalReport.cycles[2].flags, ['saturated']);
  assert.equal(finalReport.telemetry.outcomes.retry, 1);
  assert.equal(finalReport.telemetry.discardedBytes, 36);
  assert.equal(finalReport.telemetry.unseenPackets, 1);

  const audit = command('audit', '--case', resumed);
  const damage = audit.events.find(event => event.type === 'discarded-bytes');
  assert.deepEqual(damage.candidates, { checksum: 1 });
  console.log('Discarded span: ' + JSON.stringify(damage));

  const forensic = command('witness', '--case', resumed, '--capture', inputs.capturePath, '--cycle', '7:31');
  assert.equal(forensic.points[2].source.packet.tick, 0);
  assert.equal(forensic.points[2].evidence.time.wraps, 1);
  assert.equal(forensic.anchorSources[0].packet.name, 'SYNC');
  console.log('Wrapped ADC: ' + JSON.stringify(forensic.points[2]));
  const rejected = command('explain', '--case', resumed, '--cycle', '8:31');
  assert.equal(rejected.evidence.estimate.value, null);
  console.log('Rejected evidence: ' + JSON.stringify(rejected.summary));

  const delta = command('compare', '--case', resumed, '--from', '1', '--to', '2');
  assert.equal(delta.coverage.fromOffset, openReport.bytesExamined);
  assert.equal(delta.coverage.toOffset, finalReport.bytesExamined);
  assert.equal(delta.resolvedCycles[0].previouslyOpen, true);
  assert.equal(delta.windowAfter, null);
  console.log('Generation delta: ' + JSON.stringify(delta));
  console.log('Final report: ' + JSON.stringify(finalReport));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
