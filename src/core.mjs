// SPDX-License-Identifier: GPL-3.0-only
// Backup profile waterfall, rendition probing and segment recovery adapt GiginoTV/Twitch-Adblock v1.4.0.
import { LiveWindow, isOneSegmentTarget, parse, recoverLiveTail } from './hls.mjs';
import { BACKUP_PROFILES, getPublicProfile } from './twitch-master.mjs';
import { Timeline } from './timeline.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.());
const STANDBYS = ['embed', 'popout', 'site'];
const BACKUPS = [...new Set([...STANDBYS, ...BACKUP_PROFILES])];
const SAMPLE_MAX_AGE = 2000;
const HANDOFF_BUDGET = 250;
const STARTUP_BACKUP_BUDGET = 1300;
const STARTUP_SAMPLE_MAX_AGE = 400;
const EDGE_RECHECK_DELAY = 180;
const EDGE_RECHECK_TIMEOUT = 250;
const SPLIT_PLAYLIST_TIMEOUT = 500;
const SPLIT_PUBLICATION_BUDGET = 650;
const MISSING_HINT_RECHECK = 1000;
const PROFILE_GRACE = 30;
const SAME_EDGE_MS = 250;
const SITE_CHECK_INTERVAL = 2000;
const SPARE_REFRESH_MS = 30000;
const MIDROLL_RENEW_MS = 15000;
const AD_EVIDENCE_MAX_AGE = 6000;
const QUALITY_RECHECK_MS = 5000;

function chooseVariants(master, target) {
    const audio = variant => variant.attributes.CODECS?.split(',').find(codec => codec.trim().startsWith('mp4a'))?.trim();
    const targetAudio = audio(target);
    const compatible = master.variants.filter(variant =>
        variant.codec === target.codec && audio(variant) === targetAudio &&
        (variant.height === 0) === (target.height === 0) &&
        (variant.width >= variant.height) === (target.width >= target.height) &&
        variant.width <= target.width && variant.height <= target.height);
    compatible.sort((a, b) => b.width * b.height - a.width * a.height ||
        Math.abs(a.frameRate - target.frameRate) - Math.abs(b.frameRate - target.frameRate) || b.bandwidth - a.bandwidth);
    if (compatible.length < 2) return compatible;
    const alternate = compatible.find(variant => variant.uri !== compatible[0].uri);
    return alternate ? [compatible[0], alternate] : [compatible[0]];
}

function fullQuality(variant, target) {
    return variant.width === target.width && variant.height === target.height &&
        (!target.frameRate || variant.frameRate >= target.frameRate - 0.1);
}

function edgeTimeDifference(a, b) {
    return (a.date - b.date) + (a.duration - b.duration) * 1000;
}

function compareEdge(a, b) {
    if (a.edge.date >= 0 && b.edge.date >= 0) {
        const difference = edgeTimeDifference(a.edge, b.edge);
        if (Math.abs(difference) > 50) return difference;
    }
    return a.edge.liveSequence - b.edge.liveSequence;
}

class MediaLane {
    constructor(session, target, readText, reportAds, { keepBackupsWarm = false, getTargetLatency, readPrefix, loadEarly = false } = {}) {
        this.target = target;
        this.session = session;
        this.readText = readText;
        this.reportAds = reportAds;
        this.keepBackupsWarm = keepBackupsWarm;
        this.getTargetLatency = getTargetLatency;
        this.loadEarly = loadEarly;
        this.earlyDuration = 0;
        this.window = new LiveWindow();
        this.timeline = new Timeline(readPrefix, session.signal);
        this.handoff = 0;
        this.feeds = new Map(['main', ...BACKUPS.filter(context => context !== session.primaryContext)]
            .map(context => [context, { context, attemptAt: -Infinity, adSeenAt: -Infinity, sample: null, pending: null }]));
        const standbys = loadEarly ? [...STANDBYS, 'site-ps4'] : STANDBYS;
        this.standbys = standbys.map(context => this.feeds.get(context)).filter(Boolean);
        this.preferred = null;
        this.nextQualityCheck = 0;
        this.lastAdvanceAt = -Infinity;
    }

