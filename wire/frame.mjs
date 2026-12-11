import { createHash } from 'node:crypto';

export const MAGIC = Buffer.from('53505452', 'hex');
export const VERSION = 1;
export const HEADER = 20;
export const TRAILER = 4;
export const MAX_PAYLOAD = 256;
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
export const Frame = Object.freeze({
  BOOT: 1,
  SYNC: 2,
  BEGIN: 3,
  ADC: 4,
  SEAL: 5,
  CANCEL: 6,
  SHUTDOWN: 7
});

const names = new Map(Object.entries(Frame).map(([name, kind]) => [kind, name]));
const crcTable = new Uint32Array(256);
for (let i = 0; i < crcTable.length; i++) {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) {
    crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  }
  crcTable[i] = crc;
}

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

class PayloadError extends Error {}

function requirePayload(condition, reason) {
  if (!condition) {
    throw new PayloadError(reason);
  }
}

function expectSize(payload, size) {
  requirePayload(payload.length === size, 'payload-size');
}

function decodeBoot(payload) {
  expectSize(payload, 8);
  const device = payload.readUInt32LE(0);
  const board = payload.readUInt16LE(4);
  const firmware = payload.readUInt16LE(6);
  requirePayload(device > 0 && board > 0 && firmware > 0, 'boot-identity');
  return { device, board, firmware };
}

function decodeSync(payload) {
  expectSize(payload, 12);
  const utcUs = payload.readBigUInt64LE(0);
  const uncertaintyUs = payload.readUInt32LE(8);
  requirePayload(utcUs >= 946684800000000n && utcUs <= 4102444800000000n, 'sync-epoch');
  requirePayload(uncertaintyUs > 0 && uncertaintyUs <= 60_000_000, 'sync-uncertainty');
  return { utcUs: String(utcUs), uncertaintyUs };
}

function decodeBegin(payload) {
  expectSize(payload, 12);
  const cycle = payload.readUInt32LE(0);
  const revision = payload.readUInt16LE(4);
  const exposureUs = payload.readUInt32LE(6);
  const channels = payload[10];
  const repeats = payload[11];
  requirePayload(cycle > 0 && revision > 0, 'cycle-identity');
  requirePayload(exposureUs >= 100 && exposureUs <= 100_000, 'cycle-exposure');
  requirePayload(channels >= 3 && channels <= 16, 'cycle-channels');
  requirePayload(repeats >= 1 && repeats <= 5, 'cycle-repeats');
  return { cycle, revision, exposureUs, channels, repeats };
}

function decodeAdc(payload) {
  requirePayload(payload.length >= 6, 'payload-size');
  const cycle = payload.readUInt32LE(0);
  const pass = payload[4];
  const channels = payload[5];
  requirePayload(cycle > 0 && pass <= 5, 'adc-identity');
  requirePayload(channels >= 3 && channels <= 16, 'adc-channels');
  expectSize(payload, 6 + 2 * channels);
  const readings = Array.from({ length: channels }, (_, i) => payload.readUInt16LE(6 + 2 * i));
  requirePayload(readings.every(value => value <= 4095), 'adc-code-range');
  return { cycle, pass, readings };
}

function decodeEnd(payload, cancel) {
  expectSize(payload, cancel ? 5 : 4);
  const cycle = payload.readUInt32LE(0);
  requirePayload(cycle > 0, 'cycle-identity');
  if (!cancel) {
    return { cycle };
  }
  requirePayload(payload[4] >= 1 && payload[4] <= 3, 'cancel-reason');
  return { cycle, reason: payload[4] };
}

const decoders = {
  [Frame.BOOT]: decodeBoot,
  [Frame.SYNC]: decodeSync,
  [Frame.BEGIN]: decodeBegin,
  [Frame.ADC]: decodeAdc,
  [Frame.SEAL]: payload => decodeEnd(payload, false),
  [Frame.CANCEL]: payload => decodeEnd(payload, true),
  [Frame.SHUTDOWN]: payload => {
    expectSize(payload, 0);
    return {};
  }
};

function materialize(bytes, offset, end) {
  const version = bytes[offset + 4];
  const kind = bytes[offset + 5];
  const packet = {
    type: 'packet',
    offset,
    end,
    version,
    name: names.get(kind) ?? 'UNKNOWN',
    boot: bytes.readUInt32LE(offset + 8),
    seq: bytes.readUInt32LE(offset + 12),
    tick: bytes.readUInt32LE(offset + 16),
    digest: sha256(bytes.subarray(offset, end))
  };
  try {
    requirePayload(version === VERSION, 'wire-version');
    requirePayload(packet.boot > 0, 'wire-boot-id');
    requirePayload(Object.hasOwn(decoders, kind), 'wire-kind');
    packet.body = decoders[kind](bytes.subarray(offset + HEADER, end - TRAILER));
  } catch (err) {
    if (!(err instanceof PayloadError)) {
      throw err;
    }
    packet.fault = err.message;
  }
  return packet;
}

function candidate(bytes, offset) {
  if (offset + HEADER + TRAILER > bytes.length) {
    return { reason: 'short-header' };
  }
  const length = bytes.readUInt16LE(offset + 6);
  if (length > MAX_PAYLOAD) {
    return { reason: 'oversize-payload' };
  }
  const end = offset + HEADER + length + TRAILER;
  if (end > bytes.length) {
    return { reason: 'short-payload' };
  }
  const checksumAt = end - TRAILER;
  if (crc32(bytes.subarray(offset + 4, checksumAt)) !== bytes.readUInt32LE(checksumAt)) {
    return { reason: 'checksum' };
  }
  return { end };
}

export function* readCapture(bytes, start = 0) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_CAPTURE_BYTES) {
    throw new Error('capture must be a buffer within the capture size limit');
  }
  if (!Number.isSafeInteger(start) || start < 0 || start > bytes.length) {
    throw new Error('capture cursor is out of range');
  }
  let cursor = start;
  let skipped = start;
  const candidates = {};
  while (cursor < bytes.length) {
    const offset = bytes.indexOf(MAGIC, cursor);
    if (offset === -1) {
      break;
    }
    const result = candidate(bytes, offset);
    if (result.reason) {
      candidates[result.reason] = (candidates[result.reason] ?? 0) + 1;
      cursor = offset + 1;
      continue;
    }
    if (offset > skipped) {
      yield { type: 'discarded-bytes', offset: skipped, end: offset, candidates: { ...candidates } };
      for (const key of Object.keys(candidates)) {
        delete candidates[key];
      }
    }
    yield materialize(bytes, offset, result.end);
    cursor = result.end;
    skipped = cursor;
  }
  if (skipped < bytes.length) {
    yield { type: 'discarded-bytes', offset: skipped, end: bytes.length, candidates: { ...candidates } };
  }
}
