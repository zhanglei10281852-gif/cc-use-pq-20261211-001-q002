import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  symlinkSync, writeFileSync
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { commitCheckpoint, history, lastCheckpoint } from '../case/checkpoints.mjs';
import { scan, verify } from '../case/workflow.mjs';
import { audit, explain, report } from '../case/views.mjs';
import { witnessCycle } from '../case/witness.mjs';
import { sha256 } from '../wire/frame.mjs';
import { writeBench } from '../samples/bench.mjs';

const cliFile = resolve('bin/station-trace.mjs');

function workstation(t) {
  const folder = mkdtempSync(join(tmpdir(), 'station-case-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const inputs = writeBench(folder);
  const casePath = join(folder, 'station.case');
  return { folder, casePath, ...inputs };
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

const paths = job => ['--capture', job.capturePath, '--calibration', job.calibrationPath, '--case', job.casePath];

test('case resumed using external CLI yields the same report as a clean scan', t => {
  const job = workstation(t);
  const first = run('scan', ...paths(job), '--limit', '4');
  assert.equal(first.generation, 1);
  assert.equal(first.complete, false);
  assert.equal(first.events, 4);
  const midway = run('report', '--case', job.casePath);
  assert.deepEqual(midway.openWindow, {
    key: '7:31', beginOffset: 68, passesObserved: 1, passesExpected: 3
  });
  assert.equal(midway.bytesExamined, 140);
  assert.equal(run('verify', ...paths(job)).verified, true);
  const done = run('scan', ...paths(job));
  assert.equal(done.generation, 2);
  assert.equal(done.complete, true);
  const resumed = run('report', '--case', job.casePath);
  const fresh = { ...job, casePath: join(job.folder, 'fresh.case') };
  assert.equal(scan(fresh).complete, true);
  assert.deepEqual(resumed, report(lastCheckpoint(fresh.casePath)));
  assert.deepEqual(run('report', '--case', job.casePath, '--generation', '1'), midway);
  assert.equal(run('verify', ...paths(job)).checkpoint, done.checkpoint);
  assert.deepEqual(run('scan', ...paths(job), '--limit', '1'), done);
  assert.deepEqual(readdirSync(job.casePath).sort(), ['checkpoint-0001.json', 'checkpoint-0002.json']);
});

test('audit pages cover all original offsets once, even when a page intersects discarded bytes', t => {
  const job = workstation(t);
  scan(job);
  const entry = lastCheckpoint(job.casePath);
  const length = readFileSync(job.capturePath).length;
  let offset = 0;
  const events = [];
  do {
    const result = audit(entry, offset, 3);
    assert.equal(result.examinedEnd, length);
    assert.equal(result.checkpoint, entry.hash);
    events.push(...result.events);
    offset = result.continuation;
  } while (offset !== null);
  assert.equal(events[0].offset, 0);
  assert.equal(events.at(-1).end, length);
  for (let i = 1; i < events.length; i++) {
    assert.equal(events[i - 1].end, events[i].offset);
  }
  const discarded = events.find(event => event.type === 'discarded-bytes');
  assert.deepEqual(audit(entry, discarded.offset + 2, 1).events, [discarded]);
  assert.equal(discarded.candidates.checksum, 1);
  assert.equal(discarded.end - discarded.offset, 36);
  assert.deepEqual(audit(entry, length, 3).events, []);
  assert.throws(() => audit(entry, length + 1, 3), /beyond/);
  assert.throws(() => audit(entry, 0, 1001), /page size/);
});

test('witness ties raw ADC and SYNC bytes to boot-specific estimates and loss', t => {
  const job = workstation(t);
  const done = scan(job);
  const actual = run('witness', '--case', job.casePath, '--capture', job.capturePath, '--cycle', '7:31');
  assert.equal(actual.checkpoint, done.checkpoint);
  assert.deepEqual(actual.points.map(point => point.role), ['begin', 'dark', 'light-1', 'light-2', 'closure']);
  assert.equal(actual.anchorSources.length, 1);
  assert.equal(actual.anchorSources[0].offset, 32);
  const primary = actual.points[2].source;
  const bytes = readFileSync(job.capturePath);
  assert.equal(primary.hex, bytes.subarray(primary.offset, primary.end).toString('hex'));
  assert.equal(primary.digest, sha256(Buffer.from(primary.hex, 'hex')));
  assert.deepEqual(primary.packet.body.readings, [30, 15, 35]);
  const entry = lastCheckpoint(job.casePath);
  const interrupted = witnessCycle(entry, job.capturePath, '7:32');
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.points.at(-1).source.type, 'discarded-bytes');
  assert.equal(interrupted.points.at(-1).source.hex, null);
  assert.deepEqual(interrupted.points.at(-1).source.reasons, { checksum: 1 });
  const newBoot = witnessCycle(entry, job.capturePath, '8:31');
  assert.equal(newBoot.anchorSources[0].packet.boot, 8);
  assert.equal(newBoot.status, 'rejected');
  assert.deepEqual(explain(entry, '8:31').summary.flags, ['saturated']);
  assert.throws(() => explain(entry, '9:99'), /no cycle/);
});

test('immutable identity detects same-length substitutions and calibration edits before resuming', t => {
  const job = workstation(t);
  const first = scan({ ...job, limit: 1 });
  const original = readFileSync(job.capturePath);
  const modified = Buffer.from(original);
  modified[10] ^= 1;
  writeFileSync(job.capturePath, modified);
  assert.throws(() => scan(job), /immutable case inputs/);
  assert.throws(() => verify(job), /immutable case inputs/);
  assert.throws(() => witnessCycle(lastCheckpoint(job.casePath), job.capturePath, '7:31'), /does not match/);
  writeFileSync(job.capturePath, original);
  const originalCalibration = readFileSync(job.calibrationPath);
  writeFileSync(job.calibrationPath, Buffer.concat([originalCalibration, Buffer.from(' ')]));
  assert.throws(() => scan(job), /immutable case inputs/);
  assert.equal(lastCheckpoint(job.casePath).hash, first.checkpoint);
  writeFileSync(job.calibrationPath, originalCalibration);
  assert.equal(scan(job).complete, true);
});

test('missing generation and damaged committed envelope fail closed, while incomplete temp files are ignored', t => {
  const job = workstation(t);
  scan({ ...job, limit: 3 });
  const second = scan(job);
  const temp = join(job.casePath, '.pending-dead-writer');
  writeFileSync(temp, '{"body"');
  assert.equal(verify(job).checkpoint, second.checkpoint);
  const firstPath = join(job.casePath, 'checkpoint-0001.json');
  const original = readFileSync(firstPath);
  renameSync(firstPath, firstPath + '.bak');
  assert.throws(() => lastCheckpoint(job.casePath), /missing checkpoint generation 1/);
  renameSync(firstPath + '.bak', firstPath);
  const damaged = JSON.parse(original);
  damaged.body.state.device = 999;
  writeFileSync(firstPath, JSON.stringify(damaged));
  assert.throws(() => verify(job), /envelope is invalid/);
  assert.throws(() => scan(job), /envelope is invalid/);
  assert.ok(existsSync(temp));
});

test('an internally rehashed but invented conclusion is rejected by deterministic verification', t => {
  const job = workstation(t);
  scan(job);
  const path = join(job.casePath, 'checkpoint-0001.json');
  const document = JSON.parse(readFileSync(path));
  document.body.state.cycles[0].estimate.value.dissolvedProxy = 300;
  document.hash = sha256(JSON.stringify(document.body));
  writeFileSync(path, JSON.stringify(document));
  assert.equal(report(lastCheckpoint(job.casePath)).cycles[0].value.dissolvedProxy, 300);
  assert.throws(() => verify(job), /replay disagrees/);
  assert.equal(witnessCycle(lastCheckpoint(job.casePath), job.capturePath, '7:31').status, 'usable');
});

test('two checkpoint writers cannot overwrite a committed generation', t => {
  const job = workstation(t);
  scan({ ...job, limit: 3 });
  const winner = lastCheckpoint(job.casePath);
  const { identity, state } = winner.body;
  const identical = commitCheckpoint(job.casePath, null, identity, state);
  assert.equal(identical.hash, winner.hash);
  const changed = structuredClone(state);
  changed.currentBoot.clock.rawTick = 744;
  assert.throws(() => commitCheckpoint(job.casePath, null, identity, changed), /another scanner/);
  assert.equal(lastCheckpoint(job.casePath).hash, winner.hash);
  assert.deepEqual(readdirSync(job.casePath), ['checkpoint-0001.json']);
});

test('empty capture creates one verifiable terminal checkpoint with no phantom evidence', t => {
  const job = workstation(t);
  writeFileSync(job.capturePath, Buffer.alloc(0));
  const done = scan(job);
  assert.equal(done.events, 0);
  assert.equal(done.complete, true);
  assert.equal(verify(job).generation, 1);
  const entry = lastCheckpoint(job.casePath);
  assert.equal(report(entry).device, null);
  assert.deepEqual(report(entry).cycles, []);
  assert.deepEqual(audit(entry, 0, 10).events, []);
  assert.equal(audit(entry, 0, 10).continuation, null);
  assert.equal([...history(job.casePath)].length, 1);
});

test('CLI rejects unsafe selectors, repeated options and case path links', t => {
  const job = workstation(t);
  const invalid = [
    ['scan', ...paths(job), '--limit', '1.5'],
    ['scan', ...paths(job), '--case', job.casePath],
    ['explain', '--case', job.casePath, '--cycle', '7:-3'],
    ['scan', '--case', job.casePath],
    ['unavailable', '--case', job.casePath]
  ];
  for (const args of invalid) {
    const result = cli(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^station-trace:/);
  }
  assert.equal(existsSync(job.casePath), false);
  scan(job);
  assert.throws(() => lastCheckpoint(job.casePath, 2), /unavailable/);
  if (process.platform !== 'win32') {
    const alias = join(job.folder, 'alias.case');
    symlinkSync(job.casePath, alias, 'dir');
    assert.throws(() => lastCheckpoint(alias), /real directory/);
    const indirect = join(job.folder, 'indirect.capture');
    symlinkSync(job.capturePath, indirect, 'file');
    assert.throws(() => scan({ ...job, capturePath: indirect }), /ELOOP/);
  }
});