    hasRecentAds(now = performance.now()) {
        return [...this.feeds.values()].some(feed => now - feed.adSeenAt < AD_EVIDENCE_MAX_AGE);
    }

    refresh(feed, interval = 200) {
        if (this.session.signal.aborted || performance.now() < feed.retryAt) return Promise.resolve(null);
        if (feed.pending) return feed.pending;
        if (performance.now() - feed.attemptAt < interval) return Promise.resolve(feed.sample);
        feed.attemptAt = performance.now();
        feed.pending = this.read(feed).then(sample => {
            feed.sample = sample;
            return sample;
        }).finally(() => { feed.pending = null; });
        return feed.pending;
    }

    async read(feed) {
        const main = feed.context === 'main';
        const context = main ? this.session.primaryContext : feed.context;
        const master = context === 'host' ? this.session.master : await this.session.getPublicMaster(context);
        if (!master || this.session.signal.aborted) return null;
        const variants = master === this.session.master ? [this.target] : chooseVariants(master, this.target);
        let sample = null, partial = null;
        for (const variant of variants) {
            const candidate = await this.readVariant(feed, context, master, variant);
            if (this.session.signal.aborted) return null;
            if (main || this.advances(candidate) || this.confirmsSplit(candidate) ||
                (this.window.parts && candidate && fullQuality(variant, this.target) && this.window.standbyHint(candidate.playlist)) ||
                (this.window.parts && variant.uri === this.lastVariant && this.usable(candidate, performance.now()))) {
                sample = candidate;
                break;
            }
            if (!candidate) continue;
            if (this.usable(candidate, performance.now())) sample ??= candidate;
            else if (!partial || (candidate.edge?.liveSequence ?? -1) > (partial.edge?.liveSequence ?? -1)) partial = candidate;
        }
        sample ??= partial;
        const inUse = main || context === 'site' || this.window.source === feed.context;
        if (inUse && sample) {
            const now = performance.now();
            feed.adSeenAt = sample.playlist.ads ? now : -Infinity;
            this.reportAds?.(this.hasRecentAds(now));
        }
        return sample;
    }

    async readVariant(feed, context, master, variant) {
        try {
            const { text, url } = await this.readText(variant.uri, this.session.signal);
            if (this.session.signal.aborted) return null;
            const parsed = parse(text, url, true);
            if (parsed.ads) this.window.forgetHints(feed.context);
            const playlist = recoverLiveTail(parsed, text);
            const main = feed.context === 'main';
            if (!main && playlist.ended) {
                this.session.invalidateMaster(context, master);
                return null;
            }
            if (!playlist.supported || playlist.variants.length || !playlist.segments.length) return null;
            if (playlist.ads) {
                const segments = playlist.segments.filter(segment => segment.verifiedLive);
                return { context: feed.context, playlist, variant, segments, edge: segments.at(-1), at: performance.now() };
            }
            if (playlist.segments.some(segment => segment.liveSequence === null)) return null;
            if (this.window.parts && feed.context !== this.window.source && fullQuality(variant, this.target) &&
                (main || this.hasRecentAds())) await this.window.verifyOverlap(playlist);
            return { context: feed.context, playlist, variant, edge: playlist.segments.at(-1), at: performance.now() };
        } catch (error) {
            if (context !== 'host' && [401, 403, 404].includes(error.status)) this.session.invalidateMaster(context, master);
            return null;
        }
    }

    usable(sample, now) {
        if (!sample?.edge || sample.playlist.ads || now - sample.at > SAMPLE_MAX_AGE) return false;
        if (now < this.feeds.get(sample.context)?.retryAt) return false;
        const last = this.window.window.at(-1)?.segment;
        if (!last) return true;
        const sequence = sample.edge.liveSequence;
        if (sequence === last.liveSequence) {
            // The current playlist may repeat between segment publications.
            return sample.context === this.window.source &&
                (sample.playlist.ended || now - this.lastAdvanceAt <= this.window.targetDuration * 2000);
        }
        return sequence > last.liveSequence && compareEdge(sample, { edge: last }) > 0 &&
            (sample.context === this.window.source || this.window.compatible(sample.playlist));
    }

