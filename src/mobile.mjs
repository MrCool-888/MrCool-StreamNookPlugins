// SPDX-License-Identifier: GPL-3.0-only
import { MediaLane, PlaybackSession } from './core.mjs';
import { createMobileNotice } from './mobile-notice.mjs';
import { loadPublicMaster, selectQuality } from './twitch-master.mjs';
import { createPlaylistTransport } from './twitch-web.mjs';
import { monitorHandoff, watchPlayerLatency } from './ui.mjs';
import { readPrefix as twitchPrefix } from './timeline.mjs';

const MAX_SESSIONS = 48;

function withAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', abort, { once: true });
        promise.then(value => {
            signal.removeEventListener('abort', abort);
            resolve(value);
        }, error => {
            signal.removeEventListener('abort', abort);
            reject(error);
        });
    });
}

function createMobileResolver({ loadMaster, readText, notice, getTargetLatency, readPrefix }) {
    return function register(api) {
        if (!api.playback) return;
        const sessions = new Set();
        let active;
        const unregister = api.playback.registerResolver(request => {
            const channel = typeof request?.channel === 'string' ? request.channel.toLowerCase() : '';
            if (!/^[a-z0-9_]{1,25}$/.test(channel)) return null;
            if (sessions.size >= MAX_SESSIONS) {
                const oldest = sessions.values().next().value;
                oldest.close();
            }
            const controller = new AbortController();
            const lookup = (context, codecs) => loadMaster(channel, context, controller.signal, codecs);
            let initialized;
            const stalled = monitorHandoff();
            let announced = false;
            const initialize = async () => {
                const starting = new Map(['site', 'embed'].map(context => [context, lookup(context)]));
                const { master, context } = await Promise.any([...starting].map(async ([context, pending]) => {
                    const master = await pending;
                    if (!master) throw new Error('No public master');
                    return { master, context };
                }));
                if (controller.signal.aborted) return null;
                const target = selectQuality(master, request.quality);
                if (!target) return null;
                starting.delete(context);
                const session = new PlaybackSession(master, context, (backup, codecs) => {
                    const pending = starting.get(backup);
                    starting.delete(backup);
                    return pending ?? lookup(backup, codecs);
                }, controller);
                const reportAds = blocking => {
                    if (active === state && !controller.signal.aborted) notice?.setStatus?.(state, blocking);
                };
                return new MediaLane(session, target, readText, reportAds, { keepBackupsWarm: true, getTargetLatency, readPrefix });
            };
            const state = {
                close() {
                    controller.abort();
                    sessions.delete(state);
                    if (active === state) active = undefined;
                    notice?.hide(state);
                },
                playlist(signal) {
                    if (controller.signal.aborted || signal?.aborted) return Promise.resolve(null);
                    initialized ??= initialize().catch(() => null).then(lane => {
                        if (!lane) initialized = undefined;
                        return lane;
                    });
                    const result = initialized.then(async lane => {
                        if (!lane || controller.signal.aborted || signal?.aborted) return null;
                        const previousEdge = lane.window.lastLive;
                        const playlist = await lane.playlist(true);
                        if (active !== state || signal?.aborted) return playlist;
                        const backup = lane.window.source !== 'main' && lane.window.source;
                        if (stalled(globalThis.document?.querySelector('video.sn-turn-video'), playlist && backup && lane.handoff)) {
                            lane.coolDown(backup);
                        }
                        const blocking = lane.hasRecentAds();
                        if (playlist || blocking) notice?.setStatus?.(state, blocking);
                        if (!blocking) {
                            announced = false;
                        } else if (!announced && playlist && lane.window.lastLive !== previousEdge) {
                            // A held playlist can return old clean segments while every feed has ads.
                            announced = true;
                            notice?.show(state);
                        }
                        return playlist;
                    });
                    return withAbort(result, signal);
                },
            };
            if (active) notice?.hide(active);
            active = state;
            sessions.add(state);
            return state;
        });
        return () => {
            unregister?.();
            for (const session of sessions) session.close();
        };
    };
}

function activate(api) {
    if (typeof api.playback?.fetchTwitchPlaylist !== 'function') return;
    const readText = createPlaylistTransport(api.playback.fetchTwitchPlaylist);
    const notice = createMobileNotice(api);
    let targetLatency;
    const latency = watchPlayerLatency(api, target => { targetLatency = target; });
    const closePlayback = createMobileResolver({
        loadMaster: (channel, context, signal, codecs) => loadPublicMaster(channel, context, signal, readText, codecs),
        readText, readPrefix: twitchPrefix,
        notice,
        getTargetLatency: () => targetLatency,
    })(api);
    return () => {
        latency.dispose();
        closePlayback();
        notice.dispose();
    };
}

export { activate, createMobileResolver, selectQuality };
