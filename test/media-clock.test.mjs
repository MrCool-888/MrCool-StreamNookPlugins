// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { tsTimestamp, mp4Init, mp4Timestamp } from '../src/media-clock.mjs';
import { readPrefix, Timeline } from '../src/timeline.mjs';
import { Boundary, PartWindow } from '../src/parts.mjs';

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8); h.write(type, 4);
  return Buffer.concat([h, body]);
}
function fullBox(type, version, payload) { return box(type, Buffer.from([version, 0, 0, 0]), payload); }
function trak(id, handler, scale) {
  const tk = Buffer.alloc(16); tk.writeUInt32BE(id, 8);
  const md = Buffer.alloc(16); md.writeUInt32BE(scale, 8);
  const hd = Buffer.alloc(12); hd.write(handler, 4);
  return box('trak', fullBox('tkhd', 0, tk), box('mdia', fullBox('mdhd', 0, md), fullBox('hdlr', 0, hd)));
}
function fragment(id, version, ticks) {
  const tid = Buffer.alloc(4); tid.writeUInt32BE(id);
  const tfhd = fullBox('tfhd', 0, tid);
  const time = Buffer.alloc(version ? 8 : 4);
  if (version) time.writeBigUInt64BE(BigInt(ticks)); else time.writeUInt32BE(ticks);
  return box('moof', box('traf', tfhd, fullBox('tfdt', version, time)));
}
function encodePts(ticks) {
  const v = BigInt(ticks), b = Buffer.alloc(14);
  b.set([0,0,1,0xe0,0,0,0,0x80,5]);
  b[9]=0x21 | (Number((v>>30n)&7n)<<1); b[10]=Number(v>>22n)&255;
  b[11]=1 | (Number((v>>15n)&127n)<<1); b[12]=Number(v>>7n)&255;
  b[13]=1 | (Number(v&127n)<<1);
  return Buffer.concat([b, Buffer.from([0, 0, 0, 1, 9, 0xf0])]);
}
function tsPacket(payload, { adaptation = false } = {}) {
  const b = Buffer.alloc(188, 0xff); b[0]=0x47; b[1]=0x40; b[2]=0x31;
  if (adaptation) { b[3]=0x30; b[4]=3; b[5]=0; b[6]=0; b[7]=0; payload.copy(b, 8); }
  else { b[3]=0x10; payload.copy(b, 4); }
  return b;
}

test('CMAF waits for a complete video moof and leaves the preceding mdat intact', () => {
  const parser = new Boundary({ trackId: 7, timescale: 90000 });
  const head = Buffer.concat([fragment(7, 1, 90000), box('mdat', Buffer.alloc(300)),
    fragment(2, 0, 172800), box('mdat', Buffer.alloc(50))]);
  const data = Buffer.concat([head, fragment(7, 1, 171000)]);
  assert.equal(parser.scan(data.subarray(0, 19)), undefined);
  assert.equal(parser.scan(data.subarray(0, data.length - 1)), undefined);
  assert.deepEqual(parser.scan(data), { offset: head.length, seconds: 0.9 });
  assert.throws(() => new Boundary({}).scan(Buffer.alloc(8)));
});

test('TS cuts at a timestamped video PES, ignoring interleaved audio', () => {
  const audio = encodePts(81000);
  audio[3] = 0xc0;
  const bytes = Buffer.concat([tsPacket(encodePts(0)), tsPacket(audio),
    tsPacket(encodePts(81000), { adaptation: true })]);
  const parser = new Boundary(null);
  assert.equal(parser.scan(bytes.subarray(0, 500)), undefined);
  assert.deepEqual(parser.scan(bytes), { offset: 376, seconds: 0.9 });
});

test('a timestamped continuation inside a compressed frame cannot end a piece', () => {
  const continuation = encodePts(75000);
  continuation.fill(0x55, 14);
  const start = tsPacket(encodePts(0));
  const partial = Buffer.concat([start, tsPacket(continuation)]);
  const parser = new Boundary(null);
  assert.equal(parser.scan(partial), undefined);
  assert.deepEqual(parser.scan(Buffer.concat([partial, tsPacket(encodePts(81000))])),
    { offset: 376, seconds: 0.9 });
});