    advances(sample) {
        return this.usable(sample, performance.now()) &&
            (this.window.lastLive === null || sample.edge.liveSequence > this.window.lastLive);
    }

    confirmsSplit(sample) {
        const now = performance.now();
        // The backup evidence must be fresh, but a four-second segment
        // can still be in flight well after the two-second sample limit.
        const duration = this.earlyDuration || this.window.window.at(-1)?.segment.duration || 0;
        return sample?.edge && sample.context !== this.window.source &&
            now - sample.at <= STARTUP_SAMPLE_MAX_AGE && now - this.lastAdvanceAt < Math.max(SAMPLE_MAX_AGE, duration * 1000) &&
            !(now < this.feeds.get(sample.context)?.retryAt) && this.window.confirmsSplit(sample.playlist);
    }

    coolDown(context) {
        const feed = this.feeds.get(context);
        feed.retryAt = performance.now() + 15000;
        feed.sample = null;
        if (this.preferred === context) this.preferred = null;
        this.window.forgetHints(context);
        this.timeline.verified.clear();
    }

    async checkSwitches(sample) {
        let previous = this.window.window.at(-1)?.segment;
        let source = this.window.source;
        let variant = this.lastVariant;
        let checks = 0;
        for (const segment of sample.playlist.segments) {
            if (previous && segment.liveSequence <= previous.liveSequence) continue;
            const context = segment.source ?? sample.context;
            const uri = segment.variant ?? sample.variant.uri;
            if (previous && (source !== context || variant !== uri)) {
                if (++checks > 4 || !await this.timeline.compatible(previous, segment, [source, variant], [context, uri])) {
                    return context;
                }
            }
            previous = segment;
            source = context;
            variant = uri;
        }
        return null;
    }

    async standbyHint() {
        const feed = this.feeds.get('embed') ?? this.feeds.get('popout');
        // A recheck can put the primary one sequence ahead of the last
        // standby read. A player already consuming parts needs that *new*
        // edge before its next refill. Keep the shorter cold-start budget.
        const edge = this.window.lastLive;
        const playing = this.window.parts.entries.get(edge)?.headServed;
        const behind = feed.sample?.edge?.liveSequence < edge;
        const sample = await Promise.race([this.refresh(feed, playing && behind ? 0 : 200),
            wait(playing ? STARTUP_SAMPLE_MAX_AGE : 120)]);
        if (!sample || performance.now() - sample.at > STARTUP_SAMPLE_MAX_AGE ||
            !fullQuality(sample.variant, this.target)) return null;
        return this.window.standbyHint(sample.playlist);
    }

    // A repeated playlist costs another half target duration in hls.js.
    // Use the in-flight piece as the publication clock, including when
    // a clean standby has just confirmed it during a midroll.
    async recheckSplit(sample) {
        const parts = this.window.parts;
        const sn = this.window.earlySequence;
        const entry = parts.entries.get(sn);
        const budget = entry?.opening && entry.listed === 2 ? 2250 : 1350;
        const piece = await Promise.race([parts.waitForPiece(sn), wait(budget)]);
        if (!piece) return;
        if (piece === 'advanced' && (this.usable(sample, performance.now()) || this.confirmsSplit(sample))) return sample;
        const feed = this.feeds.get(sample.context);
        // The last bytes can arrive several hundred ms before the playlist
        // advances. A duplicate response makes hls.js sleep for half a target
        // duration (1-2 s). Poll only while the same clean tail is confirmed.
        const deadline = performance.now() + SPLIT_PUBLICATION_BUDGET;
        for (let i = 0; i < 6 && !this.session.signal.aborted; i++) {
            if (i >= 3 && (sample.context !== this.window.source || !this.window.confirmsSplit(sample.playlist))) break;
            if (i) {
                if (performance.now() + 100 >= deadline) break;
                await wait(100);
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0 || this.session.signal.aborted) break;
            const fresh = await Promise.race([this.refresh(feed, 0), wait(Math.min(remaining, SPLIT_PLAYLIST_TIMEOUT))]);
            if (piece === 'advanced' || !fresh || fresh.playlist.ads || fresh.playlist.ended || this.advances(fresh)) return fresh;
            sample = fresh;
        }
        return sample;
    }

