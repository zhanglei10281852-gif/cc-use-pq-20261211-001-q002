import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const kind = { boot: 1, sync: 2, begin: 3, adc: 4, seal: 5, cancel: 6, shutdown: 7 };
export const EPOCH = 1_790_000_000_000_000n;

export function frame(kind, seq, tick, payload = Buffer.alloc(0), options = {}) {
  const header = Buffer.alloc(20);
  header.write('SPTR', 0, 'ascii');
  header[4] = options.version ?? 1;
  header[5] = kind;
  header.writeUInt16LE(payload.length, 6);
  header.writeUInt32LE(options.boot ?? 7, 8);
  header.writeUInt32LE(seq, 12);
  header.writeUInt32LE(tick, 16);
  const contents = Buffer.concat([header, payload]);
  let remainder = -1;
  for (const byte of contents.subarray(4)) {
    remainder ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      const polynomial = remainder & 1 ? 0xedb88320 : 0;
      remainder = (remainder >>> 1) ^ polynomial;
    }
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32LE((~remainder) >>> 0);
  return Buffer.concat([contents, checksum]);
}

export function boot(device = 730, board = 2, firmware = 4) {
  const payload = Buffer.alloc(8);
  payload.writeUInt32LE(device);
  payload.writeUInt16LE(board, 4);
  payload.writeUInt16LE(firmware, 6);
  return payload;
}

export function sync(utc = EPOCH, error = 250) {
  const payload = Buffer.alloc(12);
  payload.writeBigUInt64LE(utc);
  payload.writeUInt32LE(error, 8);
  return payload;
}

export function begin(cycle, revision = 1, exposure = 1000, channels = 3, repeats = 2) {
  const payload = Buffer.alloc(12);
  payload.writeUInt32LE(cycle);
  payload.writeUInt16LE(revision, 4);
  payload.writeUInt32LE(exposure, 6);
  payload[10] = channels;
  payload[11] = repeats;
  return payload;
}

export function adc(cycle, pass, readings) {
  const payload = Buffer.alloc(6 + readings.length * 2);
  payload.writeUInt32LE(cycle);
  payload[4] = pass;
  payload[5] = readings.length;
  readings.forEach((value, index) => payload.writeUInt16LE(value, 6 + index * 2));
  return payload;
}

export function end(cycle, reason) {
  const payload = Buffer.alloc(reason === undefined ? 4 : 5);
  payload.writeUInt32LE(cycle);
  if (reason !== undefined) {
    payload[4] = reason;
  }
  return payload;
}

export function calibration() {
  return {
    schema: 1,
    revisions: [{
      device: 730,
      board: 2,
      firmwareMin: 3,
      firmwareMax: 7,
      revision: 1,
      maxResidual: 1.5,
      maxRepeatSpread: 4,
      maxDark: 30,
      channels: [
        { nm: 420, response: [1, 0], weight: 1, saturation: 4095 },
        { nm: 510, response: [0, 1], weight: 2, saturation: 4095 },
        { nm: 650, response: [1, 1], weight: 1, saturation: 4000 }
      ]
    }]
  };
}

export function windowFrames(firstSequence, firstTick, cycle, {
  boot: bootId = 7, revision = 1, light = [30, 15, 35], dark = [10, 10, 10],
  exposure = 1000
} = {}) {
  const options = { boot: bootId };
  return [
    frame(kind.begin, firstSequence >>> 0, firstTick >>> 0, begin(cycle, revision, exposure), options),
    frame(kind.adc, (firstSequence + 1) >>> 0, (firstTick + 1) >>> 0, adc(cycle, 0, dark), options),
    frame(kind.adc, (firstSequence + 2) >>> 0, (firstTick + 2) >>> 0, adc(cycle, 1, light), options),
    frame(kind.adc, (firstSequence + 3) >>> 0, (firstTick + 3) >>> 0, adc(cycle, 2, light), options),
    frame(kind.seal, (firstSequence + 4) >>> 0, (firstTick + 4) >>> 0, end(cycle), options)
  ];
}

export function benchFrames() {
  const first = windowFrames(0xfffffffe, 0xfffffffe, 31);
  const damaged = frame(kind.adc, 4, 4, adc(32, 0, [10, 10, 10]));
  damaged[damaged.length - 1] ^= 1;
  const second = windowFrames(1, 102, 31, { boot: 8, light: [3000, 4095, 4001] });
  return [
    frame(kind.boot, 0xfffffffc, 0xfffffffc, boot()),
    frame(kind.sync, 0xfffffffd, 0xfffffffd, sync()),
    first[0], first[1], first[1], first[2], first[3], first[4],
    frame(kind.begin, 3, 3, begin(32)), damaged,
    frame(kind.seal, 5, 5, end(32)),
    frame(kind.boot, 0, 100, boot(), { boot: 8 }),
    frame(kind.sync, 1, 101, sync(EPOCH + 100_000n), { boot: 8 }),
    ...second.map((packet, index) => frame(
      packet[5], 2 + index, 102 + index, packet.subarray(20, -4), { boot: 8 })),
    frame(kind.shutdown, 7, 107, undefined, { boot: 8 })
  ];
}

export function writeBench(folder) {
  mkdirSync(folder, { recursive: true });
  const capturePath = join(folder, 'bench.capture');
  const calibrationPath = join(folder, 'bench-calibration.json');
  writeFileSync(capturePath, Buffer.concat(benchFrames()));
  writeFileSync(calibrationPath, JSON.stringify(calibration()) + '\n');
  return { capturePath, calibrationPath };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) {
    process.stderr.write('Provide one destination directory for the synthetic capture and calibration.\n');
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(writeBench(process.argv[2])));
  }
}
