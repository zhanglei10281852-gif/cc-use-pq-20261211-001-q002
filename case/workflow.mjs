import { MAX_CAPTURE_BYTES, readCapture, sha256 } from '../wire/frame.mjs';
import { loadCalibration, MAX_CALIBRATION_BYTES } from '../optics/calibration.mjs';
import { applyEvent, emptyRecorder, finishCapture, MAX_EVENTS } from '../trace/recorder.mjs';
import { commitCheckpoint, history, lastCheckpoint, readRegular, requireMatchingInputs } from './checkpoints.mjs';

function openInputs(capturePath, calibrationPath) {
  const bytes = readRegular(capturePath, MAX_CAPTURE_BYTES);
  const calibration = readRegular(calibrationPath, MAX_CALIBRATION_BYTES);
  return {
    bytes,
    catalog: loadCalibration(calibration),
    identity: {
      capture: { length: bytes.length, sha256: sha256(bytes) },
      calibrationSha256: sha256(calibration)
    }
  };
}

function checkpointSummary(entry) {
  return {
    generation: entry.body.generation,
    checkpoint: entry.hash,
    bytesExamined: entry.body.state.cursor,
    events: entry.body.state.events.length,
    complete: entry.body.state.endOfCapture
  };
}

export function scan({ capturePath, calibrationPath, casePath, limit = MAX_EVENTS }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS) {
    throw new Error('scan limit must be between 1 and ' + MAX_EVENTS);
  }
  const { bytes, catalog, identity } = openInputs(capturePath, calibrationPath);
  const previous = lastCheckpoint(casePath);
  requireMatchingInputs(previous, identity);
  if (previous?.body.state.endOfCapture) {
    return checkpointSummary(previous);
  }
  const state = previous ? structuredClone(previous.body.state) : emptyRecorder();
  let count = 0;
  for (const event of readCapture(bytes, state.cursor)) {
    applyEvent(state, event, catalog);
    if (++count === limit) {
      break;
    }
  }
  if (state.cursor === bytes.length) {
    finishCapture(state, bytes.length);
  }
  return checkpointSummary(commitCheckpoint(casePath, previous, identity, state));
}

export function verify({ capturePath, calibrationPath, casePath }) {
  const { bytes, catalog, identity } = openInputs(capturePath, calibrationPath);
  const reconstructed = emptyRecorder();
  const events = readCapture(bytes);
  let last = null;
  for (const entry of history(casePath)) {
    requireMatchingInputs(entry, identity);
    const saved = entry.body.state;
    while (reconstructed.cursor < saved.cursor) {
      const next = events.next();
      if (next.done || next.value.end > saved.cursor) {
        throw new Error('checkpoint cuts through an evidence event at generation ' + entry.body.generation);
      }
      applyEvent(reconstructed, next.value, catalog);
    }
    if (reconstructed.cursor === bytes.length) {
      finishCapture(reconstructed, bytes.length);
    }
    if (JSON.stringify(reconstructed) !== JSON.stringify(saved)) {
      throw new Error('replay disagrees with saved state at generation ' + entry.body.generation);
    }
    last = entry;
  }
  if (!last) {
    throw new Error('case has no committed checkpoint');
  }
  return { verified: true, entry: last, ...checkpointSummary(last) };
}