    async publish(sample) {
        if (this.session.signal.aborted) return null;
        if (this.split && this.confirmsSplit(sample)) {
            const next = await this.recheckSplit(sample);
            // A URL match before the wait cannot vouch for a stale or
            // newly ad-filled playlist. Revalidate before switching clocks.
            if (next !== undefined || !this.confirmsSplit(sample)) {
                sample = this.advances(next) || this.confirmsSplit(next) ? next : await this.findBackup();
            }
        }
        // Try a different clean profile in this same reload on a clock mismatch.
        for (let attempt = 0; sample && attempt < 2; attempt++) {
            const rejected = await this.checkSwitches(sample);
            if (this.session.signal.aborted) return null;
            if (!rejected) break;
            this.coolDown(rejected);
            sample = attempt === 0 ? await this.findBackup() : null;
        }
        // A repeat can vouch for an outstanding split. Switch clocks and
        // ownership only when the backup actually supplies a new segment.
        const repeat = this.confirmsSplit(sample);
        this.earlyDuration = 0;
        this.split = false;
        if (!sample) return this.window.render(false);
        const before = this.window.lastLive;
        const source = this.window.source;
        if (!this.window.accept(sample.playlist, repeat ? source : sample.context)) return this.window.render(false);
        if (this.window.lastLive !== before) {
            const variant = sample.playlist.segments.at(-1).variant ?? sample.variant.uri;
            if (source !== sample.context || this.lastVariant !== variant) this.handoff++;
            this.lastVariant = variant;
            this.lastAdvanceAt = performance.now();
            if (sample.context !== 'main' && !sample.stitched) {
                this.preferred = sample.context;
                if (fullQuality(sample.variant, this.target)) this.nextQualityCheck = 0;
                else if (!this.nextQualityCheck) this.nextQualityCheck = this.lastAdvanceAt + QUALITY_RECHECK_MS;
            } else this.nextQualityCheck = 0;
        }
        const target = this.getTargetLatency?.();
        const tight = Number.isFinite(target) && target > 0 && target <= 2;
        const fresh = this.loadEarly && !sample.stitched && performance.now() - sample.at < SAMPLE_MAX_AGE;
        let early = fresh ? this.window.inProgress(undefined, undefined, tight && !!this.window.parts) : null;
        if (this.window.parts) {
            if (fresh && tight && sample.context === 'main' && !this.window.hints.length &&
                !this.window.prefetchBoundary && !this.window.ended && !this.window.pendingBoundary) {
                early = await this.standbyHint();
            }
            if (tight && early && await this.window.parts.splitConfirmed(this.window.window.at(-1))) {
                early = null;
            }
            this.split = await this.window.parts.prepare(this.window, early, tight);
            if (this.session.signal.aborted) return null;
            if (!this.split && (early?.splitOnly || early?.duration > 2.1)) early = null;
        }
        this.earlyDuration = early?.duration ?? 0;
        return this.window.render(true, target, early);
    }

    preferredBackup(candidates) {
        candidates.sort((a, b) => compareEdge(b, a));
        const freshest = candidates[0];
        if (!freshest) return null;
        // Prefer matching quality at the same edge, without trading a whole segment for it.
        return candidates.find(sample => fullQuality(sample.variant, this.target) &&
            (freshest.edge.date >= 0 && sample.edge.date >= 0
                ? edgeTimeDifference(freshest.edge, sample.edge) <= SAME_EDGE_MS
                : freshest.edge.liveSequence === sample.edge.liveSequence)) ?? freshest;
    }

    qualityBackups() {
        if (!this.nextQualityCheck) return [];
        const profiles = [...this.feeds.values()].filter(feed => feed.context !== 'main' &&
            feed.context !== this.preferred && getPublicProfile(feed.context)?.allowSource);
        if (performance.now() >= this.nextQualityCheck) {
            // Retry source renditions in the background, never hold a playable
            // lower-resolution backup waiting for a quality upgrade.
            this.nextQualityCheck = performance.now() + QUALITY_RECHECK_MS;
            for (const feed of profiles) this.refresh(feed, 1000);
        }
        return profiles.map(feed => feed.sample).filter(sample => this.advances(sample) && fullQuality(sample.variant, this.target));
    }