test('the first long refill waits until the three-second startup gate can open', async t => {
  const second = Promise.withResolvers(), third = Promise.withResolvers();
  t.after(() => { second.resolve(); third.resolve(); });
  const packets = [0, 94500, 188100, 281700].map(pts => tsPacket(encodePts(pts)));
  const parts = new PartWindow('http://localhost', new AbortController().signal, null, async function* () {
    yield Buffer.concat(packets.slice(0, 2));
    await second.promise;
    yield packets[2];
    await third.promise;
    yield packets[3];
  }, new Map());
  const hint = { duration: 4.167, liveSequence: 11 };
  await parts.prepare({ window: [{ sequence: 10, segment: {} }] }, hint, true);
  parts.visible = 11;
  parts.append([], 11, hint, true);
  assert.deepEqual(await parts.read(11, 0), packets[0]);
  let advanced = false;
  const pending = parts.waitForPiece(11).then(result => { advanced = true; return result; });
  second.resolve();
  assert.deepEqual(await parts.read(11, 1), packets[1]);
  assert.equal(advanced, false);
  third.resolve();
  assert.equal(await pending, 'advanced');
  const next = [];
  parts.append(next, 11, hint, true);
  assert.equal(next.length, 8);
  assert.deepEqual(await parts.read(11, 2), packets[2]);
  assert.deepEqual(await parts.read(11, 3), packets[3]);
});

test('a playlist reload ahead of a new head request waits for fresh video only on an established stream', async t => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const packets = [0, 94500, 188100, 281700].map(pts => tsPacket(encodePts(pts)));
  const parts = new PartWindow('http://localhost', new AbortController().signal, null, async function* (uri) {
    yield Buffer.concat(packets.slice(0, 2));
    if (uri === 'next') await release.promise;
    yield Buffer.concat(packets.slice(2));
  }, new Map());
  const segment = { duration: 4.167 };
  const window = { window: [{ sequence: 10, segment }] };
  for (const [sn, uri] of [[11, 'first'], [12, 'next']]) {
    const hint = { ...segment, liveSequence: sn, uri };
    assert.equal(await parts.prepare(window, hint, true), true);
    parts.visible = sn;
    parts.append([], sn, hint, true);
    if (sn === 11) {
      assert.equal(await parts.waitForPiece(sn), undefined);
      assert.deepEqual(await parts.read(sn, 0), packets[0]);
    }
  }
  const pending = parts.waitForPiece(12);
  release.resolve();
  assert.equal(await pending, 'advanced');
  assert.deepEqual(await parts.read(12, 0), packets[0]);
});

test('a skipped cut keeps every remaining TS packet together, including on rewind', async () => {
  const data = [0, 10000, 20000, 30000, 40000, 50000, 60000, 70000, 94500, 216000, 308000]
    .map(pts => tsPacket(encodePts(pts)));
  const cache = new Map();
  const parts = new PartWindow('http://localhost', new AbortController().signal, null, async function* () {
    yield Buffer.concat(data.slice(0, 9));
    yield Buffer.concat(data.slice(9));
  }, cache);
  const hint = { duration: 4.167, liveSequence: 11 };
  assert.equal(await parts.prepare({ window: [{ sequence: 10, segment: {} }] }, hint, true), true);
  parts.visible = 11;
  parts.append([], 11, hint, true);
  assert.deepEqual(await parts.read(11, 1), Buffer.concat(data.slice(8)));
  assert.equal(parts.entries.get(11).frequentCuts, false);
  for (let i = 0; i < 2; i++) {
    const result = [];
    parts.append(result, 11, hint);
    assert.equal(result.length, 4);
    assert.deepEqual(await parts.read(11, 0), Buffer.concat(data.slice(0, 8)));
    assert.deepEqual(await parts.read(11, 1), Buffer.concat(data.slice(8)));
    assert.equal(await parts.read(11, 2), null);
    cache.clear();
  }
  assert.equal(parts.entries.get(11).frequentCuts, false);
});

test('a shortened long segment ends with real video and accounts for only the pieces listed', async () => {
  const data = [0, 93600, 188100, 243000].map(pts => tsPacket(encodePts(pts)));
  const finish = Promise.withResolvers();
  const parts = new PartWindow('http://localhost', new AbortController().signal, null, async function* () {
    yield Buffer.concat(data.slice(0, 2));
    await finish.promise;
    yield Buffer.concat(data.slice(2));
  }, new Map());
  const win = { window: [{ sequence: 10, segment: {} }] };
  const hint = { duration: 4.167, liveSequence: 11 };
  assert.equal(await parts.prepare(win, hint, true), true);
  parts.visible = 11;
  const opening = [];
  parts.append(opening, 11, hint, true);
  assert.equal(opening.length, 4);
  assert.deepEqual(await parts.read(11, 0), data[0]);
  assert.equal(await parts.read(11, 2), null);
  finish.resolve();
  assert.deepEqual(await parts.read(11, 1), data[1]);
  const confirmed = [];
  parts.append(confirmed, 11, { duration: 2.9 });
  assert.equal(confirmed.length, 6);
  assert.deepEqual(await parts.read(11, 2), Buffer.concat(data.slice(2)));
  assert.equal(await parts.read(11, 3), null);
  win.window[0].sequence = 12;
  await parts.prepare(win, null, false);
  assert.equal(parts.extra, 2);
});

