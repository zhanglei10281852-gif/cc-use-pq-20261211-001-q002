import {
  closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { sha256 } from '../wire/frame.mjs';
import { MODULUS } from '../trace/clock.mjs';
import {
  intervalsOverlap, intersectIntervals, loadTimingEvidence,
  MAX_TIMING_BYTES, measurementsAgree, projectInterval, TIMING_SCHEMA
} from '../trace/timing.mjs';
import { readRegular, history } from './checkpoints.mjs';
import { verify } from './workflow.mjs';
import { collectPoints, decodeSpan, indexedEvent, matchCapture, resolveAnchors } from './witness.mjs';

export const REVIEW_SCHEMA = 1;
const REVIEW_DIR = 'timing-review';
const REVIEW_FILE = 'review.json';
const MAX_REVIEW_BYTES = 32 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;

function buildTrajectory(state) {
  const boots = new Map();
  for (const boot of state.boots) {
    boots.set(boot.boot, {
      boot: boot.boot,
      bootTick: boot.opened.time.rawTick,
      maxElapsed: boot.opened.time.elapsedTicks,
      syncs: []
    });
  }
  for (const event of state.events) {
    if (event.type !== 'packet' || !event.time) {
      continue;
    }
    const trajectory = boots.get(event.boot);
    if (!trajectory) {
      continue;
    }
    trajectory.maxElapsed = Math.max(trajectory.maxElapsed, event.time.elapsedTicks);
    if (event.name === 'SYNC' && event.outcome === 'sync' && event.time.utc) {
      trajectory.syncs.push({
        offset: event.offset,
        elapsed: event.time.elapsedTicks,
        utc: BigInt(event.time.utc.utcUs),
        uncertainty: BigInt(event.time.utc.uncertaintyUs)
      });
    }
  }
  return boots;
}

function attributeObservation(observation, index, trajectories) {
  const emitted = {
    index,
    boot: observation.boot,
    tick: observation.tick,
    utcStartUs: observation.utcStartUs.toString(),
    utcEndUs: observation.utcEndUs.toString()
  };
  const trajectory = trajectories.get(observation.boot);
  if (!trajectory) {
    return { ...emitted, attribution: 'unknown-boot', rounds: [] };
  }
  const rounds = [];
  const firstElapsed = (observation.tick - trajectory.bootTick + MODULUS) % MODULUS;
  for (let index = 0; firstElapsed + index * MODULUS <= trajectory.maxElapsed; index++) {
    const elapsed = firstElapsed + index * MODULUS;
    // report the counter round the same way the clock reports point `wraps`
    const round = Math.floor((elapsed - observation.tick + MODULUS - 1) / MODULUS);
    rounds.push({ round, elapsed });
  }
  if (rounds.length === 0) {
    return { ...emitted, attribution: 'outside-capture', rounds: [] };
  }
  const candidates = rounds;
  const conflicting = [];
  const viable = candidates.filter(candidate => {
    for (const reference of trajectory.syncs) {
      const agreement = measurementsAgree(
        { ...observation, elapsed: candidate.elapsed },
        reference.elapsed,
        reference.utc,
        reference.uncertainty
      );
      if (agreement === null) {
        continue;
      }
      if (!agreement) {
        conflicting.push(reference.offset);
        return false;
      }
    }
    return true;
  });
  if (viable.length === 0) {
    return { ...emitted, attribution: 'rejected', rounds: [], rejectedBy: [...new Set(conflicting)] };
  }
  return {
    ...emitted,
    attribution: 'attributed',
    rounds: viable.map(candidate => ({ round: candidate.round, elapsedTicks: candidate.elapsed }))
  };
}

function pointIdentity(cycle, role, evidence) {
  return {
    key: cycle.key,
    boot: cycle.boot,
    cycle: cycle.cycle,
    role,
    offset: evidence.offset,
    end: evidence.end,
    seq: evidence.seq,
    elapsedTicks: evidence.time.elapsedTicks,
    rawTick: evidence.time.rawTick,
    wraps: evidence.time.wraps
  };
}

function allPointRefs(state) {
  const refs = [];
  for (const cycle of [...state.cycles, ...(state.active ? [state.active] : [])]) {
    for (const { role, evidence } of collectPoints(cycle)) {
      refs.push({ cycle, role, evidence, identity: pointIdentity(cycle, role, evidence) });
    }
  }
  return refs;
}

function intervalString(interval) {
  return { utcStartUs: interval.start.toString(), utcEndUs: interval.end.toString() };
}

function clusterBases(bases) {
  const ordered = bases
    .map(base => ({ ...base }))
    .sort((a, b) => a.interval.start < b.interval.start ? -1 : a.interval.start > b.interval.start ? 1 : 0);
  const clusters = [];
  for (const base of ordered) {
    const current = clusters.at(-1);
    if (current && base.interval.start <= current.unionEnd) {
      current.bases.push(base);
      if (base.interval.end > current.unionEnd) {
        current.unionEnd = base.interval.end;
      }
    } else {
      clusters.push({ unionEnd: base.interval.end, bases: [base] });
    }
  }
  return clusters.map(cluster => ({
    ...intervalString(intersectIntervals(cluster.bases.map(base => base.interval))),
    bases: cluster.bases.map(base => ({
      observation: base.observationIndex,
      round: base.round,
      elapsedTicks: base.elapsed
    }))
  }));
}

function evaluatePoint(ref, attributed, hasBootEvidence) {
  const { identity, evidence } = ref;
  const point = { ...identity, timing: null };
  const bases = [];
  for (const observation of attributed) {
    if (observation.boot !== identity.boot) {
      continue;
    }
    for (const candidate of observation.rounds) {
      const projected = projectInterval(
        {
          utcStartUs: BigInt(observation.utcStartUs),
          utcEndUs: BigInt(observation.utcEndUs),
          elapsed: candidate.elapsedTicks
        },
        identity.elapsedTicks
      );
      if (projected) {
        bases.push({
          observationIndex: observation.index,
          round: candidate.round,
          elapsed: candidate.elapsedTicks,
          interval: projected,
          ambiguousRound: observation.rounds.length > 1
        });
      }
    }
  }
  const original = evidence.time.utc;
  if (original) {
    const originalInterval = {
      start: BigInt(original.utcUs) - BigInt(original.uncertaintyUs),
      end: BigInt(original.utcUs) + BigInt(original.uncertaintyUs)
    };
    point.timing = {
      status: 'original-anchored',
      original: {
        anchorOffset: original.anchorOffset,
        utcUs: original.utcUs,
        uncertaintyUs: original.uncertaintyUs,
        ...intervalString(originalInterval)
      },
      supplement: null,
      crossCheck: null
    };
    if (bases.length) {
      const clusters = clusterBases(bases);
      const combined = clusters.length === 1 ? clusters[0] : null;
      point.timing.crossCheck = combined && intervalsOverlap(
        { start: BigInt(combined.utcStartUs), end: BigInt(combined.utcEndUs) },
        originalInterval
      )
        ? { status: 'consistent', review: combined }
        : { status: 'conflicting-evidence', alternatives: clusters };
    }
    return point;
  }
  if (bases.length === 0) {
    point.timing = {
      status: 'unbounded',
      reason: hasBootEvidence ? 'no-reachable-anchor' : 'no-attributable-anchor',
      supplement: null,
      alternatives: []
    };
    return point;
  }
  const clusters = clusterBases(bases);
  if (clusters.length === 1) {
    const combined = clusters[0];
    const width = BigInt(combined.utcEndUs) - BigInt(combined.utcStartUs);
    point.timing = {
      status: 'supplemented',
      supplement: {
        ...combined,
        uncertaintyUs: ((width + 1n) / 2n).toString()
      },
      alternatives: []
    };
    return point;
  }
  const roundAmbiguity = bases.some(base => base.ambiguousRound);
  point.timing = {
    status: 'uncertain',
    reason: roundAmbiguity ? 'multiple-wrap-rounds' : 'conflicting-anchors',
    supplement: null,
    alternatives: clusters
  };
  return point;
}

export function buildReview(state, timing, checkpoint) {
  const trajectories = buildTrajectory(state);
  if (timing.device !== state.device) {
    throw new Error('timing evidence device ' + timing.device + ' does not match case device ' + state.device);
  }
  const observations = timing.observations.map((observation, index) =>
    attributeObservation(observation, index, trajectories));
  const attributed = observations.filter(item => item.attribution === 'attributed');
  const points = allPointRefs(state).map(ref => {
    const hasBootEvidence = attributed.some(item => item.boot === ref.identity.boot);
    return evaluatePoint(ref, attributed, hasBootEvidence);
  });
  const cycles = [];
  for (const cycle of [...state.cycles, ...(state.active ? [state.active] : [])]) {
    const cyclePoints = points.filter(point => point.key === cycle.key);
    cycles.push({
      key: cycle.key,
      boot: cycle.boot,
      cycle: cycle.cycle,
      status: cycle.status ?? 'open',
      beginTiming: cyclePoints.find(point => point.role === 'begin')?.timing.status ?? null,
      closureTiming: cyclePoints.find(point => point.role === 'closure')?.timing.status ?? null,
      supplemented: cyclePoints.filter(point => point.timing.status === 'supplemented').length,
      uncertain: cyclePoints.filter(point => point.timing.status === 'uncertain').length,
      unbounded: cyclePoints.filter(point => point.timing.status === 'unbounded').length,
      originalAnchored: cyclePoints.filter(point => point.timing.status === 'original-anchored').length
    });
  }
  const summary = {
    supplemented: points.filter(point => point.timing.status === 'supplemented').length,
    uncertain: points.filter(point => point.timing.status === 'uncertain').length,
    unbounded: points.filter(point => point.timing.status === 'unbounded').length,
    originalAnchored: points.filter(point => point.timing.status === 'original-anchored').length,
    attributedObservations: attributed.length,
    rejectedObservations: observations.filter(item => item.attribution === 'rejected').length,
    outsideObservations: observations.filter(item => item.attribution === 'outside-capture').length,
    unknownBootObservations: observations.filter(item => item.attribution === 'unknown-boot').length
  };
  return {
    schema: REVIEW_SCHEMA,
    generation: 1,
    checkpoint: { generation: checkpoint.body.generation, hash: checkpoint.hash },
    capture: checkpoint.body.identity.capture,
    timing: {
      sha256: timing.sha256,
      length: timing.length,
      device: timing.device,
      observationCount: timing.observations.length
    },
    observations,
    points,
    cycles,
    summary
  };
}

function reviewPath(casePath) {
  return join(casePath, REVIEW_DIR, REVIEW_FILE);
}

function encode(body) {
  return { hash: sha256(JSON.stringify(body)), body };
}

function assertReviewEnvelope(envelope) {
  if (!envelope || !HASH.test(envelope.hash) || encode(envelope.body).hash !== envelope.hash) {
    throw new Error('timing review envelope is invalid');
  }
  const body = envelope.body;
  if (body.schema !== REVIEW_SCHEMA || body.generation !== 1 ||
      !body.checkpoint || !HASH.test(body.checkpoint.hash) ||
      !body.timing || !HASH.test(body.timing.sha256) ||
      !Array.isArray(body.observations) || !Array.isArray(body.points)) {
    throw new Error('timing review document structure is invalid');
  }
  return body;
}

function syncDirectory(path) {
  if (process.platform === 'win32') {
    return;
  }
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeReview(casePath, envelope) {
  const directory = join(casePath, REVIEW_DIR);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const destination = reviewPath(casePath);
  const temporary = join(directory, '.pending-' + randomUUID());
  const bytes = Buffer.from(JSON.stringify(envelope) + '\n');
  if (bytes.length > MAX_REVIEW_BYTES) {
    throw new Error('timing review document exceeds its storage limit');
  }
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, destination);
    syncDirectory(directory);
    syncDirectory(casePath);
  } finally {
    if (existsSync(temporary)) {
      unlinkSync(temporary);
    }
  }
  return envelope;
}