    async requestBackup(feed) {
        const sample = await this.refresh(feed, this.standbys.includes(feed) ? 200 : 1400);
        // Warmed public sessions can enter the same midroll together. Twitch
        // keeps returning HTTP 200 with ad media, so URL expiry alone won't
        // rotate them. Reopen only blocked standbys, within the existing race.
        if (!this.loadEarly || this.window.lastLive === null || !sample?.playlist.ads ||
            !this.hasRecentAds() || !['embed', 'site-ps4'].includes(feed.context) ||
            !this.session.renewBlocked(feed.context, sample.variant.uri)) return sample;
        const replacement = await this.refresh(feed, 0);
        // Keep independently verified live segments for stitching if both
        // playback sessions carry ads or the new lookup fails.
        if (sample.segments.length && (!replacement || (replacement.playlist.ads &&
            (replacement.edge?.liveSequence ?? -1) < sample.edge.liveSequence))) {
            if (feed.sample === replacement) feed.sample = sample;
            return sample;
        }
        return replacement;
    }

    async raceProfiles(feeds, budget) {
        if (!feeds.length || this.session.signal.aborted) return null;
        const playable = sample => this.advances(sample) || this.confirmsSplit(sample);
        const ready = () => this.preferredBackup(feeds.map(feed => feed.sample).filter(playable));
        const requests = feeds.map(feed => this.requestBackup(feed));
        const all = Promise.all(requests);
        const settle = () => Promise.race([all, wait(Math.min(PROFILE_GRACE, budget))]);
        if (ready()) {
            if (feeds.length > 1) await settle();
            return ready();
        }
        const first = Promise.any(requests.map(async pending => {
            const sample = await pending;
            if (!playable(sample)) throw new Error('No usable live segments');
        })).then(() => true, () => false);
        // Give similarly fast profiles a brief chance at matching quality or a fresher edge.
        await Promise.race([wait(budget), first.then(hit => hit ? settle() : null)]);
        return ready();
    }

    async findBackup() {
        const preferred = this.feeds.get(this.preferred);
        const startup = this.window.lastLive === null;
        if (preferred) {
            // An open backup can lag through another ad transition. Give the warm
            // standbys the same recovery window instead of waiting on it alone.
            const warm = await this.raceProfiles([...new Set([preferred, ...this.standbys])], HANDOFF_BUDGET);
            if (warm) return this.preferredBackup([warm, ...this.qualityBackups()]);
        }
        const candidates = [...this.feeds.values()].filter(feed => feed.context !== 'main');
        const source = candidates.filter(feed => getPublicProfile(feed.context)?.allowSource);
        if (/^(?:hvc1|hev1|av01)$/.test(this.target.codec)) {
            const web = source.filter(feed => getPublicProfile(feed.context).platform === 'web');
            const matching = await this.raceProfiles(web, HANDOFF_BUDGET);
            if (matching) return matching;
        }
        const primary = await this.raceProfiles(source, startup ? STARTUP_BACKUP_BUDGET : 650);
        if (primary) return primary;
        const limited = candidates.filter(feed => getPublicProfile(feed.context)?.allowSource === false);
        return await this.raceProfiles(limited, startup ? 800 : 350) ?? this.stitchSegments();
    }

    stitchSegments() {
        const now = performance.now();
        const last = this.window.window.at(-1);
        const segments = new Map();
        let template;
        // Retain verified live segments from mixed manifests and fill gaps by broadcast sequence.
        // The primary is visited first so its existing segments win when a backup overlaps.
        for (const { sample, retryAt } of this.feeds.values()) {
            if (now < retryAt) continue;
            if (!sample?.segments?.length || sample.playlist.ended || now - sample.at > SAMPLE_MAX_AGE ||
                !fullQuality(sample.variant, this.target)) continue;
            for (const segment of sample.segments) {
                if (segments.has(segment.liveSequence) || (last && (segment.liveSequence <= last.sequence ||
                    !!segment.map !== !!last.segment.map || Math.round(segment.duration) > this.window.targetDuration))) continue;
                template ??= sample;
                segments.set(segment.liveSequence, { ...segment, source: sample.context, variant: sample.variant.uri });
            }
        }
        if (!segments.size) return null;
        const numbers = [...segments.keys()].sort((a, b) => a - b);
        let start = last ? last.sequence + 1 : numbers.at(-1);
        if (!last) while (segments.has(start - 1)) start--;
        const live = [];
        for (let number = start; segments.has(number); number++) {
            const segment = segments.get(number);
            const previous = live.at(-1) ?? last?.segment;
            if (previous && (!!segment.map !== !!previous.map || (previous.date >= 0 && segment.date >= 0 &&
                Math.abs(segment.date - previous.date - previous.duration * 1000) > 500))) break;
            live.push(segment);
        }
        if (!live.length) return null;
        return { context: live.at(-1).source, stitched: true, playlist: {
            ...template.playlist, ads: false, ended: false, segments: live, hints: [],
        } };
    }

