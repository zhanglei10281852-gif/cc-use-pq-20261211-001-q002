import assert from 'node:assert/strict';
import test from 'node:test';

import { crc32, readCapture, MAX_CAPTURE_BYTES } from '../wire/frame.mjs';
import { adc, begin, boot, end, EPOCH, frame, kind, sync } from '../samples/bench.mjs';

function decode(...parts) {
  return [...readCapture(Buffer.concat(parts))];
}

test('published CRC-32 reference and independent capture construction agree', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const bytes = frame(kind.boot, 18, 91, boot());
  assert.equal(bytes.subarray(0, 4).toString(), 'SPTR');
  assert.equal(bytes.readUInt16LE(6), 8);
  assert.equal(bytes.readUInt32LE(bytes.length - 4), crc32(bytes.subarray(4, -4)));
  const [decoded] = decode(bytes);
  assert.deepEqual(decoded.body, { device: 730, board: 2, firmware: 4 });
  assert.equal(decoded.boot, 7);
  assert.equal(decoded.seq, 18);
  assert.equal(decoded.tick, 91);
  assert.equal(decoded.offset, 0);
  assert.equal(decoded.end, 32);
  assert.match(decoded.digest, /^[a-f0-9]{64}$/);
});

test('payload schema retains exact unsigned and time fields', () => {
  const events = decode(
    frame(kind.sync, 0, 0, sync(EPOCH, 1234)),
    frame(kind.begin, 1, 100, begin(0xffffffff, 65535, 100000, 16, 5)),
    frame(kind.adc, 2, 101, adc(0xffffffff, 5, [0, 16, 4095])),
    frame(kind.cancel, 3, 102, end(0xffffffff, 3)),
    frame(kind.shutdown, 4, 104)
  );
  assert.deepEqual(events.map(event => event.name), ['SYNC', 'BEGIN', 'ADC', 'CANCEL', 'SHUTDOWN']);
  assert.deepEqual(events[0].body, { utcUs: String(EPOCH), uncertaintyUs: 1234 });
  assert.deepEqual(events[1].body, {
    cycle: 4294967295,
    revision: 65535,
    exposureUs: 100000,
    channels: 16,
    repeats: 5
  });
  assert.deepEqual(events[2].body, { cycle: 4294967295, pass: 5, readings: [0, 16, 4095] });
  assert.deepEqual(events[3].body, { cycle: 4294967295, reason: 3 });
  assert.deepEqual(events[4].body, {});
  for (let index = 1; index < events.length; index++) {
    assert.equal(events[index - 1].end, events[index].offset);
  }
});

test('valid CRC with unknown kind or invalid fields remains indexed at exact boundaries', () => {
  const invalid = [
    frame(200, 2, 2, Buffer.from('SPTR')),
    frame(kind.shutdown, 3, 3, Buffer.alloc(1)),
    frame(kind.adc, 4, 4, adc(17, 0, [0, 5000, 10])),
    frame(kind.sync, 5, 5, sync(3n)),
    frame(kind.sync, 6, 6, sync(EPOCH, 0)),
    frame(kind.cancel, 7, 7, end(17, 9)),
    frame(kind.begin, 8, 8, begin(17, 0)),
    frame(kind.begin, 9, 9, begin(17, 1, 99)),
    frame(kind.begin, 10, 10, begin(17, 1, 1000, 2)),
    frame(kind.begin, 11, 11, begin(17, 1, 1000, 3, 0)),
    frame(kind.boot, 12, 12, boot(0)),
    frame(kind.boot, 13, 13, boot(), { boot: 0 }),
    frame(kind.boot, 14, 14, boot(), { version: 2 })
  ];
  const expected = [
    'wire-kind', 'payload-size', 'adc-code-range', 'sync-epoch', 'sync-uncertainty',
    'cancel-reason', 'cycle-identity', 'cycle-exposure', 'cycle-channels',
    'cycle-repeats', 'boot-identity', 'wire-boot-id', 'wire-version'
  ];
  const events = decode(...invalid);
  assert.equal(events.length, invalid.length);
  let offset = 0;
  for (const [i, event] of events.entries()) {
    assert.equal(event.type, 'packet');
    assert.equal(event.fault, expected[i]);
    assert.equal(event.body, undefined);
    assert.equal(event.offset, offset);
    offset += invalid[i].length;
    assert.equal(event.end, offset);
  }
});

test('a bad candidate cannot hide a valid later frame in its advertised payload', () => {
  const good = frame(kind.boot, 8, 12, boot());
  const envelope = frame(19, 1, 2, Buffer.concat([Buffer.alloc(10), good, Buffer.alloc(8)]));
  envelope[envelope.length - 1] ^= 1;
  const prefix = Buffer.from('preamble');
  const records = decode(prefix, envelope);
  const goodOffset = prefix.length + 20 + 10;
  assert.deepEqual(records[0], {
    type: 'discarded-bytes',
    offset: 0,
    end: goodOffset,
    candidates: { checksum: 1 }
  });
  assert.equal(records[1].type, 'packet');
  assert.equal(records[1].offset, goodOffset);
  assert.equal(records[1].digest, decode(good)[0].digest);
  assert.deepEqual(records[2], {
    type: 'discarded-bytes',
    offset: records[1].end,
    end: prefix.length + envelope.length,
    candidates: {}
  });
});

test('oversize candidate, short payload and incomplete header are distinct', () => {
  const tooLarge = frame(22, 2, 2, Buffer.alloc(257));
  const shortPayload = frame(kind.boot, 3, 3, boot()).subarray(0, 24);
  const records = decode(tooLarge, shortPayload);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].candidates, { 'oversize-payload': 1, 'short-payload': 1 });
  assert.deepEqual(decode(Buffer.from('SPTRx'))[0].candidates, { 'short-header': 1 });
  assert.deepEqual(decode(Buffer.from('SPT'))[0].candidates, {});
  assert.deepEqual(decode(Buffer.alloc(0)), []);
});

test('resume at evidence boundary preserves global offsets and candidate accounting', () => {
  const first = frame(kind.boot, 2, 3, boot());
  const noise = Buffer.from('another flag');
  const tail = frame(kind.shutdown, 3, 4);
  const bytes = Buffer.concat([first, noise, tail]);
  const whole = [...readCapture(bytes)];
  assert.deepEqual([...readCapture(bytes, first.length)], whole.slice(1));
  assert.deepEqual([...readCapture(bytes, first.length + noise.length)], whole.slice(2));
  assert.deepEqual([...readCapture(bytes, bytes.length)], []);
  assert.throws(() => [...readCapture(bytes, -1)], /cursor/);
  assert.throws(() => [...readCapture(bytes, bytes.length + 1)], /cursor/);
  assert.throws(() => [...readCapture(new Uint8Array(1))], /buffer/);
  assert.throws(() => [...readCapture(Buffer.alloc(MAX_CAPTURE_BYTES + 1))], /limit/);
});