export function readReview(casePath) {
  const path = reviewPath(casePath);
  if (!existsSync(path)) {
    return null;
  }
  if (!lstatSync(path).isFile()) {
    throw new Error('timing review path must be a regular file');
  }
  const envelope = JSON.parse(readRegular(path, MAX_REVIEW_BYTES).toString('utf8'));
  assertReviewEnvelope(envelope);
  return envelope;
}

export function registerReview({ casePath, timingPath, checkpoint }) {
  if (!checkpoint) {
    throw new Error('case has no committed checkpoint');
  }
  const existing = readReview(casePath);
  const bytes = readRegular(timingPath, MAX_TIMING_BYTES);
  const timing = { ...loadTimingEvidence(bytes), sha256: sha256(bytes), length: bytes.length };
  if (existing) {
    if (existing.body.checkpoint.hash !== checkpoint.hash) {
      throw new Error('the sealed timing review belongs to checkpoint ' +
        existing.body.checkpoint.generation + ', not the current case state');
    }
    if (existing.body.timing.sha256 === timing.sha256 && existing.body.timing.length === timing.length) {
      if (JSON.stringify(buildReview(checkpoint.body.state, timing, checkpoint)) !==
          JSON.stringify(existing.body)) {
        throw new Error('sealed timing review disagrees with its inputs');
      }
      return { registered: false, envelope: existing };
    }
    throw new Error('a sealed timing review already exists for this case; verify the change before registering new evidence');
  }
  const body = buildReview(checkpoint.body.state, timing, checkpoint);
  const envelope = encode(body);
  writeReview(casePath, envelope);
  return { registered: true, envelope };
}

