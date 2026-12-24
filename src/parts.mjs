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

async function wholeSegment(uri, signal, open) {
    const chunks = [];
    let size = 0;
    for await (const bytes of await open(uri, signal)) {
        size += bytes.length;
        if (size > MAX_BYTES) fail();
        chunks.push(bytes);
    }
    return size ? Buffer.concat(chunks, size) : null;
}

// Split on a movie fragment or a video PES starting with an access unit.
// Never cut through an MP4 box, a transport packet or a video access unit.
export class Boundary {
    constructor(init) {
        this.init = init;
        this.offset = 0;
    }

    scan(data, minimum = 0.81, maximum = 0.97) {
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
                // Twitch can start a timestamped PES midway through a frame.
                // hls.js flushes that incomplete frame at the end of a piece.
                // Require an Annex B access unit delimiter (AVC or HEVC).
                const start = payload + 9 + data[payload + 8];
                if (start + 5 > i + 188 || data[start] || data[start + 1]) continue;
                const marker = start + (data[start + 2] === 0 ? 3 : 2);
                const nal = data[marker + 1];
                if (data[marker] !== 1 || (nal !== 0x09 && nal !== 0x46)) continue;
                timestamp = tsTimestamp(data.subarray(i, i + 188));
            }
            if (!Number.isFinite(timestamp)) continue;
            this.start ??= timestamp;
            const elapsed = timestamp - this.start;
            // Keep the first piece short enough that the host's 3 s gate
            // opens on the second piece of a normal two-second segment.
            if (elapsed > maximum) fail();
            if (elapsed >= minimum) return { offset: i, seconds: Number(elapsed.toFixed(5)) };
        }
    }
}

