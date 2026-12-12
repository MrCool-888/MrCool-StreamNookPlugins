// SPDX-License-Identifier: GPL-3.0-only
import { LiveWindow, parse, recoverLiveTail } from './hls.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.());
const BACKUPS = ['embed', 'popout', 'site'];
const SAMPLE_MAX_AGE = 2000;
const HANDOFF_BUDGET = 250;
const STARTUP_BACKUP_BUDGET = 1300;
const SITE_CHECK_INTERVAL = 2000;
const AD_EVIDENCE_MAX_AGE = 6000;

function chooseVariant(master, target) {
    const audio = variant => variant.attributes.CODECS?.split(',').find(codec => codec.trim().startsWith('mp4a'))?.trim();
    const targetAudio = audio(target);
    const compatible = master.variants.filter(variant =>
        variant.codec === target.codec && audio(variant) === targetAudio &&
        (variant.height === 0) === (target.height === 0) &&
        (variant.width >= variant.height) === (target.width >= target.height) &&
        variant.width <= target.width && variant.height <= target.height);
    return compatible.sort((a, b) => b.width * b.height - a.width * a.height ||
        Math.abs(a.frameRate - target.frameRate) - Math.abs(b.frameRate - target.frameRate))[0];
}

function fullQuality(variant, target) {
    return variant.width === target.width && variant.height === target.height &&
        (!target.frameRate || variant.frameRate >= target.frameRate - 0.1);
}

function compareEdge(a, b) {
    if (a.edge.date >= 0 && b.edge.date >= 0) {
        const difference = (a.edge.date - b.edge.date) + (a.edge.duration - b.edge.duration) * 1000;
        if (Math.abs(difference) > 50) return difference;
    }
    return a.edge.liveSequence - b.edge.liveSequence;
}

class MediaLane {
    constructor(session, target, readText, reportAds, { keepBackupsWarm = false } = {}) {
        this.target = target;
        this.session = session;
        this.readText = readText;
        this.reportAds = reportAds;
        this.keepBackupsWarm = keepBackupsWarm;
        this.window = new LiveWindow();
        this.feeds = new Map(['main', ...BACKUPS.filter(context => context !== session.primaryContext)]
            .map(context => [context, { context, attemptAt: -Infinity, adSeenAt: -Infinity, sample: null, pending: null }]));
        this.lastAdvanceAt = -Infinity;
    }

    hasRecentAds(now = performance.now()) {
        return [...this.feeds.values()].some(feed => now - feed.adSeenAt < AD_EVIDENCE_MAX_AGE);
    }

    refresh(feed, interval = 200) {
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
        const variant = master === this.session.master ? this.target : master && chooseVariant(master, this.target);
        if (!variant) return null;
        try {
            const { text, url } = await this.readText(variant.uri, this.session.signal);
            const playlist = recoverLiveTail(parse(text, url, true), text);
            const inUse = main || context === 'site' || (this.keepBackupsWarm && this.window.source === feed.context);
            if (inUse && (playlist.ads || (playlist.supported && playlist.segments.length))) {
                const now = performance.now();
                feed.adSeenAt = playlist.ads ? now : -Infinity;
                this.reportAds?.(this.hasRecentAds(now));
            }
            if (playlist.ads) this.window.forgetHints(feed.context);
            if (!playlist.supported || playlist.ads || (!main && playlist.ended) ||
                playlist.variants.length || !playlist.segments.length ||
                playlist.segments.some(segment => segment.liveSequence === null)) {
                if (!main && playlist.ended) this.session.invalidateMaster(context, master);
                return null;
            }
            return { context: feed.context, playlist, variant, edge: playlist.segments.at(-1), at: performance.now() };
        } catch (error) {
            if (context !== 'host' && [401, 403, 404].includes(error.status)) this.session.invalidateMaster(context, master);
            return null;
        }
    }

    usable(sample, now) {
        if (!sample || now - sample.at > SAMPLE_MAX_AGE) return false;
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

    publish(sample) {
        if (!sample) return this.window.render(false);
        const before = this.window.lastLive;
        if (!this.window.accept(sample.playlist, sample.context)) return this.window.render(false);
        if (this.window.lastLive !== before) this.lastAdvanceAt = performance.now();
        return this.window.render(true);
    }

    preferredBackup(candidates) {
        candidates.sort((a, b) => compareEdge(b, a));
        const freshest = candidates[0];
        if (!freshest) return null;
        // Keep the requested picture when it is within one segment of the freshest feed.
        return candidates.find(sample => fullQuality(sample.variant, this.target) &&
            (freshest.edge.date >= 0 && sample.edge.date >= 0
                ? compareEdge(freshest, sample) <= freshest.edge.duration * 1000 + 50
                : freshest.edge.liveSequence - sample.edge.liveSequence <= 1)) ?? freshest;
    }

    async updateMobile() {
        const main = this.feeds.get('main');
        const backups = [...this.feeds.values()].filter(feed => feed !== main);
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
        return this.publish(next());
    }

    async update(checkSite) {
        if (this.keepBackupsWarm) return this.updateMobile();
        const main = this.refresh(this.feeds.get('main'));
        const activeBackup = this.window.source === 'main' ? null : this.feeds.get(this.window.source);
        const warm = activeBackup ?? this.feeds.get('embed') ?? this.feeds.get('popout');
        const warming = this.refresh(warm, 1100);
        const site = this.feeds.get('site');
        // The host often uses an embed feed even when the normal Twitch site has a preroll.
        if (checkSite && site) this.refresh(site, SITE_CHECK_INTERVAL);
        const deadline = this.window.lastLive === null ? null : wait(HANDOFF_BUDGET);
        const handoff = async () => {
            const advances = sample => this.usable(sample, performance.now()) &&
                sample.edge.liveSequence > this.window.lastLive &&
                (sample.context === this.window.source || fullQuality(sample.variant, this.target));
            if (advances(warm.sample)) return warm.sample;
            const sample = await warming;
            return advances(sample) ? sample : main;
        };
        // While the main request is pending, a verified warm feed can keep the existing player moving.
        const primary = deadline ? await Promise.race([main, deadline.then(handoff)]) : await main;
        if (this.usable(primary, performance.now())) return this.publish(primary);

        const backups = [...this.feeds.values()].filter(feed => feed.context !== 'main');
        const reads = backups.map(feed => this.refresh(feed));
        const activeIndex = backups.findIndex(feed => feed.context === this.window.source);
        // Give other compatible feeds a brief chance to reach the edge if the warmed feed cannot take over.
        const all = Promise.all(reads);
        const ready = reads[activeIndex]?.then(sample => this.usable(sample, performance.now()) ? sample : all) ?? all;
        const budget = deadline ? HANDOFF_BUDGET : STARTUP_BACKUP_BUDGET;
        await Promise.race([ready, wait(budget)]);
        const now = performance.now();
        return this.publish(this.preferredBackup(backups.map(feed => feed.sample).filter(sample => this.usable(sample, now))));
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
        this.controller = controller;
        this.signal = controller.signal;
        this.lanes = new Map();
        this.masters = new Map([[primaryContext, { master }]]);
        this.touched = performance.now();
    }

    getPublicMaster(context) {
        const entry = this.masters.get(context) ?? {};
        this.masters.set(context, entry);
        if (entry.master) return Promise.resolve(entry.master);
        if (entry.pending) return entry.pending;
        if (performance.now() < (entry.retryAfter ?? 0)) return Promise.resolve(null);
        entry.pending = this.lookup(context).catch(() => null).then(master => {
            entry.master = master;
            if (!master) entry.retryAfter = performance.now() + 3000;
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