export function verifyReview({ casePath, capturePath, calibrationPath, timingPath }) {
  const envelope = readReview(casePath);
  if (!envelope) {
    throw new Error('case has no registered timing review');
  }
  const body = assertReviewEnvelope(envelope);
  const result = {
    schema: 1,
    status: 'verified',
    review: { generation: body.generation, hash: envelope.hash, checkpoint: body.checkpoint },
    views: {
      originalCase: { status: 'verified' },
      timingInput: { status: 'verified' },
      reviewDerivation: { status: 'verified' }
    },
    failure: null
  };
  let entry;
  try {
    const original = verify({ casePath, capturePath, calibrationPath });
    entry = original.entry;
    result.views.originalCase.checkpoint = original.checkpoint;
  } catch (err) {
    result.status = 'failed';
    result.views.originalCase = { status: 'failed', reason: err.message };
    result.failure = 'original-case';
    return result;
  }
  let pinned = null;
  for (const candidate of history(casePath)) {
    if (candidate.hash === body.checkpoint.hash &&
        candidate.body.generation === body.checkpoint.generation) {
      pinned = candidate;
    }
  }
  if (!pinned) {
    result.status = 'failed';
    result.views.reviewDerivation = {
      status: 'failed',
      reason: 'the sealed review pins checkpoint ' + body.checkpoint.generation +
        ', which is no longer present in the case history'
    };
    result.failure = 'review-derivation';
    return result;
  }
  if (pinned.hash !== entry.hash) {
    result.views.reviewDerivation = {
      status: 'verified',
      reason: 'review rebuilt against its pinned checkpoint ' + pinned.body.generation +
        '; the case has since advanced to ' + entry.body.generation
    };
  }
  const timingBytes = readRegular(timingPath, MAX_TIMING_BYTES);
  const timingHash = sha256(timingBytes);
  if (timingHash !== body.timing.sha256 || timingBytes.length !== body.timing.length) {
    result.status = 'unverifiable';
    result.views.timingInput = {
      status: 'lost',
      reason: 'timing evidence file changed after the review was sealed',
      sealedSha256: body.timing.sha256,
      currentSha256: timingHash
    };
    result.failure = 'timing-input';
    return result;
  }
  let timing;
  try {
    timing = { ...loadTimingEvidence(timingBytes), sha256: timingHash, length: timingBytes.length };
  } catch (err) {
    result.status = 'failed';
    result.views.timingInput = { status: 'failed', reason: err.message };
    result.failure = 'timing-input';
    return result;
  }
  const rebuilt = buildReview(pinned.body.state, timing, pinned);
  if (JSON.stringify(rebuilt) !== JSON.stringify(body)) {
    result.status = 'failed';
    result.views.reviewDerivation = { status: 'failed', reason: 'rebuilt timing review disagrees with the sealed document' };
    result.failure = 'review-derivation';
    return result;
  }
  result.summary = body.summary;
  return result;
}

