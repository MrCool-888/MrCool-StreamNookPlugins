// SPDX-License-Identifier: GPL-3.0-only
// Backup profile waterfall, rendition probing and segment recovery adapt GiginoTV/Twitch-Adblock v1.4.0.
import { LiveWindow, parse, recoverLiveTail } from './hls.mjs';
import { BACKUP_PROFILES, getPublicProfile } from './twitch-master.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.());
const STANDBYS = ['embed', 'popout', 'site'];
const BACKUPS = [...new Set([...STANDBYS, ...BACKUP_PROFILES])];
const SAMPLE_MAX_AGE = 2000;
const HANDOFF_BUDGET = 250;
const STARTUP_BACKUP_BUDGET = 1300;
const STARTUP_SAMPLE_MAX_AGE = 400;
const EDGE_RECHECK_DELAY = 180;
const EDGE_RECHECK_TIMEOUT = 250;
const PROFILE_GRACE = 30;
const SAME_EDGE_MS = 250;
const SITE_CHECK_INTERVAL = 2000;
const AD_EVIDENCE_MAX_AGE = 6000;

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
    constructor(session, target, readText, reportAds, { keepBackupsWarm = false, getTargetLatency } = {}) {
        this.target = target;
        this.session = session;
        this.readText = readText;
        this.reportAds = reportAds;
        this.keepBackupsWarm = keepBackupsWarm;
        this.getTargetLatency = getTargetLatency;
        this.window = new LiveWindow();
        this.feeds = new Map(['main', ...BACKUPS.filter(context => context !== session.primaryContext)]
            .map(context => [context, { context, attemptAt: -Infinity, adSeenAt: -Infinity, sample: null, pending: null }]));
        this.standbys = STANDBYS.map(context => this.feeds.get(context)).filter(Boolean);
        this.preferred = null;
        this.lastAdvanceAt = -Infinity;
    }

    hasRecentAds(now = performance.now()) {
        return [...this.feeds.values()].some(feed => now - feed.adSeenAt < AD_EVIDENCE_MAX_AGE);
    }

    refresh(feed, interval = 200) {
        if (this.session.signal.aborted) return Promise.resolve(null);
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
            if (main || this.advances(candidate)) {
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
            return { context: feed.context, playlist, variant, edge: playlist.segments.at(-1), at: performance.now() };
        } catch (error) {
            if (context !== 'host' && [401, 403, 404].includes(error.status)) this.session.invalidateMaster(context, master);
            return null;
        }
    }

    usable(sample, now) {
        if (!sample?.edge || sample.playlist.ads || now - sample.at > SAMPLE_MAX_AGE) return false;
        const last = this.window.window.at(-1)?.segment;
        if (!last) return true;
        const sequence = sample.edge.liveSequence;
        if (sequence === last.liveSequence) {
            // The current playlist may repeat between segment publications.
            return sample.context === this.window.source &&
                (sample.playlist.ended || now - this.lastAdvanceAt <= this.window.targetDuration * 2000);
        }
        return sequence > last.liveSequence && compareEdge(sample, { edge: last }) > 0 &&
            (sample.context === 'main' || this.window.compatible(sample.playlist));
    }

    advances(sample) {
        return this.usable(sample, performance.now()) &&
            (this.window.lastLive === null || sample.edge.liveSequence > this.window.lastLive);
    }

    publish(sample) {
        if (this.session.signal.aborted) return null;
        if (!sample) return this.window.render(false);
        const before = this.window.lastLive;
        if (!this.window.accept(sample.playlist, sample.context)) return this.window.render(false);
        if (this.window.lastLive !== before) {
            this.lastAdvanceAt = performance.now();
            if (sample.context !== 'main' && !sample.stitched) this.preferred = sample.context;
        }
        return this.window.render(true, this.getTargetLatency?.());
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

    async raceProfiles(feeds, budget) {
        if (!feeds.length || this.session.signal.aborted) return null;
        const ready = () => this.preferredBackup(feeds.map(feed => feed.sample).filter(sample => this.advances(sample)));
        const requests = feeds.map(feed => this.refresh(feed, this.standbys.includes(feed) ? 200 : 1400));
        const all = Promise.all(requests);
        const settle = () => Promise.race([all, wait(Math.min(PROFILE_GRACE, budget))]);
        if (ready()) {
            if (feeds.length > 1) await settle();
            return ready();
        }
        const first = Promise.any(requests.map(async pending => {
            const sample = await pending;
            if (!this.advances(sample)) throw new Error('No usable live segments');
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
            if (warm) return warm;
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
        for (const { sample } of this.feeds.values()) {
            if (!sample?.segments?.length || sample.playlist.ended || now - sample.at > SAMPLE_MAX_AGE ||
                !fullQuality(sample.variant, this.target)) continue;
            for (const segment of sample.segments) {
                if (segments.has(segment.liveSequence) || (last && (segment.liveSequence <= last.sequence ||
                    !!segment.map !== !!last.segment.map || Math.round(segment.duration) > this.window.targetDuration))) continue;
                template ??= sample;
                segments.set(segment.liveSequence, { ...segment, source: sample.context });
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
            this.preferredBackup(backups.map(feed => feed.sample).filter(advances));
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
        const mainFeed = this.feeds.get('main');
        const prepared = mainFeed.sample;
        const main = this.refresh(mainFeed);
        const activeBackup = this.window.source === 'main' ? null : this.feeds.get(this.window.source);
        const warm = activeBackup ?? this.feeds.get('embed') ?? this.feeds.get('popout');
        const warming = this.refresh(warm, 1100);
        const site = this.feeds.get('site');
        // The host often uses an embed feed even when the normal Twitch site has a preroll.
        if (checkSite && site) this.refresh(site, SITE_CHECK_INTERVAL);
        if (this.window.lastLive === null && this.advances(prepared) &&
            performance.now() - prepared.at <= STARTUP_SAMPLE_MAX_AGE) return this.publish(prepared);
        const canHandoff = sample => this.advances(sample) &&
            (sample.context === this.window.source || fullQuality(sample.variant, this.target));
        const handoff = async () => {
            if (canHandoff(warm.sample)) return warm.sample;
            const sample = await warming;
            return canHandoff(sample) ? sample : main;
        };
        // While the main request is pending, a verified warm feed can keep the existing player moving.
        const primary = await Promise.race([main, wait(HANDOFF_BUDGET).then(handoff)]);
        const now = performance.now();
        if (this.usable(primary, now)) {
            const tail = this.window.window.at(-1)?.segment;
            if (!tail || primary.edge.liveSequence !== tail.liveSequence || primary.playlist.ended) return this.publish(primary);

            const age = now - this.lastAdvanceAt;
            const segmentTime = tail.duration * 1000;
            if (age >= segmentTime && canHandoff(warm.sample)) return this.publish(warm.sample);
            const target = this.getTargetLatency?.();
            if (checkSite && Number.isFinite(target) && target > 0 && target < tail.duration &&
                age >= segmentTime - EDGE_RECHECK_TIMEOUT) {
                // A normal reload that lands just before publication can cost
                // the rest of a sub-segment buffer. Check once before sending
                // the same edge back and making the player wait another cycle.
                await wait(EDGE_RECHECK_DELAY);
                if (canHandoff(warm.sample)) return this.publish(warm.sample);
                const feed = this.feeds.get(primary.context);
                const fresh = await Promise.race([this.refresh(feed, 0), wait(EDGE_RECHECK_TIMEOUT)]);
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

        const backup = await this.findBackup();
        const active = activeBackup?.sample;
        return this.publish(backup ?? (this.usable(active, performance.now()) ? active : null));
    }

    prime() {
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
}

export { MediaLane, PlaybackSession };