test('an interrupted tail retries the same sequence without moving its split', async () => {
  const head = tsPacket(encodePts(0)), cut = tsPacket(encodePts(81000)), end = tsPacket(encodePts(126000));
  const cache = new Map();
  let reads = 0;
  async function* open() {
    reads++;
    yield Buffer.concat([head, cut]);
    if (reads === 1) throw Error('disconnected');
    yield end;
  }
  const controller = new AbortController();
  const parts = new PartWindow('http://localhost/', controller.signal, null, open, cache);
  const window = { window: [{ sequence: 10, segment: {} }] };
  for (let sn = 11; sn <= 17; sn++) {
    const hint = { liveSequence: sn, duration: 2 };
    assert.equal(await parts.prepare(window, hint, true), true);
    parts.visible = sn;
    assert.deepEqual(await parts.read(sn, 0), head);
    assert.deepEqual(await parts.read(sn, 1), Buffer.concat([cut, end]));
    assert.ok(cache.size <= 4);
  }
  assert.equal(reads, 8);
  assert.deepEqual(await parts.read(11, 0), head);
  assert.equal(reads, 9, 'older video is fetched again only on demand');
  window.window[0].sequence = 16;
  await parts.prepare(window, null, false);
  assert.equal(parts.extra, 5);
  assert.equal(await parts.read(11, 0), null);
  controller.abort();
  assert.equal(await parts.read(17, 0), null);
});

test('a midroll can delay an outstanding tail until the next clean playlist confirms it', async () => {
  const head = tsPacket(encodePts(0)), tail = tsPacket(encodePts(81000));
  const extra = tsPacket(encodePts(130000));
  const parts = new PartWindow('http://localhost/', new AbortController().signal, null, async function* (uri) {
    yield Buffer.concat([head, tail]);
    if (uri === 'confirmed') yield extra;
  }, new Map());
  const win = { window: [{ sequence: 1, segment: {} }] };
  const segment = { liveSequence: 2, duration: 2 };
  await parts.prepare(win, segment, true);
  parts.visible = 2;
  assert.deepEqual(await parts.read(2, 0), head);
  parts.visible = 1;
  let delivered = false;
  const pending = parts.read(2, 1).then(data => { delivered = true; return data; });
  assert.equal(await parts.read(2, 0), null, 'a hidden sequence cannot start a new download');
  assert.equal(delivered, false);
  parts.visible = 2;
  parts.append([], 2, { ...segment, uri: 'confirmed' });
  assert.deepEqual(await pending, Buffer.concat([tail, extra]));
  parts.visible = 1;
  const cancelled = parts.read(2, 1);
  parts.release();
  assert.equal(await cancelled, null);
});

test('one interrupted segment does not disable an established split feed', async () => {
  let requests = 0;
  const parts = new PartWindow('http://localhost/', new AbortController().signal, null, async function* () {
    if (++requests === 2) throw Error('interrupted');
    yield Buffer.concat([tsPacket(encodePts(0)), tsPacket(encodePts(81000))]);
  }, new Map());
  const win = { window: [{ sequence: 1, segment: {} }] };
  const prepare = liveSequence => parts.prepare(win, { liveSequence, duration: 2 }, true);
  assert.equal(await prepare(2), true);
  assert.equal(await prepare(3), false);
  assert.equal(await prepare(3), false);
  assert.equal(await prepare(4), true);
  assert.equal(requests, 3);
});

test('unsupported or oversized media stays whole, and retries are bounded', async () => {
  let reads = 0;
  const parts = new PartWindow('http://localhost/', new AbortController().signal, null, async function* () {
    reads++;
    yield Buffer.alloc(8 * 1024 * 1024 + 1);
  }, new Map());
  const win = { window: [{ sequence: 1, segment: {} }] };
  const first = { duration: 2, liveSequence: 5 };
  assert.equal(await parts.prepare(win, first, false), false);
  assert.equal(await parts.prepare(win, first, true), false);
  assert.equal(reads, 0, 'do not change a previously listed whole segment');
  for (const liveSequence of [6, 6, 7, 8]) {
    assert.equal(await parts.prepare(win, { duration: 2, liveSequence }, true), false);
    assert.equal(parts.append([], liveSequence, first), false);
  }
  assert.equal(reads, 1);
});

