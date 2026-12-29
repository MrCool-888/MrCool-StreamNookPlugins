// SPDX-License-Identifier: GPL-3.0-only
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { PlaybackSession, MediaLane } from './core.mjs';
import { readMaster, publicMaster, twitchText } from './twitch.mjs';
import { selectQuality } from './twitch-master.mjs';
import { readPrefix as twitchPrefix } from './timeline.mjs';
import { PartWindow, openMedia } from './parts.mjs';

const MAX_SESSIONS = 48;

async function startPlaybackServer({
    loadMaster = publicMaster,
    readText = twitchText,
    readPrefix = readText === twitchText ? twitchPrefix : undefined,
    readMedia = readText === twitchText ? openMedia : undefined,
    getTargetLatency,
    onAdStatus = () => {},
    onPlaybackStatus = () => {},
    reportStartupChannel = false,
} = {}) {
    const sessions = new Map();
    const cache = new Map();
    const shutdown = new AbortController();
    let currentSolo = 0;
    let nextSolo = 0;
    let blockingAds = false;
    let lastStatusAt = -Infinity;
    let servingSolo = null;
    let lastHandoff;
    let lastEarlyDuration = 0;
    let lastWholeDuration = 0;
    let lastSplit = false;
    let lastPlaybackAt = -Infinity;

    function reportAds(blocking) {
        const now = performance.now();
        if (blocking === blockingAds && (!blocking || now - lastStatusAt < 1000)) return;
        blockingAds = blocking;
        lastStatusAt = now;
        onAdStatus({ blocking, session: currentSolo });
    }

    function handoffId(session) {
        const lane = session?.lanes.get(session.activeLane);
        if (!lane?.window.source || lane.window.source === 'main') return;
        return [session.soloId, session.activeLane, lane.handoff].join(':');
    }

    function reportPlayback(sid) {
        const now = performance.now();
        const session = sessions.get(sid);
        const handoff = handoffId(session);
        const lane = session?.lanes.get(session.activeLane);
        const earlyDuration = lane?.earlyDuration ?? 0;
        const last = lane?.window.window.at(-1)?.segment;
        const wholeDuration = !earlyDuration && lane?.loadEarly && last?.verifiedLive &&
            last.duration >= 3.95 && last.duration <= 4.2 &&
            !lane.window.parts?.entries.get(last.liveSequence) ? last.duration : 0;
        const split = !!lane?.split;
        if (sid === servingSolo && lastHandoff === handoff && lastEarlyDuration === earlyDuration &&
            lastWholeDuration === wholeDuration && lastSplit === split &&
            (sid === null || now - lastPlaybackAt < 2000)) return;
        lastEarlyDuration = earlyDuration;
        lastWholeDuration = wholeDuration;
        lastSplit = split;
        lastHandoff = handoff;
        servingSolo = sid;
        lastPlaybackAt = now;
        const status = { serving: sid !== null };
        if (reportStartupChannel && session) status.channel = session.channel;
        if (handoff) status.handoff = handoff;
        if (earlyDuration) status.earlyDuration = earlyDuration;
        if (wholeDuration) status.wholeDuration = wholeDuration;
        if (split) status.split = true;
        onPlaybackStatus(status);
    }

    function laneFor(session, index) {
        let lane = session.lanes.get(index);
        if (!lane) {
            lane = new MediaLane(session, session.master.variants[index], readText, blocking => {
                if (session.soloId === currentSolo && session.activeLane === index && !session.signal.aborted) {
                    reportAds(blocking);
                }
            }, { getTargetLatency: session.soloId === null ? undefined : getTargetLatency, readPrefix,
                loadEarly: session.soloId !== null && session.master.variants[index].height > 0 });
            session.lanes.set(index, lane);
        }
        return lane;
    }

    const server = createServer(async (request, response) => {
        try {
            const path = request.url.split('?')[0];
            const part = /^\/([a-f0-9-]{36})\/(\d{1,2})\/(\d+)\/([0-5]\.ts|whole\.ts|init\.mp4)$/.exec(path);
            if (part && request.method === 'GET' && request.headers.host === authority) {
                const parts = sessions.get(part[1])?.lanes.get(Number(part[2]))?.window.parts;
                const sn = Number(part[3]);
                const whole = part[4] === 'whole.ts' || part[4] === 'init.mp4';
                const result = whole ? await parts?.readWhole(sn, part[4] === 'init.mp4') : null;
                if (result?.redirect) {
                    response.writeHead(302, { Location: result.redirect, 'Access-Control-Allow-Origin': '*',
                        'Cache-Control': 'no-store' }).end();
                    return;
                }
                const data = whole ? result?.data : await parts?.read(sn, Number(part[4][0]));
                response.writeHead(data ? 200 : 404, { 'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream' }).end(data ?? '');
                return;
            }
            const match = /^\/([a-f0-9-]{36})\/(\d{1,2})\.m3u8$/.exec(path);
            const session = match && sessions.get(match[1]);
            const index = match && Number(match[2]);
            const target = session?.master.variants[index];
            if (request.method !== 'GET' || request.headers.host !== authority || !target) {
                response.writeHead(404).end();
                return;
            }
            // The host may resolve a replacement before it consumes that stream.
            if (session.soloId !== null && session.soloId > currentSolo) {
                currentSolo = session.soloId;
                reportAds(false);
            }
            session.touched = performance.now();
            session.activeLane = index;
            const lane = laneFor(session, index);
            if (lane.loadEarly && readMedia && session.soloId === currentSolo) {
                lane.window.parts ??= new PartWindow(base + '/' + match[1] + '/' + index, session.signal, readPrefix, readMedia, cache);
            }
            const body = await lane.playlist(session.soloId === currentSolo);
            if (session.soloId === currentSolo && session.activeLane === index && !session.signal.aborted) {
                reportAds(lane.hasRecentAds());
                if (body) reportPlayback(match[1]);
            }
            response.writeHead(body ? 200 : 503, {
                'Content-Type': 'application/vnd.apple.mpegurl',
                'Cache-Control': 'no-store',
            }).end(body ?? '');
        } catch {
            response.writeHead(502).end();
        }
    });
    await new Promise((done, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', fail);
            done();
        });
    });
    const authority = '127.0.0.1:' + server.address().port;
    const base = 'http://' + authority;

    return {
        async resolve(args) {
            const channel = typeof args?.channel === 'string' ? args.channel.toLowerCase() : '';
            if (!/^[a-z0-9_]{1,25}$/.test(channel) || typeof args?.stream_id !== 'string' ||
                !args.stream_id.length || args.stream_id.length > 128 || shutdown.signal.aborted) return { declined: true };
            const soloId = args.stream_id === 'solo' ? ++nextSolo : null;
            const controller = new AbortController();
            const signal = AbortSignal.any([controller.signal, shutdown.signal]);
            const lookup = (context, codecs) => loadMaster(channel, context, signal, codecs);
            let primaryContext = 'host';
            let master = readMaster(args.auth_master);
            if (!master) {
                try {
                    ({ master, context: primaryContext } = await Promise.any(['site', 'embed'].map(async context => {
                        const master = await lookup(context);
                        if (!master) throw new Error('No public master');
                        return { master, context };
                    })));
                } catch { return { declined: true }; }
            }
            if (shutdown.signal.aborted) return { declined: true };
            if (sessions.size >= MAX_SESSIONS) {
                const [id, oldest] = [...sessions].reduce((first, other) =>
                    first[1].touched <= other[1].touched ? first : other);
                oldest.controller.abort();
                sessions.delete(id);
            }
            const route = randomUUID();
            const session = new PlaybackSession(master, primaryContext, lookup, controller);
            signal.addEventListener('abort', () => {
                for (const lane of session.lanes.values()) lane.window.parts?.release();
            }, { once: true });
            session.channel = channel;
            session.soloId = soloId;
            session.streamId = args.stream_id;
            sessions.set(route, session);
            session.getPublicMaster(primaryContext === 'embed' ? 'popout' : 'embed');
            if (soloId !== null) {
                const target = selectQuality(master, args.quality);
                const index = master.variants.indexOf(target);
                if (index >= 0) void laneFor(session, index).prime().catch(() => {});
            }
            const lines = ['#EXTM3U', ...master.groups];
            master.variants.forEach((variant, index) => {
                lines.push(variant.tag, base + '/' + route + '/' + index + '.m3u8');
            });
            // StreamNook uses the label as playback provenance in its native notice.
            return { master: lines.join('\n') + '\n', base, region: 'CleanFeed', sid: route };
        },
        stalled(args) {
            const session = sessions.get(servingSolo);
            if (!args?.handoff || session?.soloId !== currentSolo || args.handoff !== handoffId(session)) return;
            const lane = session.lanes.get(session.activeLane);
            lane.coolDown(lane.window.source);
        },
        end(args) {
            const session = sessions.get(args?.sid);
            if (!session || session.streamId !== args.stream_id) return;
            session.controller.abort();
            sessions.delete(args.sid);
            if (session.soloId === currentSolo) reportAds(false);
            if (args.sid === servingSolo) reportPlayback(null);
        },
        async close() {
            reportAds(false);
            reportPlayback(null);
            shutdown.abort();
            for (const session of sessions.values()) session.controller.abort();
            sessions.clear();
            cache.clear();
            await new Promise(done => {
                server.close(done);
                server.closeAllConnections();
            });
        },
    };
}

export { startPlaybackServer };