    async updateMobile() {
        const main = this.feeds.get('main');
        const active = this.feeds.get(this.preferred);
        const backups = active && !this.standbys.includes(active) ? [...this.standbys, active] : this.standbys;
        const reads = [this.refresh(main), ...backups.map(feed => this.refresh(feed,
            feed.context === 'site' ? SITE_CHECK_INTERVAL : 1100))];
        const edge = this.window.lastLive;
        const advances = sample => this.usable(sample, performance.now()) &&
            (edge === null || sample.edge.liveSequence > edge);
        const primary = await Promise.race([reads[0], wait(HANDOFF_BUDGET)]);
        if (advances(primary)) return this.publish(primary);

        const tail = this.window.window.at(-1)?.segment;
        // A repeat is normal between segment publications. After one segment's
        // duration or a confirmed ad, an advancing backup is more useful.
        if (this.usable(primary, performance.now()) && !this.hasRecentAds() && tail &&
            performance.now() - this.lastAdvanceAt < tail.duration * 1000) return this.publish(primary);

        const next = () => advances(main.sample) ? main.sample :
            this.preferredBackup([...backups.map(feed => feed.sample).filter(advances), ...this.qualityBackups()]);
        const ready = next();
        if (ready) return this.publish(ready);

        // One clean feed is enough. A slow or ad-filled standby should not
        // delay delivery of segments the active player can already use.
        const advancing = Promise.any(reads.map(async read => {
            const sample = await read;
            if (!advances(sample)) throw new Error('No advance from playback feed');
            return sample;
        })).catch(() => null);
        await Promise.race([advancing, wait(edge === null ? STARTUP_BACKUP_BUDGET : HANDOFF_BUDGET)]);
        return this.publish(next() ?? await this.findBackup());
    }

