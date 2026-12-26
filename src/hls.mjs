// Adapted from Twitch CleanFeed v1.2.7 (c169fc6). SPDX-License-Identifier: GPL-3.0-only
// Ad boundaries and clean-segment recovery also adapt GiginoTV/Twitch-Adblock v1.4.0.
// See NOTICE for upstream attribution.

const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER - 256;
// Cover the host's three-second gate plus hls.js's fragment lookup tolerance.
const STARTUP_BUFFER = 3.5;
const SEGMENT_DURATION_MARGIN = 0.15;
const AD_RANGE = /stitched-ad|twitch-stitched|twitch-ad-quartile|X-TV-TWITCH-AD|SCTE35-OUT|AMAZON-AD/i;
function attributes(input) {
    const result = Object.create(null);
    let start = 0, quoted = false;
    for (let i = 0; i <= input.length; i++) {
        if (input[i] === '"') quoted = !quoted;
        if (i !== input.length && (input[i] !== ',' || quoted)) continue;
        const part = input.slice(start, i).trim(), equals = part.indexOf('=');
        if (equals <= 0) throw new Error('Malformed HLS attributes');
        const key = part.slice(0, equals).trim();
        let value = part.slice(equals + 1);
        if (value.startsWith('"')) {
            if (!value.endsWith('"') || value.length < 2) throw new Error('Unclosed HLS string');
            value = value.slice(1, -1);
        }
        if (Object.hasOwn(result, key)) throw new Error('Duplicate HLS attribute');
        result[key] = value;
        start = i + 1;
    }
    if (quoted) throw new Error('Unclosed HLS attributes');
    return result;
}
function resolve(base, relative) {
    const url = new URL(relative, base), host = url.hostname.toLowerCase();
    const allowed = ['ttvnw.net', 'jtvnw.net', 'twitch.tv'].some(root => host === root || host.endsWith('.' + root));
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.port && url.port !== '443') || !allowed) throw new Error('Unsupported media host');
    return url.href;
}
function sequence(value) {
    if (!/^\d+$/.test(value)) throw new Error('Invalid broadcast sequence');
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n > MAX_SEQUENCE) throw new Error('Invalid broadcast sequence');
    return n;
}
function adTitle(title, live) {
    const label = title.trim();
    return /^(?:(?:amazon|dcm)(?:$|\|)|ad(?:$|[-_ ]))/i.test(label) ||
        /stitched-ad|\|ad\b/i.test(label) ||
        (live && label !== '' && label.toLowerCase() !== 'live');
}
function isAdRange(range, live) {
    if (AD_RANGE.test(range)) return true;
    // MAF metadata can accompany live video. A creative ID identifies ad media.
    const source = live && /(?:^|,)CLASS="twitch-stream-source"(?:,|$)/i.test(range) &&
        /(?:^|,)X-TV-TWITCH-STREAM-SOURCE="([^"]*)"/i.exec(range);
    return !!source && source[1].toLowerCase() !== 'live';
}
function hasAdTags(text, live) {
    if (/^[\t ]*#EXT-X-CUE-OUT/m.test(text)) return true;
    for (const [, label] of text.matchAll(/^[\t ]*#EXTINF:[^,\r\n]*,([^\r\n]*)/gm)) {
        if (adTitle(label, live)) return true;
    }
    for (const [, range] of text.matchAll(/^[\t ]*#EXT-X-DATERANGE:([^\r\n]*)/gm)) {
        if (isAdRange(range, live)) return true;
    }
    return false;
}
function adResource(uri) {
    const url = new URL(uri);
    return url.hostname === 'edge.ads.twitch.tv' || /\/(?:adsquared|_404|processing)\//i.test(url.pathname);
}
function parse(text, base, knownLive = false) {
    const live = knownLive || /^[\t ]*#EXT-X-TWITCH-LIVE-SEQUENCE:/m.test(text);
    const out = { variants: [], segments: [], hints: [], ads: hasAdTags(text, live), ended: false,
        targetDuration: 2, version: 3, mediaSequence: null, supported: text.startsWith('#EXTM3U') };
    if (text.length > 512 * 1024) { out.supported = false; return out; }
    let seq = null, date = -1, duration = 0, map = null, variant = null, variantTag = null;
    let epoch = 0, elapsed = null;
    let discontinuity = false, cueOut = false, adSegment = false, labeledLive = false, prefetchDiscontinuity = false;
    let stitchedBreak = false, sawBlockedSegment = false;
    const value = line => line.slice(line.indexOf(':') + 1);
    try {
        for (const raw of text.split('\n')) {
            const line = raw.trim();
            if (!line) continue;
            if (line.startsWith('#EXT-X-STREAM-INF:')) {
                variant = attributes(value(line));
                variantTag = line;
            }
            else if (line.startsWith('#EXT-X-VERSION:')) out.version = Number(value(line));
            else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) out.mediaSequence = sequence(value(line));
            else if (line.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:')) seq = sequence(value(line));
            else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) epoch = sequence(value(line));
            else if (line.startsWith('#EXT-X-TWITCH-ELAPSED-SECS:')) {
                const seconds = Number(value(line));
                elapsed = Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
            }
            else if (line === '#EXT-X-DISCONTINUITY') {
                if (sawBlockedSegment) stitchedBreak = false;
                epoch++;
                elapsed = null;
                seq = null; date = -1; discontinuity = true;
            }
            else if (line.startsWith('#EXT-X-CUE-OUT')) { cueOut = true; out.ads = true; }
            else if (line.startsWith('#EXT-X-CUE-IN')) { cueOut = false; stitchedBreak = false; }
            else if (line === '#EXT-X-PREFETCH-DISCONTINUITY') {
                prefetchDiscontinuity = true;
                out.prefetchBoundary = true;
            }
            else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                const uri = resolve(base, value(line));
                const blocked = cueOut || adResource(uri);
                if (blocked) out.ads = true;
                if (!blocked && !prefetchDiscontinuity && !discontinuity) out.hints.push({ liveSequence: seq, uri, map });
                if (seq !== null) seq++;
            } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
                date = Date.parse(value(line));
                if (!Number.isFinite(date)) throw new Error('Invalid program date');
            } else if (line.startsWith('#EXT-X-TARGETDURATION:')) out.targetDuration = Number(value(line));
            else if (line.startsWith('#EXTINF:')) {
                const parts = value(line).split(',');
                const title = parts.slice(1).join(',').trim();
                duration = Number(parts[0]);
                labeledLive = title.toLowerCase() === 'live';
                adSegment = cueOut || adTitle(title, live);
                if (adSegment) out.ads = true;
            } else if (line.startsWith('#EXT-X-MAP:')) {
                const attrs = attributes(value(line));
                if (!attrs.URI || attrs.BYTERANGE) throw new Error('Unsupported initialization map');
                map = resolve(base, attrs.URI);
                if (adResource(map)) out.ads = true;
            } else if (line.startsWith('#EXT-X-KEY:') && attributes(value(line)).METHOD !== 'NONE') out.supported = false;
            else if (/^#EXT-X-(?:BYTERANGE|PART|SKIP|PRELOAD-HINT|SESSION-KEY|DEFINE):/.test(line)) out.supported = false;
            else if (line === '#EXT-X-ENDLIST') out.ended = true;
            else if (line.startsWith('#EXT-X-DATERANGE:')) {
                const range = value(line);
                attributes(range);
                if (isAdRange(range, live)) {
                    stitchedBreak = true;
                    sawBlockedSegment = false;
                }
            } else if (!line.startsWith('#')) {
                const uri = resolve(base, line);
                if (variant) {
                    const [width, height] = (variant.RESOLUTION || '0x0').split('x').map(Number);
                    const fps = Number(variant['FRAME-RATE'] || 0), bandwidth = Number(variant.BANDWIDTH || 0);
                    const codec = (variant.CODECS || '').toLowerCase().split(',').map(c => c.trim())
                        .find(c => /^(?:avc1|hvc1|hev1|av01)/.test(c));
                    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0 ||
                        width > 8192 || height > 8192 || !Number.isFinite(fps) || fps < 0 || fps > 240 ||
                        !Number.isFinite(bandwidth) || bandwidth < 0 || (height > 0 && !codec)) throw new Error('Unsupported rendition');
                    out.variants.push({ uri, width, height, frameRate: fps, bandwidth, codec: codec?.slice(0, 4) || variant.CODECS || '',
                        attributes: variant, tag: variantTag });
                    variant = null;
                } else {
                    if (!(duration > 0 && duration <= 60) || !Number.isFinite(duration)) throw new Error('Invalid segment duration');
                    const blocked = adSegment || adResource(uri) || !!(map && adResource(map));
                    if (blocked) out.ads = true;
                    sawBlockedSegment ||= blocked;
                    // Inside a mixed feed, require independent live labels and a broadcast sequence.
                    const verifiedLive = !blocked && !stitchedBreak && labeledLive && seq !== null;
                    out.segments.push({ liveSequence: blocked ? null : seq, uri, duration, map, date,
                        discontinuity, epoch, elapsed, labeledLive, verifiedLive });
                    if (elapsed !== null) elapsed = blocked ? null : elapsed + duration;
                    if (seq !== null) seq++;
                    // A programme date also anchors following contiguous live segments.
                    date = date >= 0 && !blocked && seq !== null ? date + Math.round(duration * 1000) : -1;
                    duration = 0; discontinuity = false; adSegment = false;
                }
            }
        }
    } catch { out.supported = false; }
    if (!Number.isInteger(out.targetDuration) || out.targetDuration < 1 || out.targetDuration > 60 ||
        !Number.isInteger(out.version) || out.version < 1 || out.version > 20 || out.variants.length > 64 ||
        out.segments.length > 256 || out.hints.length > 8 || variant || duration !== 0) out.supported = false;
    return out;
}
function recoverLiveTail(playlist, text) {
    if (!playlist.ads || !playlist.supported || !playlist.segments.at(-1)?.labeledLive ||
        /^[\t ]*#EXT-X-CUE-OUT/m.test(text)) return playlist;

    let adEnd = -1, lastAdSource = -1, liveSince = -1;
    for (const [, range] of text.matchAll(/^[\t ]*#EXT-X-DATERANGE:([^\r\n]*)/gm)) {
        const attrs = attributes(range.trim());
        if (attrs.CLASS === 'twitch-stitched-ad') {
            const start = Date.parse(attrs['START-DATE']);
            const end = attrs['END-DATE'] ? Date.parse(attrs['END-DATE']) : start + Math.round(Number(attrs.DURATION) * 1000);
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return playlist;
            adEnd = Math.max(adEnd, end);
            const podSeconds = Number(attrs['X-TV-TWITCH-AD-POD-FILLED-DURATION']);
            if (attrs['X-TV-TWITCH-AD-POD-POSITION'] === '0' && Number.isFinite(podSeconds) && podSeconds > 0) {
                adEnd = Math.max(adEnd, start + Math.round(podSeconds * 1000));
            }
        } else if (attrs.CLASS === 'twitch-stream-source') {
            const start = Date.parse(attrs['START-DATE']);
            const source = attrs['X-TV-TWITCH-STREAM-SOURCE'];
            if (!Number.isFinite(start) || !source) return playlist;
            if (source === 'live') liveSince = Math.max(liveSince, start);
            else lastAdSource = Math.max(lastAdSource, start);
        } else if (attrs.CLASS !== 'twitch-ad-quartile' && isAdRange(range, true)) {
            return playlist;
        }
    }
    if (adEnd < 0 || liveSince < adEnd || liveSince <= lastAdSource) return playlist;

    // Twitch keeps the old ad in the rolling playlist after it publishes dated live segments again.
    const lastUnverified = playlist.segments.findLastIndex(segment =>
        !segment.labeledLive || segment.liveSequence === null || segment.date < liveSince ||
        (segment.map && adResource(segment.map)));
    const segments = playlist.segments.slice(lastUnverified + 1);
    return segments.length ? { ...playlist, ads: false, segments, hints: [] } : playlist;
}

function sameResource(first, second) {
    if (first === second) return true;
    if (!first || !second) return false;
    const a = new URL(first), b = new URL(second);
    return a.origin === b.origin && a.pathname === b.pathname;
}

function isOneSegmentTarget(target, duration) {
    return Number.isFinite(target) && target > 0 && target <= duration + SEGMENT_DURATION_MARGIN;
}

class LiveWindow {
    constructor() {
        this.window = [];
        this.hints = [];
        this.emittedHints = new Map();
        this.lastLive = null;
        this.nextDate = -1;
        this.discontinuities = 0;
        this.seconds = 0;
        this.version = 3;
        this.targetDuration = 0;
        this.source = null;
        this.ended = false;
        this.earlySequence = null;
        this.pendingBoundary = false;
    }

    forgetHints(source) {
        if (this.source === source) this.hints = [];
        for (const [number, hint] of this.emittedHints) {
            if (hint.source === source) this.emittedHints.delete(number);
        }
    }

    compatible(playlist) {
        const last = this.window.at(-1);
        return !last || playlist.segments.every(segment => segment.liveSequence <= last.sequence ||
            (!!last.segment.map === !!segment.map && Math.round(segment.duration) <= this.targetDuration));
    }

    async verifyOverlap(playlist) {
        const last = this.window.at(-1)?.segment;
        if (!this.parts || !last?.verifiedLive || last.map || last.date < 0 || playlist.ads) return;
        const overlap = playlist.segments.find(segment => segment.liveSequence === last.liveSequence);
        if (!overlap?.verifiedLive || overlap.discontinuity || overlap.map || overlap.date !== last.date ||
            overlap.duration !== last.duration) return;
        // Separate Twitch sessions can rename identical video. Bind the proof
        // to this exact segment so it can't outlive the overlap it verifies.
        if (!sameResource(overlap.uri, last.uri)) {
            if (!await this.parts.matchesPrefix(last.liveSequence, overlap.uri)) return;
            playlist.verifiedOverlap = last;
        }
        if (playlist.segments.at(-1) !== overlap || playlist.ended || playlist.prefetchBoundary) return;
        const entry = this.parts.entries.get(this.earlySequence);
        const hint = this.inProgress(playlist.hints, false, !!entry);
        if (entry && hint && !sameResource(entry.uri, hint.uri) &&
            await this.parts.matchesPrefix(hint.liveSequence, hint.uri)) playlist.verifiedHint = entry;
    }

    accept(playlist, source) {
        if (!playlist.supported || playlist.ads || !playlist.segments.length ||
            playlist.segments.some(segment => segment.liveSequence === null)) return false;
        const last = this.window.at(-1);
        const edge = playlist.segments.at(-1).liveSequence;
        if (last && (edge < last.sequence || (edge === last.sequence && this.source !== source))) return false;
        const overlap = last && playlist.segments.find(segment => segment.liveSequence === last.sequence);
        // Playback contexts sometimes name the same media with different signatures.
        const sameMedia = overlap && (sameResource(overlap.uri, last.segment.uri) || playlist.verifiedOverlap === last.segment) &&
            sameResource(overlap.map, last.segment.map) && Math.abs(overlap.duration - last.segment.duration) < 0.02;
        this.version = Math.max(this.version, playlist.version);
        for (let segment of playlist.segments) {
            const number = segment.liveSequence;
            if (this.lastLive !== null && number <= this.lastLive) continue;
            const gap = this.lastLive !== null && number !== this.lastLive + 1;
            if (gap) {
                for (const item of this.window) if (item.discontinuity) this.discontinuities++;
                this.window.length = 0;
                this.seconds = 0;
                if (segment.date >= 0) this.nextDate = Math.max(this.nextDate, segment.date);
            }
            if (this.nextDate < 0 && segment.date >= 0) this.nextDate = segment.date;
            const frozen = this.emittedHints.get(number);
            if (frozen && sameResource(frozen.uri, segment.uri) && sameResource(frozen.map, segment.map)) {
                segment = { ...segment, uri: frozen.uri };
            }
            const previous = this.window[this.window.length - 1];
            const segmentSource = segment.source ?? source;
            let boundary = this.pendingBoundary || gap || !!previous && (segment.discontinuity ||
                (previous.source !== segmentSource && (segment.source != null || !sameMedia)) ||
                !sameResource(previous.segment.map, segment.map));
            // hls.js compares discontinuity counters for every overlapping
            // sequence. A switch cannot retroactively split a listed segment.
            this.pendingBoundary = false;
            if (this.earlySequence === number && boundary && !gap) {
                this.pendingBoundary = true;
                boundary = false;
            }
            if (this.earlySequence !== null && this.earlySequence <= number) this.earlySequence = null;
            // A preroll can begin just after playback starts. A clean backup
            // that also confirms the previous live segment has a continuous
            // run even when the two requests used different profile names.
            const matchedOverlap = previous === last && sameMedia && overlap.verifiedLive;
            this.window.push({ sequence: number, segment, source: segmentSource, date: this.nextDate,
                discontinuity: boundary, matchedOverlap });
            if (this.nextDate >= 0) this.nextDate += Math.round(segment.duration * 1000);
            this.seconds += segment.duration;
            while (this.window.length > 1 && (this.window.length > 60 || this.seconds - this.window[0].segment.duration >= 30)) {
                const removed = this.window.shift();
                this.seconds -= removed.segment.duration;
                if (removed.discontinuity) this.discontinuities++;
            }
            this.lastLive = number;
            this.targetDuration = Math.max(1, this.targetDuration, Math.round(segment.duration));
        }
        this.source = source;
        this.ended = playlist.ended;
        this.hints = playlist.hints;
        this.prefetchBoundary = playlist.prefetchBoundary;
        for (const number of this.emittedHints.keys()) {
            if (number <= this.lastLive) this.emittedHints.delete(number);
        }
        return true;
    }

    // Twitch's first hint is being encoded now. The second is in the
    // future. Require an uninterrupted run of regular live video and both
    // consecutive hints before asking a whole-segment player to load early.
    inProgress(hints = this.hints, boundary = this.prefetchBoundary, allowSplit = false) {
        const last = this.window.at(-1);
        const previous = this.window.at(-2);
        const [hint, next] = hints;
        if (!previous || this.ended || boundary || this.pendingBoundary ||
            last.discontinuity || (previous.source !== last.source && !last.matchedOverlap) ||
            !previous.segment.verifiedLive || !last.segment.verifiedLive ||
            hint?.liveSequence !== last.sequence + 1 || next?.liveSequence !== last.sequence + 2 ||
            !sameResource(hint.map, last.segment.map) || !sameResource(next.map, hint.map) ||
            sameResource(hint.uri, last.segment.uri) || sameResource(hint.uri, next.uri) ||
            new URL(hint.uri).origin !== new URL(last.segment.uri).origin) return null;
        const duration = last.segment.duration;
        if (Math.abs(previous.segment.duration - duration) > 0.1) {
            // One irregular segment would otherwise disable early delivery
            // twice, first when it arrives and again when it is the previous
            // segment. The overlap check above also covers a return to the
            // primary when both profiles confirm the preceding video.
            if (!allowSplit || last.segment.map || previous.discontinuity) return null;
            const short = duration < previous.segment.duration ? last : previous;
            const long = short === last ? previous : last;
            const entries = this.parts?.entries;
            // Twitch can extend a segment. A 2.85 s segment
            // on a 2 s feed still has the expected cuts. Only estimate the
            // next split when both the probe and its neighbor agree.
            const longer = entries?.get(long.sequence);
            if (longer && longer.duration <= 2.05 && longer.cuts.length >= longer.count - 1 &&
                Math.abs(short.segment.duration - longer.duration) <= 0.1 &&
                long.segment.duration <= longer.duration + 1 && long.segment.duration > longer.cuts.at(-1)) {
                return { ...hint, duration: longer.duration, splitOnly: true };
            }
            const entry = entries?.get(short.sequence);
            let cadence = entry?.duration;
            if (entry) {
                // The confirmed EXTINF can arrive just before the last
                // bytes. It must cover every boundary already published.
                if (short.segment.duration <= entry.cuts.at(-1)) return null;
            } else {
                // A segment ending before the very first cut has no pieces.
                // Require a successful split immediately before that probe,
                // with the same continuity check even on the next reload.
                // A segment ending exactly at the cut has no packet after it.
                const prior = this.window.at(short === last ? -2 : -3);
                const proof = prior && entries?.get(prior.sequence);
                if (!proof || !entries.has(short.sequence) || prior.discontinuity || short.discontinuity ||
                    (prior.source !== short.source && !short.matchedOverlap) ||
                    !prior.segment.verifiedLive || prior.segment.map || proof.cuts.length !== proof.count - 1 ||
                    Math.abs(prior.segment.duration - proof.duration) > 0.1 ||
                    short.segment.duration > proof.cuts[0]) return null;
                cadence = proof.duration;
            }
            if (Math.abs(long.segment.duration - cadence) > 0.1) return null;
            // This estimate is for the next hint only. The confirmed video
            // retains its actual duration and original playlist numbering.
            return { ...hint, duration: cadence, splitOnly: true };
        }
        if (duration < 0.9 || (duration > 2.1 && !(allowSplit && !last.segment.map &&
            duration >= 3.95 && duration <= 4.2))) return null;
        return { ...hint, duration };
    }

    // An ad may replace the primary in between two segment publications.
    // Keep an already requested piece available only if another clean feed
    // independently lists the same confirmed video and in-flight resource.
    confirmsSplit(playlist) {
        const entry = this.parts?.entries.get(this.earlySequence);
        if (!entry || this.parts.visible !== this.earlySequence || playlist.ads || playlist.ended ||
            playlist.prefetchBoundary) return false;
        const edge = playlist.segments.at(-1);
        const last = this.window.at(-1).segment;
        if (!edge?.verifiedLive || edge.discontinuity || edge.liveSequence !== this.lastLive ||
            (!sameResource(edge.uri, last.uri) && playlist.verifiedOverlap !== last) || !sameResource(edge.map, last.map) ||
            Math.abs(edge.duration - last.duration) > 0.02) return false;
        const hint = this.inProgress(playlist.hints, false, true);
        return !!hint && (sameResource(entry.uri, hint.uri) || playlist.verifiedHint === entry);
    }

    // A standby may still list the early URLs when the host temporarily
    // omits them. Borrow only the hint, never the standby's timeline.
    standbyHint(playlist) {
        const edge = playlist.segments.at(-1);
        const last = this.window.at(-1)?.segment;
        if (!last || this.hints.length || this.prefetchBoundary || playlist.ads || playlist.ended ||
            playlist.prefetchBoundary || !edge?.verifiedLive || edge.discontinuity || edge.map || last.map ||
            edge.liveSequence !== last.liveSequence || edge.date < 0 || edge.date !== last.date ||
            edge.duration !== last.duration || !sameResource(edge.uri, last.uri)) return null;
        const hint = this.inProgress(playlist.hints, false, true);
        if (!hint) return null;
        const pending = this.parts?.entries.get(hint.liveSequence);
        if (pending && !sameResource(pending.uri, hint.uri)) return null;
        return { ...hint, splitOnly: true };
    }

    render(withHints, targetLatency, early = null) {
        const first = this.window[0];
        if (!first) return null;
        const last = this.window.at(-1);
        if (early) this.earlySequence = early.liveSequence;
        if (this.parts) this.parts.visible = early?.liveSequence ?? last.sequence;
        const version = this.window.some(item => item.segment.map) ? Math.max(6, this.version) : this.version;
        const lines = ['#EXTM3U', '#EXT-X-VERSION:' + version, '#EXT-X-TARGETDURATION:' + this.targetDuration,
            '#EXT-X-MEDIA-SEQUENCE:' + (first.sequence + (this.parts?.extra ?? 0)), '#EXT-X-DISCONTINUITY-SEQUENCE:' + this.discontinuities];
        if (withHints && !this.ended && Number.isFinite(targetLatency) && targetLatency > 0 &&
            targetLatency < STARTUP_BUFFER) {
            // Include the in-progress segment in the start offset. The host
            // waits for three downloaded seconds before playing. Starting a
            // segment farther back would open that gate on stale video.
            let depth = early?.duration ?? 0;
            for (let i = this.window.length - 1; i >= 0; i--) {
                const item = this.window[i];
                depth += item.segment.duration;
                if (depth >= STARTUP_BUFFER || item.discontinuity) break;
            }
            if (depth >= STARTUP_BUFFER) {
                const start = early?.duration > 3 && this.parts ?
                    Math.min(STARTUP_BUFFER, this.parts.startDepth(early) - 0.1) : STARTUP_BUFFER;
                lines.push('#EXT-X-START:TIME-OFFSET=-' + start + ',PRECISE=NO');
            }
        }
        let lastMap = null;
        for (const item of this.window) {
            if (item.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
            if (item === first || item.discontinuity) lines.push('#EXT-X-TWITCH-LIVE-SEQUENCE:' + item.sequence);
            if (item.segment.map && (item.segment.map !== lastMap || item.discontinuity)) {
                lines.push('#EXT-X-MAP:URI="' + (this.parts?.mapUrl(item.segment.map) ?? item.segment.map) + '"');
            }
            lastMap = item.segment.map;
            if (item.date >= 0) lines.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(item.date).toISOString());
            if (!this.parts?.append(lines, item.sequence, item.segment)) {
                lines.push('#EXTINF:' + item.segment.duration + ',live', item.segment.uri);
            }
        }
        if (early) {
            // Keep the confirmed sequence separate for freshness, clock checks
            // and ad recovery. Do not advertise the second hint to another relay.
            if (this.nextDate >= 0) lines.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(this.nextDate).toISOString());
            if (!this.parts?.append(lines, early.liveSequence, early, true)) {
                lines.push('#EXTINF:' + early.duration + ',live', early.uri);
            }
        } else if (withHints && !this.ended) {
            for (let number = last.sequence + 1; number <= last.sequence + 2; number++) {
                const hint = this.hints.find(hint => hint.liveSequence === number);
                if (!hint || !sameResource(hint.map, last.segment.map)) break;
                const emitted = this.emittedHints.get(number);
                // Keep the URL that the host may already have opened for this sequence.
                const advertised = emitted?.source === this.source && sameResource(emitted.uri, hint.uri) ? emitted :
                    { ...hint, source: this.source };
                this.emittedHints.set(number, advertised);
                lines.push('#EXT-X-TWITCH-PREFETCH:' + advertised.uri);
            }
        }
        if (this.ended) lines.push('#EXT-X-ENDLIST');
        return lines.join('\n') + '\n';
    }
}

export { parse, recoverLiveTail, attributes, resolve, isOneSegmentTarget, LiveWindow };
