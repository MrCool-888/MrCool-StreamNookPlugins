// SPDX-License-Identifier: GPL-3.0-only
import { resolve } from './hls.mjs';
import { mp4Init, mp4Timestamp, tsTimestamp } from './media-clock.mjs';

const PREFIX_BYTES = 65536;
const TS_PERIOD = 2 ** 33 / 90000;
const PROBE_MS = 250;

// Never relay segment bodies. A CDN may ignore Range, so stop reading at the cap.
export async function readPrefix(uri, signal) {
    const response = await fetch(resolve(uri, uri), {
        headers: { Range: 'bytes=0-' + (PREFIX_BYTES - 1) },
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
    });
    if (!response.ok || !response.body?.getReader) {
        await response.body?.cancel();
        throw new Error('Media clock unavailable');
    }
    const reader = response.body.getReader();
    const bytes = new Uint8Array(PREFIX_BYTES);
    let length = 0;
    try {
        while (length < bytes.length) {
            const { done, value } = await reader.read();
            if (done) break;
            const slice = value.subarray(0, bytes.length - length);
            bytes.set(slice, length);
            length += slice.length;
        }
    } finally {
        void reader.cancel().catch(() => {});
    }
    return bytes.subarray(0, length);
}

function remember(cache, key, value, ttl) {
    cache.delete(key);
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    cache.set(key, { value, expires: performance.now() + ttl });
}

function cached(cache, key) {
    const entry = cache.get(key);
    if (entry?.expires > performance.now()) return entry.value;
    cache.delete(key);
}

// A verifier belongs to one rendition of one playback session. Reuse successful
// probes only for the same profiles, playlists, containers and discontinuities.
export class Timeline {
    constructor(read, signal) {
        this.read = read;
        this.signal = signal;
        this.inits = new Map();
        this.verified = new Map();
        this.mismatches = new Set();
    }

    async timestamp(segment, signal) {
        const map = segment.map;
        const bytes = this.read(segment.uri, signal);
        if (!map) return tsTimestamp(await bytes);
        const [data, info] = await Promise.all([bytes,
            cached(this.inits, map) ?? this.read(map, signal).then(mp4Init)]);
        if (!info || signal.aborted) return null;
        if (!this.inits.has(map)) remember(this.inits, map, info, 60000);
        return mp4Timestamp(data, info);
    }

    async compatible(a, b, from, to) {
        if (!!a.map !== !!b.map) return false;
        const distance = b.liveSequence - a.liveSequence;
        const delta = a.date >= 0 && b.date >= 0 ? (b.date - a.date) / 1000 : null;
        const elapsed = a.elapsed != null && b.elapsed != null ? b.elapsed - a.elapsed : null;
        const expected = distance === 1 ? a.duration : delta ?? distance * a.duration;
        if (distance <= 0 || expected <= 0 ||
            (delta !== null && Math.abs(delta - distance * a.duration) > Math.max(0.5, (distance - 1) * 1.5))) return false;
        const key = JSON.stringify([from, to, a.epoch, b.epoch, a.map, b.map]);
        const risky = distance > 1 || a.epoch !== b.epoch || b.discontinuity || this.mismatches.has(key) ||
            (elapsed !== null && Math.abs(elapsed - expected) > 0.5);
        if (!risky && cached(this.verified, key)) return true;
        if (!this.read) return !risky;
        const signal = AbortSignal.any([this.signal, AbortSignal.timeout(PROBE_MS)]);
        // Distinguish an unavailable range request from a readable but malformed segment.
        const [left, right] = await Promise.allSettled([this.timestamp(a, signal), this.timestamp(b, signal)]);
        if (this.signal.aborted) return false;
        const x = left.value, y = right.value;
        if (Number.isFinite(x) && Number.isFinite(y)) {
            const drift = y - x - expected;
            const error = a.map ? drift : drift - Math.round(drift / TS_PERIOD) * TS_PERIOD;
            if (Math.abs(error) <= 1) {
                remember(this.verified, key, true, 20000);
                this.mismatches.delete(key);
                return true;
            }
        } else if (!(Number.isFinite(x) && y === null)) {
            return !risky && (delta !== null || elapsed !== null || distance === 1);
        }
        this.verified.delete(key);
        this.inits.delete(a.map);
        this.inits.delete(b.map);
        if (this.mismatches.size >= 64) this.mismatches.delete(this.mismatches.values().next().value);
        this.mismatches.add(key);
        return false;
    }
}