    async update(checkSite) {
        if (this.keepBackupsWarm) return this.updateMobile();
        if (checkSite) this.warmSpare();
        const mainFeed = this.feeds.get('main');
        const prepared = mainFeed.sample;
        const main = this.refresh(mainFeed);
        const activeBackup = this.window.source === 'main' ? null : this.feeds.get(this.window.source);
        const warm = activeBackup ?? this.feeds.get('embed') ?? this.feeds.get('popout');
        const warming = this.refresh(warm, this.split || activeBackup ? 200 : 1100);
        const site = this.feeds.get('site');
        // The host often uses an embed feed even when the normal Twitch site has a preroll.
        if (checkSite && site) this.refresh(site, SITE_CHECK_INTERVAL);
        if (this.window.lastLive === null && this.advances(prepared) &&
            performance.now() - prepared.at <= STARTUP_SAMPLE_MAX_AGE) return this.publish(prepared);
        const canHandoff = sample => this.advances(sample) &&
            (sample.context === this.window.source || fullQuality(sample.variant, this.target));
        const recheck = async sample => {
            if (!checkSite || !this.split || sample?.context !== this.window.source ||
                sample.playlist.ended || sample.playlist.ads || sample.edge?.liveSequence !== this.window.lastLive ||
                !isOneSegmentTarget(this.getTargetLatency?.(), this.earlyDuration || sample.edge.duration)) return;
            return this.recheckSplit(sample);
        };
        // If both the primary and standby hang, don't wait for their network
        // timeouts before trying the other profiles. A late primary can still win.
        let primary = await Promise.race([main, wait(HANDOFF_BUDGET)]);
        if (primary === undefined) {
            if (canHandoff(warm.sample)) return this.publish(warm.sample);
            const backup = this.findBackup();
            primary = await Promise.race([main, backup]);
            // An empty backup search can finish before a healthy but slow
            // playlist. Retracting its in-flight pieces gives pending reads
            // a 404 and moves the player backwards. Keep racing the primary
            // briefly, without delaying any usable backup or reusing hints.
            if (!primary && this.split && mainFeed.pending) {
                primary = await Promise.race([main, wait(SPLIT_PLAYLIST_TIMEOUT - HANDOFF_BUDGET)]);
            }
            if (!this.usable(primary, performance.now())) {
                const candidate = await backup;
                return this.publish(this.advances(mainFeed.sample) ? mainFeed.sample : candidate);
            }
        }
        const now = performance.now();
        if (this.usable(primary, now)) {
            const tail = this.window.window.at(-1)?.segment;
            // After an ad, the primary may confirm the same broadcast sequence
            // a little earlier, but have no safe hints for another 30s. Its
            // program dates can also shift across the ad discontinuity. Keep
            // the full-quality split feed while it covers that same video.
            if (activeBackup && this.split && primary.context === 'main' && !primary.playlist.ended &&
                (primary.playlist.hints.length < 2 || primary.playlist.prefetchBoundary)) {
                let current = await Promise.race([warming, wait(HANDOFF_BUDGET)]);
                const continuous = sample => this.usable(sample, performance.now()) &&
                    sample.variant.uri === this.lastVariant && fullQuality(sample.variant, this.target) &&
                    !sample.playlist.ended && !sample.playlist.prefetchBoundary && sample.playlist.hints.length >= 2;
                const inFlight = sample => sample.edge.liveSequence === this.window.lastLive &&
                    this.window.earlySequence === primary.edge.liveSequence;
                if (continuous(current) && inFlight(current)) {
                    current = await recheck(current) ?? current;
                }
                if (continuous(current)) {
                    const due = this.lastAdvanceAt + (this.earlyDuration || tail.duration) * 1000 + EDGE_RECHECK_TIMEOUT;
                    if (current.edge.liveSequence >= primary.edge.liveSequence ||
                        (inFlight(current) && performance.now() < due)) return this.publish(current);
                }
            }
            if (!tail || primary.edge.liveSequence !== tail.liveSequence || primary.playlist.ended) return this.publish(primary);

            const age = now - this.lastAdvanceAt;
            const segmentTime = (this.earlyDuration || tail.duration) * 1000;
            if (age >= segmentTime && canHandoff(warm.sample)) return this.publish(warm.sample);
            const next = await recheck(primary);
            if (next?.playlist.ads) return this.publish(await this.findBackup());
            if (this.usable(next, performance.now())) return this.publish(next);
            const target = this.getTargetLatency?.();
            // After the player consumes a split segment, a missing hint
            // leaves no new video until the next full publication. Avoid
            // an extra one- or two-second reload on top of that outage.
            const missing = !this.split && !primary.playlist.hints.length && !primary.playlist.prefetchBoundary &&
                this.window.parts?.entries.get(tail.liveSequence)?.headServed;
            const recheckWindow = missing ? MISSING_HINT_RECHECK : EDGE_RECHECK_TIMEOUT;
            if (checkSite && isOneSegmentTarget(target, this.earlyDuration || tail.duration) &&
                age >= segmentTime - recheckWindow) {
                // A normal reload that lands just before publication can cost
                // the rest of a one-segment buffer. Check once before sending
                // the same edge back and making the player wait another cycle.
                if (missing && canHandoff(warm.sample)) return this.publish(warm.sample);
                const delay = Math.min(missing ? recheckWindow : EDGE_RECHECK_DELAY, Math.max(0, segmentTime - age));
                if (delay) await wait(delay);
                if (canHandoff(warm.sample)) return this.publish(warm.sample);
                const feed = this.feeds.get(primary.context);
                const fresh = await Promise.race([this.refresh(feed, 0),
                    wait(this.split ? SPLIT_PLAYLIST_TIMEOUT : EDGE_RECHECK_TIMEOUT)]);
                if (fresh?.playlist.ads) return this.publish(await this.findBackup());
                if (this.usable(fresh, performance.now())) return this.publish(fresh);
                return this.publish(null);
            }
            if (age >= segmentTime) {
                const fresh = await Promise.race([warming, wait(HANDOFF_BUDGET)]);
                if (canHandoff(fresh)) return this.publish(fresh);
            }
            return this.publish(primary);
        }

        // During an ad break the clean feed may repeat between publications.
        // Keep its split stream on the same clock instead of racing every
        // profile (and every lower rendition) on each sub-second reload.
        if ((this.split || (activeBackup && this.window.parts)) && !this.nextQualityCheck) {
            const current = await Promise.race([warming, wait(HANDOFF_BUDGET)]);
            if (this.confirmsSplit(current) || canHandoff(current)) return this.publish(current);
            if (activeBackup && this.usable(current, performance.now()) && current.variant.uri === this.lastVariant &&
                performance.now() - this.lastAdvanceAt < (this.earlyDuration || current.edge.duration) * 1000) {
                const next = await recheck(current);
                if (this.usable(next, performance.now())) return this.publish(next);
                if (!next?.playlist.ads) return this.publish(current);
            }
        }
        const backup = await this.findBackup();
        const active = activeBackup?.sample;
        return this.publish(backup ?? (this.usable(active, performance.now()) ? active : null));
    }