// Consume the response once. Publish a split only after a real boundary
// arrives. The player can read the first piece while the tail is in flight.
async function download(entry, signal, open, ready) {
    const body = await open(entry.uri, signal);
    const parser = new Boundary(entry.init);
    let data = Buffer.alloc(128 * 1024), length = 0, offset = 0, index = 0;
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
        while (index < (entry.finalCount ?? ready.length) - 1) {
            const target = entry.duration * (index + 1) / ready.length;
            const cut = ready.length === 2 ? parser.scan(data.subarray(0, length)) :
                parser.scan(data.subarray(0, length), target - 0.02, target + 0.16);
            if (!cut) break;
            // Refetches must reproduce every boundary already served.
            if (entry.cuts[index] && entry.cuts[index] !== cut.seconds) fail();
            entry.cuts[index] = cut.seconds;
            ready[index++].resolve(Buffer.from(data.subarray(offset, cut.offset)));
            offset = cut.offset;
        }
    }
    if (!index || index < entry.cuts.length || length <= offset) fail();
    // An ad can end a long segment early. The bytes after the last real
    // cut are the final playable piece, even if we expected another second.
    if (entry.finalCount && entry.finalCount !== index + 1) fail();
    entry.finalCount = index + 1;
    ready[index].resolve(Buffer.from(data.subarray(offset, length)));
    for (let i = index + 1; i < ready.length; i++) ready[i].resolve(null);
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
        this.whole = new Map();
        this.maps = new Map();
        this.extra = 0;
    }

    remember(entry, value) {
        if (this.cache.size >= CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(entry, value);
        return value;
    }

    // A new WebView connection can take longer than the entire live buffer.
    // Reuse the playlist connection for confirmed media on the tight path.
    // Only the opening segment is fetched ahead of a player request.
    prepareWhole(items, hint, enabled) {
        const first = items[0].sequence;
        for (const [sn, entry] of this.whole) {
            if (sn >= first) continue;
            this.cache.delete(entry);
            this.whole.delete(sn);
        }
        for (const [uri, entry] of this.maps) {
            if (items.some(item => item.segment.map === uri)) continue;
            this.cache.delete(entry);
            this.maps.delete(uri);
        }
        if (!enabled) return;
        const last = items.at(-1);
        this.start ??= last.sequence - (hint ? 0 : 1);
        for (const { sequence, segment } of items) {
            if (sequence < this.start || !segment.verifiedLive || this.entries.has(sequence) ||
                this.whole.has(sequence) || segment.duration < 1.95 || segment.duration > 2.05) continue;
            const entry = { uri: segment.uri };
            this.whole.set(sequence, entry);
            if (segment.map && !this.maps.has(segment.map)) {
                this.maps.set(segment.map, { uri: segment.map, sequence });
            }
            if (sequence === this.start) this.fetchWhole(entry);
        }
    }

    fetchWhole(entry) {
        const signal = AbortSignal.any([this.signal, AbortSignal.timeout(PROBE_MS)]);
        return this.remember(entry, wholeSegment(entry.uri, signal, this.open).catch(() => null));
    }

    async readWhole(sn, map) {
        const entry = map ? [...this.maps.values()].find(item => item.sequence === sn) : this.whole.get(sn);
        if (!entry || this.signal.aborted) return null;
        const data = await (this.cache.get(entry) ?? this.fetchWhole(entry));
        if (this.signal.aborted) return null;
        return data ? { data } : { redirect: entry.uri };
    }

    mapUrl(uri) {
        const entry = this.maps.get(uri);
        return entry ? this.base + '/' + entry.sequence + '/init.mp4' : uri;
    }

    async matchesPrefix(sn, uri) {
        // Compare only already downloaded bytes against a bounded CDN range.
        // A cache miss or an inconclusive response keeps the normal boundary.
        const pieces = this.cache.get(this.entries.get(sn));
        if (!pieces || !this.readPrefix || this.signal.aborted) return false;
        const head = await pieces[0];
        if (!head || head.length < 65536) return false;
        try {
            const signal = AbortSignal.any([this.signal, AbortSignal.timeout(250)]);
            const prefix = await this.readPrefix(uri, signal);
            return !signal.aborted && prefix.length === 65536 && head.subarray(0, 65536).equals(prefix);
        } catch { return false; }
    }

    load(entry, controller = new AbortController()) {
        const timeout = Math.ceil(entry.duration * 1000) + 2000;
        const signal = AbortSignal.any([this.signal, controller.signal, AbortSignal.timeout(timeout)]);
        const ready = Array.from({ length: entry.count }, () => Promise.withResolvers());
        const parts = ready.map(part => part.promise);
        download(entry, signal, this.open, ready).catch(() => {
            for (const part of ready) part.resolve(null);
        });
        // One shared budget across renditions and streams. Keep metadata
        // for older numbers so a rewind can refetch the same boundaries.
        return this.remember(entry, parts);
    }

    async split(hint, established) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), established ? 1800 : PROBE_MS);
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
            const entry = { uri: hint.uri, init, duration: hint.duration, count: hint.duration > 3 ? 4 : 2, listed: 2, cuts: [] };
            const pieces = this.load(entry, controller);
            if (await pieces[0]) {
                // On a late join several seconds may already be on the wire.
                // Include that burst in the first playlist instead of making
                // the player wait a full reload to reach its startup gate.
                clearTimeout(timer);
                if (entry.count === 4 && !established) {
                    await Promise.race([pieces[2], new Promise(resolve => setTimeout(resolve, 120))]);
                }
                return entry;
            }
            this.cache.delete(entry);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }

    async prepare(window, hint, enabled) {
        const first = window.window[0].sequence;
        this.prepareWhole(window.window, hint, enabled);
        for (const [sn, entry] of this.entries) {
            if (sn < first) {
                entry?.resume?.resolve();
                if (entry) this.extra += entry.listed - 1;
                this.cache.delete(entry);
                this.entries.delete(sn);
            }
        }
        if (!hint) return false;
        const sn = hint.liveSequence;
        // Never change a whole segment into a split after listing it.
        if (!this.entries.has(sn)) {
            const eligible = enabled && ((hint.duration >= 1.95 && hint.duration <= 2.05) ||
                (!hint.map && hint.duration >= 3.95 && hint.duration <= 4.2)) &&
                performance.now() >= (this.retryAt ?? 0);
            // A single slow segment during an ad transition shouldn't
            // disable a working split stream for the rest of the break.
            const established = !!this.entries.get(sn - 1);
            const entry = eligible ? await this.split(hint, established).catch(() => null) : null;
            if (eligible && !entry && !established) this.retryAt = performance.now() + 30000;
            this.entries.set(sn, entry);
        }
        return !!this.entries.get(sn);
    }

    release() {
        for (const entry of this.entries.values()) {
            entry?.resume?.resolve();
            this.cache.delete(entry);
        }
        for (const entry of this.whole.values()) this.cache.delete(entry);
        for (const entry of this.maps.values()) this.cache.delete(entry);
        this.whole.clear();
        this.maps.clear();
        this.entries.clear();
    }

    async waitForPiece(sn) {
        const entry = this.entries.get(sn);
        if (!entry?.headServed || sn !== this.visible) return;
        if (entry.cuts.length >= entry.listed) return 'advanced';
        const pending = this.cache.get(entry)?.[entry.listed - 1];
        if (!pending || !await pending) return;
        return entry.cuts.length >= entry.listed ? 'advanced' : 'complete';
    }

    startDepth(hint) {
        const entry = this.entries.get(hint.liveSequence);
        if (entry?.count !== 4) return hint.duration;
        return hint.duration * (entry.cuts.length + 1) / entry.count;
    }

    waitForTail(entry) {
        // The player can already have the first piece when a midroll
        // withdraws the second. Wait one reload for clean confirmation.
        // No bytes are released while the sequence is hidden.
        if (!entry.resume) {
            const pending = Promise.withResolvers();
            entry.resume = pending;
            const timer = setTimeout(pending.resolve, 1500);
            pending.promise.then(() => clearTimeout(timer));
        }
        return entry.resume.promise;
    }

    async read(sn, part) {
        const entry = this.entries.get(sn);
        if (!entry || this.signal.aborted || part >= entry.listed) return null;
        const visible = () => !this.signal.aborted && sn <= this.visible && this.entries.get(sn) === entry;
        const canWait = part > 0 && entry.headServed;
        if (canWait && sn > this.visible) await this.waitForTail(entry);
        if (!visible()) return null;
        const revision = entry.revision;
        const parts = this.cache.get(entry) ?? this.load(entry);
        let bytes = await parts[part];
        if (canWait && sn > this.visible && !this.signal.aborted) await this.waitForTail(entry);
        if (!visible()) return null;
        if (entry.revision !== revision) bytes = null;
        // A broken connection after the first piece must not strand the
        // second. Retry once using the refreshed URL when already confirmed.
        if (!bytes) {
            if (this.cache.get(entry) === parts) this.cache.delete(entry);
            bytes = await (this.cache.get(entry) ?? this.load(entry))[part];
        }
        if (!visible()) return null;
        if (part === 0 && bytes) entry.headServed = true;
        return bytes;
    }

    append(lines, sn, segment, inProgress = false) {
        if (this.whole.has(sn)) {
            lines.push('#EXTINF:' + segment.duration + ',live', this.base + '/' + sn + '/whole.ts');
            return true;
        }
        const entry = this.entries.get(sn);
        if (!entry) return false;
        if (entry.resume && entry.uri !== segment.uri) {
            // A withdrawn request must resume from the replacement's clean
            // URL when it differs. Never retain the old payload for a rewind.
            entry.revision = (entry.revision ?? 0) + 1;
            this.cache.delete(entry);
        }
        entry.uri = segment.uri;
        entry.resume?.resolve();
        entry.resume = null;
        // Publish only pieces whose first packet has arrived. Freeze the
        // count before assigning playlist sequence numbers to later video.
        if (!inProgress) entry.finalCount ??= entry.cuts.length + 1;
        entry.listed = entry.finalCount ?? entry.cuts.length + 1;
        const url = this.base + '/' + sn + '/';
        // The later access units are still being encoded. Keep the published
        // offsets stable across reloads and let the decoder use the media PTS.
        entry.offsets ??= Array.from({ length: entry.count - 1 }, (_, i) =>
            entry.cuts[i] ?? entry.duration * (i + 1) / entry.count);
        let previous = 0;
        for (let i = 0; i < entry.listed; i++) {
            const final = i + 1 === entry.listed && !inProgress;
            const end = final && segment.duration > previous ? segment.duration : entry.offsets[i] ?? entry.duration;
            lines.push('#EXTINF:' + Number((end - previous).toFixed(5)) + ',live', url + i + '.ts');
            previous = end;
        }
        return true;
    }
}
