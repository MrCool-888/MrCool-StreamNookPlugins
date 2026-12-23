// SPDX-License-Identifier: GPL-3.0-only

const MAX = 65536;
const bytesOf = (value) => value instanceof Uint8Array ? value.subarray(0, MAX) : null;

function ptsAt(b, p) {
  if (p + 14 > b.length || b[p] !== 0 || b[p + 1] !== 0 || b[p + 2] !== 1) return null;
  const stream = b[p + 3];
  if (!((stream >= 0xe0 && stream <= 0xef) || (stream >= 0xc0 && stream <= 0xdf))) return null;
  const flags = b[p + 7], hlen = b[p + 8];
  if ((flags & 0x80) === 0 || hlen < 5 || p + 14 > b.length) return null;
  const q = p + 9;
  if ((b[q] & 1) !== 1 || (b[q + 2] & 1) !== 1 || (b[q + 4] & 1) !== 1) return null;
  const ticks = (BigInt((b[q] >> 1) & 7) << 30n) | (BigInt(b[q + 1]) << 22n) |
    (BigInt((b[q + 2] >> 1) & 0x7f) << 15n) | (BigInt(b[q + 3]) << 7n) | BigInt((b[q + 4] >> 1) & 0x7f);
  return Number(ticks) / 90000;
}

/** Return the first video PES PTS, or the first audio PES PTS if video is absent. */
export function tsTimestamp(input) {
  const b = bytesOf(input); if (!b) return null;
  const streams = new Map();
  let audio = null;
  for (let p = 0; p + 188 <= b.length; p += 188) {
    if (b[p] !== 0x47 || (b[p + 1] & 0x80) || (b[p + 3] & 0xc0)) continue;
    const afc = (b[p + 3] >> 4) & 3;
    if (!afc || afc === 2) continue;
    let q = p + 4;
    if (afc === 3) { if (q >= p + 188) continue; q += 1 + b[q]; }
    if (q >= p + 188) continue;
    const pid = ((b[p + 1] & 0x1f) << 8) | b[p + 2];
    if ((b[p + 1] & 0x40) !== 0) streams.set(pid, []);
    const arr = streams.get(pid); if (!arr || arr.length >= 32) continue;
    for (; q < p + 188 && arr.length < 32; q++) arr.push(b[q]);
    if (arr.length < 14) continue;
    streams.delete(pid);
    const head = Uint8Array.from(arr);
    const value = ptsAt(head, 0); if (value === null) continue;
    const stream = head[3];
    if (stream >= 0xe0 && stream <= 0xef) return value;
    else if (audio === null) audio = value;
  }
  return audio;
}

function u32(b, p) { return p + 4 <= b.length ? b[p] * 0x1000000 + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3] : null; }
function u64(b, p) { if (p + 8 > b.length) return null; return (BigInt(u32(b, p)) << 32n) | BigInt(u32(b, p + 4)); }
function boxes(b, start, end) {
  const out = []; let p = start, count = 0;
  while (p + 8 <= end && count++ < 1024) {
    let size = u32(b, p); const type = String.fromCharCode(b[p+4], b[p+5], b[p+6], b[p+7]);
    let head = 8;
    if (size === 1) { const n = u64(b, p + 8); if (n === null || n > BigInt(Number.MAX_SAFE_INTEGER)) break; size = Number(n); head = 16; }
    else if (size === 0) size = end - p;
    if (size < head || p + size > end) break;
    out.push({ type, start: p, data: p + head, end: p + size }); p += size;
  }
  return out;
}
function child(b, box, type) { return boxes(b, box.data, box.end).find(x => x.type === type) ?? null; }
function fullVersion(b, box) { return box && box.data < box.end ? b[box.data] : -1; }
function trackId(b, trak) {
  const tkhd = child(b, trak, 'tkhd'); if (!tkhd) return null;
  const v = fullVersion(b, tkhd);
  if (v !== 0 && v !== 1) return null;
  const off = tkhd.data + (v === 1 ? 20 : 12);
  return off + 4 <= tkhd.end ? u32(b, off) : null;
}
function mdiaInfo(b, trak) {
  const mdia = child(b, trak, 'mdia'); if (!mdia) return null;
  const hdlr = child(b, mdia, 'hdlr'), mdhd = child(b, mdia, 'mdhd');
  if (!hdlr || !mdhd || hdlr.data + 12 > hdlr.end) return null;
  const handler = String.fromCharCode(b[hdlr.data+8], b[hdlr.data+9], b[hdlr.data+10], b[hdlr.data+11]);
  const v = fullVersion(b, mdhd);
  if (v !== 0 && v !== 1) return null;
  const off = mdhd.data + (v === 1 ? 20 : 12);
  const timescale = off + 4 <= mdhd.end ? u32(b, off) : null;
  return timescale ? { handler, timescale } : null;
}

/** Read the video track ID and media timescale from an MP4 init prefix. */
export function mp4Init(input) {
  const b = bytesOf(input); if (!b) return null;
  for (const moov of boxes(b, 0, b.length).filter(x => x.type === 'moov')) {
    let audio = null;
    for (const trak of boxes(b, moov.data, moov.end).filter(x => x.type === 'trak')) {
      const id = trackId(b, trak), info = mdiaInfo(b, trak); if (!id || !info) continue;
      if (info.handler === 'vide') return { trackId: id, timescale: info.timescale };
      if (!audio && info.handler === 'soun') audio = { trackId: id, timescale: info.timescale };
    }
    if (audio) return audio;
  }
  return null;
}

/** Read tfdt for the initialized track from an MP4 media fragment. */
export function mp4Timestamp(input, init) {
  const b = bytesOf(input);
  if (!b || !init || !Number.isInteger(init.trackId) || !Number.isFinite(init.timescale) || init.timescale <= 0) return null;
  for (const moof of boxes(b, 0, b.length).filter(x => x.type === 'moof')) {
    for (const traf of boxes(b, moof.data, moof.end).filter(x => x.type === 'traf')) {
      const tfhd = child(b, traf, 'tfhd'), tfdt = child(b, traf, 'tfdt');
      if (!tfhd || !tfdt || tfhd.data + 8 > tfhd.end) continue;
      if (u32(b, tfhd.data + 4) !== init.trackId) continue;
      const version = fullVersion(b, tfdt); let ticks;
      if (version === 0 && tfdt.data + 8 <= tfdt.end) ticks = u32(b, tfdt.data + 4);
      else if (version === 1 && tfdt.data + 12 <= tfdt.end) ticks = u64(b, tfdt.data + 4);
      else continue;
      if (ticks !== null) return Number(ticks) / init.timescale;
    }
  }
  return null;
}
