// SPDX-License-Identifier: GPL-3.0-only
import { resolve } from './hls.mjs';
import { mp4Init, mp4Timestamp, tsTimestamp } from './media-clock.mjs';

const MAX_BYTES = 8 * 1024 * 1024;
const CACHE_LIMIT = 4;
const PROBE_MS = 1400;
function fail() { throw new Error('Unsupported media fragment'); }

export async function openMedia(uri, signal) {
    const response = await fetch(resolve(uri, uri), { signal, redirect: 'error', cache: 'no-store', credentials: 'omit' });
    if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        fail();
    }
    return response.body;
}

// Split on an existing movie fragment or the start of a video PES packet.
// Never cut through an MP4 box, a transport packet or a video access unit.
export class Boundary {
    constructor(init) {
        this.init = init;
        this.offset = 0;
    }

    scan(data) {
        const init = this.init;
        while (this.offset + (init ? 8 : 188) <= data.length) {
            const i = this.offset;
            let timestamp;
            if (init) {
                const size = data.readUInt32BE(i);
                if (size < 8 || size > MAX_BYTES) fail();
                if (i + size > data.length) return;
                this.offset += size;
                if (data.toString('ascii', i + 4, i + 8) !== 'moof') continue;
                timestamp = mp4Timestamp(data.subarray(i, i + size), init);
            } else {
                if (data[i] !== 0x47) fail();
                this.offset += 188;
                if (!(data[i + 1] & 0x40)) continue;
                const payload = i + 4 + (data[i + 3] & 0x20 ? 1 + data[i + 4] : 0);
                if (payload + 14 > i + 188 || (data[payload + 3] & 0xf0) !== 0xe0) continue;
                timestamp = tsTimestamp(data.subarray(i, i + 188));
            }
            if (!Number.isFinite(timestamp)) continue;
            this.start ??= timestamp;
            const elapsed = timestamp - this.start;
            // Keep the first piece short enough that the host's 3 s gate
            // opens on the second piece of a normal two-second segment.
            if (elapsed > 0.97) fail();
            if (elapsed >= 0.81) return { offset: i, seconds: Number(elapsed.toFixed(5)) };
        }
    }
}

// Consume the response once. Publish a split only after a real boundary
// arrives. The player can read the first piece while the tail is in flight.
async function download(entry, signal, open, ready) {
    const body = await open(entry.uri, signal);
    const parser = new Boundary(entry.init);
    let data = Buffer.alloc(128 * 1024), length = 0, cut;
    for await (const bytes of body) {
        const end = length + bytes.length;
        if (end > MAX_BYTES) fail();
        if (end > data.length) {
            const grown = Buffer.alloc(Math.min(MAX_BYTES, Math.max(end, data.length * 2)));
            data.copy(grown, 0, 0, length);
            data = grown;
        }
        data.set(bytes, length);
        length = end;
        if (cut) continue;
        cut = parser.scan(data.subarray(0, length));
        if (!cut) continue;
        if (entry.seconds && entry.seconds !== cut.seconds) fail();
        entry.seconds = cut.seconds;
        ready.resolve(Buffer.from(data.subarray(0, cut.offset)));
    }
    if (!cut || length <= cut.offset) fail();
    return Buffer.from(data.subarray(cut.offset, length));
}

// Only the desktop playlist counts the extra pieces. Ad detection and
// clock checks continue to use the original broadcast sequence numbers.
export class PartWindow {
    constructor(base, signal, readPrefix, open, cache) {
        this.base = base;
        this.signal = signal;
        this.readPrefix = readPrefix;
        this.open = open;
        this.cache = cache;
        this.entries = new Map();
        this.extra = 0;
    }

    load(entry, controller = new AbortController()) {
        const signal = AbortSignal.any([this.signal, controller.signal, AbortSignal.timeout(4000)]);
        const ready = Promise.withResolvers();
        const parts = [ready.promise, download(entry, signal, this.open, ready).catch(() => {
            ready.resolve(null);
            return null;
        })];
        // One shared budget across renditions and streams. Keep metadata
        // for older numbers so a rewind can refetch the same boundaries.
        if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(entry, parts);
        return parts;
    }

    async split(hint) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PROBE_MS);
        try {
            let init;
            if (hint.map) {
                if (this.map !== hint.map) {
                    const signal = AbortSignal.any([this.signal, controller.signal]);
                    this.init = mp4Init(await this.readPrefix(hint.map, signal));
                    this.map = hint.map;
                }
                init = this.init;
                if (!init) return null;
            }
            const entry = { uri: hint.uri, init, duration: hint.duration };
            if (await this.load(entry, controller)[0]) return entry;
            this.cache.delete(entry);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    async prepare(window, hint, enabled) {
        const first = window.window[0].sequence;
        for (const [sn, entry] of this.entries) {
            if (sn < first) {
                if (entry) this.extra++;
                this.cache.delete(entry);
                this.entries.delete(sn);
            }
        }
        if (!hint) return false;
        const sn = hint.liveSequence;
        // Never change how many playlist records an already listed number
        // occupies, including when a slow or unsupported probe fell back.
        if (!this.entries.has(sn)) {
            const eligible = enabled && hint.duration >= 1.95 && hint.duration <= 2.05 &&
                performance.now() >= (this.retryAt ?? 0);
            const entry = eligible ? await this.split(hint).catch(() => null) : null;
            if (eligible && !entry) this.retryAt = performance.now() + 30000;
            this.entries.set(sn, entry);
        }
        return !!this.entries.get(sn);
    }

    release() {
        for (const entry of this.entries.values()) this.cache.delete(entry);
        this.entries.clear();
    }

    async read(sn, part) {
        const entry = this.entries.get(sn);
        if (!entry || sn > this.visible || this.signal.aborted) return null;
        const parts = this.cache.get(entry) ?? this.load(entry);
        let bytes = await parts[part];
        // A broken connection after the first piece must not strand the
        // second. Retry once using the refreshed URL when already confirmed.
        if (!bytes && !this.signal.aborted && sn <= this.visible) {
            if (this.cache.get(entry) === parts) this.cache.delete(entry);
            bytes = await (this.cache.get(entry) ?? this.load(entry))[part];
        }
        return !this.signal.aborted && sn <= this.visible ? bytes : null;
    }

    append(lines, sn, segment) {
        const entry = this.entries.get(sn);
        if (!entry) return false;
        entry.uri = segment.uri;
        // A truncated confirmation at a stream boundary must not give
        // the already advertised tail a zero or negative duration.
        const duration = segment.duration > entry.seconds ? segment.duration : entry.duration;
        const url = this.base + '/' + sn + '/';
        lines.push('#EXTINF:' + entry.seconds + ',live', url + '0.ts',
            '#EXTINF:' + Number((duration - entry.seconds).toFixed(5)) + ',live', url + '1.ts');
        return true;
    }
}
