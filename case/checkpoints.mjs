import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readSync, readdirSync, unlinkSync, writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { sha256 } from '../wire/frame.mjs';
import { assertStateIndexes } from './state-index.mjs';

const SCHEMA = 1;
const MAX_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const MAX_GENERATIONS = 256;
const NAME = /^checkpoint-(\d{4})\.json$/;
const HASH = /^[0-9a-f]{64}$/;

export function readRegular(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.size > BigInt(limit)) {
      throw new Error('expected a regular file within the input limit at ' + path);
    }
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (length === 0) {
        throw new Error('file shrank while being read at ' + path);
      }
      offset += length;
    }
    const after = fstatSync(fd, { bigint: true });
    if (info.size !== after.size || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs) {
      throw new Error('file changed while being read at ' + path);
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function sameIdentity(first, second) {
  return first?.capture?.sha256 === second?.capture?.sha256 &&
    first?.capture?.length === second?.capture?.length &&
    first?.calibrationSha256 === second?.calibrationSha256;
}

function validIdentity(value) {
  return HASH.test(value?.capture?.sha256 ?? '') &&
    Number.isSafeInteger(value?.capture?.length) &&
    value.capture.length >= 0 &&
    HASH.test(value?.calibrationSha256 ?? '');
}

function checkWorkspace(path, create) {
  if (create) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  if (!lstatSync(path).isDirectory()) {
    throw new Error('case path must be a real directory');
  }
}

function filename(generation) {
  return 'checkpoint-' + String(generation).padStart(4, '0') + '.json';
}

function encode(body) {
  const hash = sha256(JSON.stringify(body));
  return { hash, body };
}

function assertEnvelope(value, generation) {
  const body = value?.body;
  if (!body || !HASH.test(value.hash) || encode(body).hash !== value.hash ||
      body.schema !== SCHEMA || body.generation !== generation ||
      !validIdentity(body.identity)) {
    throw new Error('checkpoint envelope is invalid at generation ' + generation);
  }
  const state = body.state;
  if (!state || !Number.isSafeInteger(state.cursor) || state.cursor < 0 ||
      state.cursor > body.identity.capture.length || typeof state.endOfCapture !== 'boolean' ||
      (state.endOfCapture && state.cursor !== body.identity.capture.length) ||
      !Array.isArray(state.events) || !Array.isArray(state.cycles) || !Array.isArray(state.boots) ||
      (state.events.at(-1)?.end ?? 0) !== state.cursor) {
    throw new Error('checkpoint cursor or evidence index is inconsistent at generation ' + generation);
  }
  assertStateIndexes(state, generation);
}

function assertLink(current, previous) {
  const body = current.body;
  if (!previous) {
    if (body.parent !== null) {
      throw new Error('first checkpoint unexpectedly has a parent');
    }
    return;
  }
  if (body.parent !== previous.hash || !sameIdentity(body.identity, previous.body.identity) ||
      previous.body.state.endOfCapture || body.state.cursor <= previous.body.state.cursor) {
    throw new Error('checkpoint chain disagrees at generation ' + body.generation);
  }
}

export function* history(path) {
  checkWorkspace(path, false);
  const names = readdirSync(path)
    .filter(name => NAME.test(name))
    .map(name => Number(NAME.exec(name)[1]))
    .sort((a, b) => a - b);
  if (names.length > MAX_GENERATIONS) {
    throw new Error('case exceeds its checkpoint generation limit');
  }
  let previous = null;
  for (const [index, generation] of names.entries()) {
    if (generation !== index + 1) {
      throw new Error('missing checkpoint generation ' + (index + 1));
    }
    const bytes = readRegular(join(path, filename(generation)), MAX_CHECKPOINT_BYTES);
    const current = JSON.parse(bytes.toString('utf8'));
    assertEnvelope(current, generation);
    assertLink(current, previous);
    yield current;
    previous = current;
  }
}

export function lastCheckpoint(path, generation) {
  if (!existsSync(path)) {
    return null;
  }
  let latest = null;
  let selected = null;
  for (const entry of history(path)) {
    latest = entry;
    if (entry.body.generation === generation) {
      selected = entry;
    }
  }
  if (generation !== undefined && !selected) {
    throw new Error('requested checkpoint generation is unavailable');
  }
  return selected ?? latest;
}

export function requireMatchingInputs(checkpoint, identity) {
  if (checkpoint && !sameIdentity(checkpoint.body.identity, identity)) {
    throw new Error('input bytes differ from the immutable case inputs');
  }
}

function syncDirectory(path) {
  if (process.platform === 'win32') {
    // Node cannot open a directory for fsync on Windows.
    return;
  }
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function commitCheckpoint(path, previous, identity, state) {
  checkWorkspace(path, true);
  const generation = (previous?.body.generation ?? 0) + 1;
  if (generation > MAX_GENERATIONS) {
    throw new Error('case exceeds its checkpoint generation limit');
  }
  const entry = encode({
    schema: SCHEMA,
    generation,
    identity,
    parent: previous?.hash ?? null,
    state
  });
  assertEnvelope(entry, generation);
  assertLink(entry, previous);
  const bytes = Buffer.from(JSON.stringify(entry) + '\n');
  if (bytes.length > MAX_CHECKPOINT_BYTES) {
    throw new Error('checkpoint exceeds its storage limit');
  }

  const destination = join(path, filename(generation));
  const temporary = join(path, '.pending-' + randomUUID());
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, destination);
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw err;
      }
      const installed = readRegular(destination, MAX_CHECKPOINT_BYTES);
      if (!installed.equals(bytes)) {
        throw new Error('another scanner committed a different generation; reopen the case');
      }
    }
    syncDirectory(path);
  } finally {
    unlinkSync(temporary);
  }
  return entry;
}