function pinnedCheckpoint(casePath, body) {
  for (const candidate of history(casePath)) {
    if (candidate.hash === body.checkpoint.hash &&
        candidate.body.generation === body.checkpoint.generation) {
      return candidate;
    }
  }
  throw new Error('the sealed review pins checkpoint ' + body.checkpoint.generation +
    ', which is no longer present in the case history');
}

export function reviewWitness({ casePath, capturePath, key }) {
  const envelope = readReview(casePath);
  if (!envelope) {
    throw new Error('case has no registered timing review');
  }
  const body = assertReviewEnvelope(envelope);
  const pinned = pinnedCheckpoint(casePath, body);
  const bytes = matchCapture(pinned, capturePath);
  const { active, cycles, events } = pinned.body.state;
  const cycle = cycles.find(candidate => candidate.key === key) ?? (active?.key === key ? active : null);
  if (!cycle) {
    throw new Error('no cycle with that key in the committed evidence');
  }
  const points = collectPoints(cycle).map(({ role, evidence }) => {
    const event = indexedEvent(events, evidence);
    const source = decodeSpan(bytes, event);
    const review = body.points.find(item =>
      item.key === key && item.offset === evidence.offset && item.end === evidence.end) ?? null;
    return {
      role,
      source,
      originalTime: evidence.time,
      review: review ? review.timing : null
    };
  });
  const anchorSources = resolveAnchors(
    events,
    bytes,
    collectPoints(cycle).map(({ role, evidence }) => ({ role, evidence, source: decodeSpan(bytes, indexedEvent(events, evidence)) }))
  );
  const referenced = new Set();
  for (const point of body.points.filter(item => item.key === key)) {
    const sections = [
      point.timing.supplement,
      ...(point.timing.alternatives ?? []),
      point.timing.crossCheck?.review
    ];
    for (const section of sections) {
      for (const base of section?.bases ?? []) {
        referenced.add(base.observation);
      }
    }
  }
  const calibratorEvidence = [...referenced].sort((a, b) => a - b).map(index => {
    const observation = body.observations[index];
    return {
      observationIndex: index,
      timingSha256: body.timing.sha256,
      boot: observation.boot,
      tick: observation.tick,
      attribution: observation.attribution,
      measuredInterval: { utcStartUs: observation.utcStartUs, utcEndUs: observation.utcEndUs },
      rounds: observation.rounds
    };
  });
  return {
    schema: 1,
    checkpoint: pinned.hash,
    capture: pinned.body.identity.capture,
    timing: body.timing,
    key,
    status: cycle.status ?? 'open',
    points,
    anchorSources,
    calibratorEvidence
  };
}