test('TS PTS reads a PES after adaptation field and prefers video', () => {
  const v = 90000n * 1234n, a = 90000n * 9n;
  const audio = encodePts(a);
  audio[3] = 0xc0;
  assert.equal(tsTimestamp(Buffer.concat([tsPacket(audio), tsPacket(encodePts(v), { adaptation: true }),
    tsPacket(encodePts(v + 90000n))])), 1234);
});
test('TS PTS falls back to audio and handles timestamps above 32 bits', () => {
  const ticks = (1n << 32n) + 90000n;
  const packet = tsPacket(Buffer.from(encodePts(ticks).map((x, i) => i === 3 ? 0xc0 : x)));
  assert.equal(tsTimestamp(packet), Number(ticks & ((1n << 33n) - 1n)) / 90000);
});
test('MP4 init selects video track and fragment matches track id', () => {
  const init = mp4Init(box('moov', trak(2, 'soun', 48000), trak(7, 'vide', 90000)));
  assert.deepEqual(init, { trackId: 7, timescale: 90000 });
  assert.equal(mp4Timestamp(Buffer.concat([fragment(2, 0, 48000), fragment(7, 0, 450000)]), init), 5);
});
test('MP4 init falls back to audio and tfdt v1 supports 64-bit ticks', () => {
  const init = mp4Init(box('moov', trak(3, 'soun', 1000)));
  assert.deepEqual(init, { trackId: 3, timescale: 1000 });
  const ticks = (1n << 32n) + 2000n;
  assert.equal(mp4Timestamp(fragment(3, 1, ticks), init), Number(ticks) / 1000);
});
test('malformed and truncated inputs safely return null', () => {
  assert.equal(tsTimestamp(new Uint8Array([0x47, 0x40])), null);
  assert.equal(mp4Init(Buffer.from([0,0,0,1,0x6d,0x6f,0x6f,0x76])), null);
  assert.equal(mp4Timestamp(fragment(1, 1, 22).subarray(0, 18), { trackId: 1, timescale: 1 }), null);
  assert.equal(mp4Timestamp(new Uint8Array(70000), null), null);
});

const a = { liveSequence: 10, duration: 2, epoch: 1, date: 10000, elapsed: 10, uri: 'a', map: null };
const b = { ...a, liveSequence: 11, date: 12000, elapsed: 12, uri: 'b' };

test('TS rollover is valid, but clock mismatches poison unavailable probes for the same profile', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let ticks = 90000n;
  const clock = new Timeline(async uri => {
    if (ticks === null) throw new Error('no range response');
    return tsPacket(encodePts(uri === 'a' ? (1n << 33n) - 90000n : ticks));
  }, new AbortController().signal);
  assert.equal(await clock.compatible(a, b, 'host', 'embed'), true);
  ticks = 800000000n;
  assert.equal(await clock.compatible(a, b, 'host', 'popout'), false);
  now = 20001;
  assert.equal(await clock.compatible(a, b, 'host', 'embed'), false);
  ticks = null;
  assert.equal(await clock.compatible(a, b, 'host', 'embed'), false);
  assert.equal(await clock.compatible(a, b, 'host', 'site'), true);
  assert.equal(await clock.compatible(a, { ...b, epoch: 2 }, 'host', 'site'), false);
  assert.equal(await clock.compatible(a, { ...b, elapsed: 9400 }, 'host', 'site'), false);
});

test('fMP4 verification expires, follows map changes and evicts bad initialization data', async t => {
  let now = 0, calls = 0, initReads = 0, mismatch = false;
  t.mock.method(performance, 'now', () => now);
  const clock = new Timeline(async uri => {
    calls++;
    if (uri.startsWith('init')) {
      initReads++;
      return box('moov', trak(1, 'vide', 1000));
    }
    return fragment(1, 1, uri === 'a' ? 1000 : mismatch ? 9999999 : 3000);
  }, new AbortController().signal);
  const check = map => clock.compatible({ ...a, map: 'initA' }, { ...b, map }, 'host', 'embed');
  assert.equal(await check('initB'), true);
  assert.equal(await check('initB'), true);
  assert.equal(calls, 4);
  now = 21000;
  assert.equal(await check('initB'), true);
  assert.equal(calls, 6);
  now = 61000;
  assert.equal(await check('initB'), true);
  assert.equal(initReads, 4);
  mismatch = true;
  assert.equal(await check('initC'), false);
  assert.equal(clock.inits.has('initC'), false);
  assert.equal(clock.inits.has('initA'), false);
  mismatch = false;
  for (let i = 0; i < 80; i++) assert.equal(await check('init' + i), true);
  assert.equal(clock.inits.size, 64);
  assert.equal(clock.verified.size, 64);
});

test('clock probes stay on Twitch and stop at 64 KiB even if the CDN ignores Range', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (uri, options) => {
    assert.equal(new URL(uri).hostname, 'media.ttvnw.net');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Range, 'bytes=0-65535');
    return new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(90000)); },
      cancel() { cancelled = true; },
    }));
  });
  await assert.rejects(readPrefix('https://example.org/video'), /Unsupported media host/);
  assert.equal((await readPrefix('https://media.ttvnw.net/video')).length, 65536);
  assert.equal(cancelled, true);
});