    // As in AdParry, read the spare media playlist before an ad starts.
    // A master lookup alone does not open the playback session. Never hold
    // up the primary or schedule background work after the player stops.
    warmSpare() {
        const spare = this.feeds.get('site-ps4');
        if (this.loadEarly && spare && this.window.source !== spare.context) {
            void this.refresh(spare, SPARE_REFRESH_MS).catch(() => {});
        }
    }

    prime() {
        this.warmSpare();
        return this.refresh(this.feeds.get('main'));
    }

    playlist(checkSite) {
        if (!this.pending) this.pending = this.update(checkSite).finally(() => { this.pending = null; });
        return this.pending;
    }
}

class PlaybackSession {
    constructor(master, primaryContext, lookup, controller) {
        this.master = master;
        this.primaryContext = primaryContext;
        this.lookup = lookup;
        const codecs = { avc1: 'h264', hvc1: 'h265', hev1: 'h265', av01: 'av1' };
        this.supportedCodecs = [...new Set(master.variants.map(variant => codecs[variant.codec]).filter(Boolean))].join(',');
        this.controller = controller;
        this.signal = controller.signal;
        this.lanes = new Map();
        this.masters = new Map([[primaryContext, { master }]]);
        this.touched = performance.now();
    }

    getPublicMaster(context) {
        if (this.signal.aborted) return Promise.resolve(null);
        const entry = this.masters.get(context) ?? {};
        this.masters.set(context, entry);
        if (entry.master) return Promise.resolve(entry.master);
        if (entry.pending) return entry.pending;
        if (performance.now() < (entry.retryAfter ?? 0)) return Promise.resolve(null);
        entry.pending = this.lookup(context, this.supportedCodecs).catch(() => null).then(master => {
            entry.master = master;
            entry.failures = master ? 0 : (entry.failures ?? 0) + 1;
            if (!master) entry.retryAfter = performance.now() + (entry.failures > 1 ? 90000 : 3000);
            return master;
        }).finally(() => { entry.pending = null; });
        return entry.pending;
    }

    invalidateMaster(context, master) {
        const entry = this.masters.get(context);
        if (entry?.master === master) {
            entry.master = null;
            entry.retryAfter = performance.now() + 1000;
        }
    }

    renewBlocked(context, variantUri) {
        const entry = this.masters.get(context);
        const now = performance.now();
        if (this.signal.aborted || context === this.primaryContext || entry?.pending ||
            !entry?.master?.variants.some(variant => variant.uri === variantUri) ||
            now < entry.renewAfter) return false;
        entry.renewAfter = now + MIDROLL_RENEW_MS;
        entry.master = null;
        return true;
    }
}

export { MediaLane, PlaybackSession };
