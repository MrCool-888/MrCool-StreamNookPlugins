// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdStatus';
const STATUS_SLOT = 'cleanfeed.ad-status';
const PLAYBACK_SLOT = 'cleanfeed.playback';
const INITIAL_TARGET_KEY = 'cleanfeed_initial_latency_applied';
const INITIAL_TARGET_SECONDS = 1;
const STATUS_TIMEOUT_MS = 8000;
const TOGGLE_LABEL = 'Show ad status';
const PLAYER_CONTAINER = '.video-player-container';
const STARTUP_SETTLE_MS = 600;
const STARTUP_WINDOW_MS = 7000;
const MIN_STARTUP_JUMP_SECS = 0.75;
const MIN_FORWARD_BUFFER_SECS = 2;
const FIRST_PLAY_BUFFER_SECS = 3.5;
const INITIAL_MARGIN_SECS = 0.35;
const REFILL_MARGIN_SECS = 0.2;
const DRIFT_COOLDOWN_MS = 15000;
const INITIAL_SEEK_TOLERANCE_SECS = 0.25;
const LEGACY_TITLE = 'Ad-free via plugin';
const LEGACY_DETAIL = 'An installed plugin resolved this stream through CleanFeed.';
const HOST_TITLE = 'Ad-free';
const HOST_DETAIL = 'Ads are blocked on this stream.';
const CLEANFEED_TITLE = 'Ad-free via CleanFeed';
const CLEANFEED_DETAIL = 'CleanFeed resolved this stream';
const LIFECYCLE_LABELS = { starting: 'Starting', retrying: 'Restarting', off: 'Off', unknown: 'Status unavailable' };

function readPreference() {
    try { return localStorage.getItem(PREFERENCE) === 'true'; }
    catch { return false; }
}

export function playerTarget(settings) {
    const player = settings?.video_player;
    if (!player || !Object.hasOwn(player, 'll_target_latency')) return undefined;
    return settings[INITIAL_TARGET_KEY] === true ? player.ll_target_latency : INITIAL_TARGET_SECONDS;
}

export function watchPlayerLatency(api, onTarget) {
    const host = globalThis.window?.__TAURI_INTERNALS__;
    if (!host?.invoke) return { refresh() {}, dispose() {} };

    let disposed = false;
    let pending;
    let queued = false;
    let unlisten;
    function refresh() {
        if (disposed) return;
        queued = true;
        pending ??= Promise.resolve().then(async () => {
            try {
                while (queued && !disposed) {
                    queued = false;
                    await reconcile();
                }
            } finally { pending = undefined; }
        });
        return pending;
    }
    async function reconcile() {
        const current = () => !disposed && !queued;
        async function readOrInitialize() {
            if (!current()) return;
            const settings = await host.invoke('load_settings');
            const target = playerTarget(settings);
            if (!current() || target === undefined) return;
            const player = settings.video_player;
            if (settings[INITIAL_TARGET_KEY] !== true) {
                // Persist the one-time marker with the setting. The host replaces
                // whole settings groups, so carry forward the current player options.
                const patch = { [INITIAL_TARGET_KEY]: true };
                if (player.ll_target_latency !== target) {
                    patch.video_player = { ...player, ll_target_latency: target };
                }
                await host.invoke('patch_settings', { patch, source: null });
            }
            return {
                target,
                startsAtLive: player.autoplay !== false && player.continue_watching_live !== true,
                diagnostics: settings.error_reporting_enabled === true,
            };
        }
        try {
            const locks = globalThis.navigator?.locks;
            const result = typeof locks?.request === 'function'
                ? await locks.request(INITIAL_TARGET_KEY, readOrInitialize) : await readOrInitialize();
            if (current() && result) await onTarget(result.target, result.startsAtLive, result.diagnostics);
        } catch {
            if (current()) api.log?.warn?.('Could not synchronize the player latency target.');
        }
    }

    api.events.listen('streamnook-settings-updated', update => {
        if (!disposed && update?.keys?.some(key => key === 'video_player' || key === 'error_reporting_enabled')) void refresh();
    }).then(stop => {
        if (disposed) stop?.();
        else unlisten = stop;
    }).catch(() => {});
    void refresh();
    return {
        refresh,
        dispose() {
            disposed = true;
            unlisten?.();
        },
    };
}

function paragraphText(element) {
    const text = element?.firstChild;
    return element?.tagName === 'P' && text?.nodeType === 3 && element.lastChild === text ? text : null;
}

function mountResolutionNotice(isServing) {
    const branded = new Map();
    function restore(title, { detail, legacy }) {
        if (title.data === CLEANFEED_TITLE) title.data = legacy ? LEGACY_TITLE : HOST_TITLE;
        if (legacy && detail.data === CLEANFEED_DETAIL) detail.data = LEGACY_DETAIL;
    }
    function refresh() {
        const serving = isServing();
        for (const [title, notice] of branded) {
            const { detail, legacy } = notice;
            if (title.isConnected && detail.isConnected && title.parentElement?.nextElementSibling === detail.parentElement &&
                title.data === CLEANFEED_TITLE &&
                (legacy ? detail.data === CLEANFEED_DETAIL : serving && detail.data === HOST_DETAIL)) continue;
            restore(title, notice);
            branded.delete(title);
        }
        for (const paragraph of document.querySelectorAll(PLAYER_CONTAINER + ' p')) {
            const title = paragraphText(paragraph);
            if (title?.data !== LEGACY_TITLE && (!serving || title?.data !== HOST_TITLE)) continue;
            const detail = paragraphText(paragraph.nextElementSibling);
            const legacy = title.data === LEGACY_TITLE;
            if (detail?.data !== (legacy ? LEGACY_DETAIL : HOST_DETAIL)) continue;
            branded.set(title, { detail, legacy });
            title.data = CLEANFEED_TITLE;
            if (legacy) detail.data = CLEANFEED_DETAIL;
        }
    }
    const observer = new MutationObserver(records => {
        if (records.some(({ target, addedNodes }) => {
            const element = target.nodeType === 3 ? target.parentElement : target;
            return element?.closest?.(PLAYER_CONTAINER) || Array.from(addedNodes).some(node =>
                node.matches?.(PLAYER_CONTAINER) || node.querySelector?.(PLAYER_CONTAINER));
        })) refresh();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    refresh();
    return {
        refresh,
        dispose() {
            observer.disconnect();
            for (const [title, notice] of branded) restore(title, notice);
            branded.clear();
        },
    };
}

function mountBadge(isBlocking) {
    const badge = document.createElement('div');
    badge.dataset.cleanfeedAdStatus = '';
    badge.className = 'chrome-glaze chrome-glaze--frosted';
    badge.setAttribute('role', 'status');
    Object.assign(badge.style, {
        alignSelf: 'stretch',
        display: 'inline-flex',
        alignItems: 'center',
        minHeight: '2rem',
        paddingInline: '8px',
        color: 'var(--color-text-primary)',
        fontSize: '11px',
        fontWeight: '600',
        flexShrink: '0',
        pointerEvents: 'none',
    });

    function position() {
        // The native row mounts and unmounts with the player menu.
        const row = document.querySelector(PLAYER_CONTAINER + ' > .subscribe-overlay');
        if (!row) {
            badge.remove();
            return;
        }
        const message = isBlocking() ? 'Blocking ads' : 'No ads detected';
        if (badge.textContent !== message) badge.textContent = message;
        if (row.firstElementChild !== badge) row.prepend(badge);
    }

    position();
    const timer = window.setInterval(position, 200);
    return () => {
        window.clearInterval(timer);
        badge.remove();
    };
}

export function mountStartupCatchup(isServing, getTarget, log = () => {}, getEarlyDuration = () => 0) {
    const sources = new WeakMap();
    const playerSelector = PLAYER_CONTAINER + ' video';
    const mediaPrototype = globalThis.HTMLMediaElement?.prototype;
    // StreamNook exposes the buffered end as duration for the live seek bar.
    const nativeDuration = mediaPrototype && Object.getOwnPropertyDescriptor(mediaPrototype, 'duration')?.get;
    const isLive = video => (nativeDuration ? nativeDuration.call(video) : video.duration) === Infinity;
    let startup;

    function sourceFor(video) {
        const id = video?.currentSrc;
        if (!id || video !== document.querySelector(playerSelector)) return;
        let source = sources.get(video);
        if (source?.id !== id) {
            source = { id, started: false, manual: false, reserveEnd: null, pendingSeek: null, pendingCatchup: false };
            sources.set(video, source);
        }
        return source;
    }

    function preserveInitialBuffer(video) {
        if (!isServing() || video?.paused !== false || !isLive(video) || video.played.length) return;
        const source = sourceFor(video);
        if (!source || source.started || source.manual || source.reserveEnd !== null) return;
        const target = getTarget();
        if (!Number.isFinite(target) || target <= 0 || target >= FIRST_PLAY_BUFFER_SECS) return;

        const buffer = video.buffered;
        const last = buffer.length - 1;
        if (last < 0) return;
        const end = buffer.end(last);
        // StreamNook's whole-segment startup gate seeks to the buffered end
        // minus the target. Before any frame plays, keep part of the first
        // segment as well so the very first refill can arrive in time.
        if (Math.abs(end - video.currentTime - target) > INITIAL_SEEK_TOLERANCE_SECS) return;
        const early = getEarlyDuration();
        const reserve = early ? early + INITIAL_MARGIN_SECS : FIRST_PLAY_BUFFER_SECS;
        const position = Math.max(buffer.start(last) + 0.05, end - reserve);
        if (video.currentTime - position < (early ? 0.25 : MIN_STARTUP_JUMP_SECS)) return;

        source.pendingSeek = position;
        source.seekAt = performance.now();
        try { video.currentTime = position; }
        catch {
            source.pendingSeek = null;
            source.manual = true;
            log('Could not preserve the first playback buffer');
            return;
        }
        if (!video.seeking && Math.abs(video.currentTime - position) > INITIAL_SEEK_TOLERANCE_SECS) {
            source.pendingSeek = null;
            source.manual = true;
            return;
        }
        source.reserveEnd = end;
        log(`Kept ${(end - position).toFixed(2)}s of video buffered for first playback`);
    }

    function arm(video, firstPlaying = false) {
        const source = sourceFor(video);
        if (!source || source.started || source.manual || video.paused) return;

        // The UI module can receive its first status after the first playing
        // event. Include that case without treating a later resume as startup.
        let played = 0;
        for (let i = 0; i < video.played.length; i++) {
            played += video.played.end(i) - video.played.start(i);
        }
        if (!firstPlaying && played <= 0) return;
        source.started = true;
        if (played > 2) return;
        const now = performance.now();
        startup = { video, source, startedAt: now, readyAt: now };
        const buffer = video.buffered;
        source.lastEnd = buffer.length ? buffer.end(buffer.length - 1) : 0;
        if (isServing() && isLive(video) && buffer.length) {
            log(`Live playback started with ${(buffer.end(buffer.length - 1) - video.currentTime).toFixed(2)}s buffered ahead`);
        }
    }

    function catchUp(refilled = false) {
        if (!startup) return;
        const { video, source, startedAt, readyAt } = startup;
        const now = performance.now();
        if (now - startedAt > STARTUP_WINDOW_MS || !video.isConnected || video.currentSrc !== source.id ||
            video.paused || video.ended || video !== document.querySelector(playerSelector)) {
            startup = null;
            return;
        }
        if (source.pendingSeek !== null && now - source.seekAt >= 2500) {
            if (source.pendingCatchup) startup = null;
            source.pendingCatchup = false;
            source.pendingSeek = null;
            return;
        }
        if (source.pendingSeek !== null || readyAt === null || now - readyAt < STARTUP_SETTLE_MS || video.seeking || !isServing() ||
            !isLive(video) || video.readyState < 3) return;
        const target = getTarget();
        if (!Number.isFinite(target) || target <= 0) return;

        const buffer = video.buffered;
        const last = buffer.length - 1;
        if (last < 0 || video.currentTime < buffer.start(last)) return;
        const end = buffer.end(last);
        // Keep the initial headroom until playback has received another append.
        if (source.reserveEnd !== null && end - source.reserveEnd < MIN_STARTUP_JUMP_SECS) return;
        // Once the first refill has landed, use the actual downloaded edge.
        // StreamNook can report the same end for seekable and buffered indefinitely.
        const early = getEarlyDuration();
        // On an early download, the end of the newest append is close to
        // live only at delivery. Waiting half a segment after that append
        // adds the same half segment to the lasting playback delay.
        if (early && !refilled) return;
        const reserve = early ? early + REFILL_MARGIN_SECS : MIN_FORWARD_BUFFER_SECS;
        const position = end - Math.max(target, reserve);
        if (Number.isFinite(position) && position >= video.currentTime + (early ? 0.4 : MIN_STARTUP_JUMP_SECS)) {
            const advance = position - video.currentTime;
            source.pendingSeek = position;
            source.pendingCatchup = true;
            source.seekAt = now;
            try { video.currentTime = position; }
            catch {
                source.pendingSeek = null;
                source.pendingCatchup = false;
                startup = null;
                return;
            }
            if (!video.seeking && Math.abs(video.currentTime - position) > INITIAL_SEEK_TOLERANCE_SECS) {
                source.pendingSeek = null;
                source.pendingCatchup = false;
                startup = null;
                return;
            }
            log(`Caught up ${advance.toFixed(2)}s after playback settled, with ${(end - position).toFixed(2)}s buffered ahead`);
        }
    }

    function cancel({ target }) {
        if (startup?.video === target) startup = null;
        const source = sources.get(target);
        if (source) {
            if (source.started) source.manual = true;
            source.waitingAt = undefined;
            source.pendingSeek = null;
            source.pendingCatchup = false;
        }
    }
    function tick({ target }) {
        const source = sources.get(target);
        const early = getEarlyDuration();
        let refilled = false;
        if (source?.started && !source.manual && !target.paused && !target.seeking &&
            !target.ended && target.currentSrc === source.id && target.buffered.length && isServing() && isLive(target)) {
            const end = target.buffered.end(target.buffered.length - 1);
            const now = performance.now();
            // Compare buffer peaks only at refills, never the low point between
            // two appends. Require two excess peaks and avoid repeated seeking.
            if (end > source.lastEnd + 0.5) {
                refilled = true;
                source.lastEnd = end;
                const gap = getTarget();
                const excess = end - target.currentTime - Math.max(gap, early + REFILL_MARGIN_SECS);
                const behind = early > 0 && Number.isFinite(gap) && gap > 0 && excess >= 1 && target.readyState >= 3 &&
                    source.pendingSeek === null && now - (source.seekAt ?? -Infinity) >= DRIFT_COOLDOWN_MS;
                if (behind && source.behind && !startup) {
                    startup = { video: target, source, startedAt: now, readyAt: now - STARTUP_SETTLE_MS };
                }
                source.behind = behind;
            }
        }
        if (startup?.video === target) catchUp(refilled);
    }
    function onSeek({ target }) {
        const source = sourceFor(target);
        if (source && source.pendingSeek !== null &&
            Math.abs(target.currentTime - source.pendingSeek) <= INITIAL_SEEK_TOLERANCE_SECS) return;
        cancel({ target });
        preserveInitialBuffer(target);
    }
    function onUserInput(event) {
        if (!event.isTrusted || (event.type === 'pointerdown' && !event.target?.closest?.(PLAYER_CONTAINER)) ||
            (event.type === 'keydown' && event.target?.closest?.('input,textarea,[contenteditable="true"]'))) return;
        const video = document.querySelector(playerSelector);
        const source = sourceFor(video);
        if (source) source.manual = true;
        cancel({ target: video });
    }
    const listeners = {
        play: ({ target }) => preserveInitialBuffer(target),
        playing: ({ target }) => {
            const source = sourceFor(target);
            const now = performance.now();
            if (source && !source.manual && now - source.waitingAt >= 1000 && isServing() && !target.paused) {
                // A real rebuffer can leave multiple downloaded segments behind
                // live. Allow one correction after playback has settled again.
                startup = { video: target, source, startedAt: now, readyAt: now };
            } else if (startup?.video === target && startup.source.id === target.currentSrc && startup.readyAt === null) {
                startup.readyAt = now;
            } else {
                arm(target, true);
            }
            if (source) source.waitingAt = undefined;
            tick({ target });
        },
        waiting: ({ target }) => {
            if (startup?.video === target) startup.readyAt = null;
            const source = sources.get(target);
            if (source?.started && source.id === target.currentSrc && !source.manual && !target.paused &&
                !target.seeking && source.pendingSeek === null && isServing() && isLive(target)) {
                source.waitingAt ??= performance.now();
            }
        },
        timeupdate: tick,
        progress: tick,
        pause: cancel,
        seeking: onSeek,
        seeked: ({ target }) => {
            const source = sources.get(target);
            if (source && source.pendingSeek !== null) {
                source.pendingSeek = null;
                if (startup?.video === target && startup.source === source) {
                    if (target.readyState < 3) startup.readyAt = null;
                    else if (source.pendingCatchup) startup = null;
                }
                source.pendingCatchup = false;
            }
        },
        pointerdown: onUserInput,
        keydown: onUserInput,
        emptied: cancel,
    };
    for (const [event, handler] of Object.entries(listeners)) document.addEventListener(event, handler, true);
    return {
        refresh() {
            if (!isServing()) return;
            arm(document.querySelector(playerSelector));
            catchUp();
        },
        dispose() {
            startup = null;
            for (const [event, handler] of Object.entries(listeners)) document.removeEventListener(event, handler, true);
        },
    };
}

// Sample only actual backup deliveries. Never infer a stalled decoder from
// a playlist's media sequence or from a timer running while playback is paused.
export function monitorHandoff() {
    let last;
    return (video, handoff) => {
        if (!handoff || !video?.currentSrc || video.paused || video.ended || video.seeking ||
            !video.played?.length || !Number.isFinite(video.currentTime) || document.hidden) {
            last = undefined;
            return false;
        }
        const now = performance.now();
        const time = video.currentTime;
        const frames = video.getVideoPlaybackQuality?.()?.totalVideoFrames ?? video.webkitDecodedFrameCount;
        if (!last || last.handoff !== handoff || last.src !== video.currentSrc ||
            last.time !== time || last.frames !== frames || now - last.at > STATUS_TIMEOUT_MS) {
            last = { handoff, src: video.currentSrc, time, frames, since: now, at: now, repeats: 0 };
            return false;
        }
        last.at = now;
        if (++last.repeats < 2 || now - last.since < 3500) return false;
        last = undefined;
        return true;
    };
}

export function activate(api) {
    const { createElement: h, useEffect, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, Toggle } = api.components;
    const subscribers = new Set();
    let state = { enabled: readPreference(), adSession: null, serving: false, runtime: 'starting', provider: null };
    let adExpiration, playbackExpiration;
    let disposed = false;
    const eventDisposers = new Set();
    let refreshId = 0;
    let startupTarget = null;
    let earlyDuration = 0;
    let startupDiagnostics = false;
    const isServing = () => state.serving && state.provider === api.pluginId && state.runtime === 'on';
    const notice = mountResolutionNotice(isServing);
    const stalled = monitorHandoff();
    const startup = mountStartupCatchup(isServing, () => startupTarget, message => {
        if (startupDiagnostics) {
            void window.__TAURI_INTERNALS__.invoke('log_frontend_diag', { message: '[CleanFeed] ' + message }).catch(() => {});
        }
    }, () => earlyDuration);
    const latency = watchPlayerLatency(api, (target, startsAtLive, diagnostics) => {
        startupTarget = startsAtLive ? target : null;
        startupDiagnostics = diagnostics;
        startup.refresh();
        if (state.runtime !== 'on') return;
        return window.__TAURI_INTERNALS__.invoke('plugins_invoke_action', {
            action: 'cleanfeed.set-target-latency', args: { seconds: target },
        });
    });

    function update(changes) {
        if (Object.keys(changes).every(key => changes[key] === state[key])) return;
        const wasServing = isServing();
        state = { ...state, ...changes };
        if (wasServing !== isServing()) {
            notice.refresh();
            startup.refresh();
        }
        for (const refresh of subscribers) refresh();
    }

    async function refreshRuntime() {
        const id = ++refreshId;
        try {
            const tauri = window.__TAURI_INTERNALS__;
            const [plugins, provider] = await Promise.all([
                tauri.invoke('plugins_list'),
                tauri.invoke('plugins_provides', { feature: 'playback.resolve' }),
            ]);
            if (disposed || id !== refreshId) return;
            const plugin = plugins.find(plugin => plugin.id === api.pluginId);
            const runtime = plugin?.status?.state ?? (plugin?.running ? 'on' : plugin?.enabled ? 'starting' : 'off');
            update(runtime === 'on' ? { runtime, provider } : { runtime, provider, serving: false, adSession: null });
            if (runtime === 'on') void latency.refresh();
        } catch (error) {
            if (disposed || id !== refreshId) return;
            update({ runtime: 'unknown', provider: null });
            api.log.warn('Could not read CleanFeed status', error);
        }
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    function useStatus() {
        return useSyncExternalStore(subscribe, () => state);
    }
    function toggle() {
        const enabled = !state.enabled;
        try { localStorage.setItem(PREFERENCE, String(enabled)); }
        catch { /* The switch still works for this window. */ }
        update({ enabled });
    }
    function onStorage(event) {
        if (event.key === PREFERENCE || event.key === null) update({ enabled: readPreference() });
    }

    function listen(event, handler, onReady) {
        api.events.listen(event, payload => {
            if (!disposed) handler(payload);
        }).then(unlisten => {
            if (disposed) unlisten?.();
            else {
                if (unlisten) eventDisposers.add(unlisten);
                onReady?.();
            }
        }).catch(error => api.log.warn('Could not subscribe to ' + event, error));
    }
    listen('plugin://state-changed', refreshRuntime, refreshRuntime);
    listen('plugin://status', payload => {
        if (payload?.plugin_id !== api.pluginId) return;
        if (payload.slot === PLAYBACK_SLOT) {
            window.clearTimeout(playbackExpiration);
            const serving = payload.value?.serving === true;
            const duration = payload.value?.earlyDuration;
            earlyDuration = serving && Number.isFinite(duration) && duration >= 0.9 && duration <= 2.1 ? duration : 0;
            update({ serving });
            const handoff = payload.value?.handoff;
            if (stalled(isServing() && document.querySelector(PLAYER_CONTAINER + ' video'), handoff)) {
                void window.__TAURI_INTERNALS__.invoke('plugins_invoke_action', {
                    action: 'cleanfeed.stalled', args: { handoff },
                }).catch(() => {});
            }
            if (serving) playbackExpiration = window.setTimeout(() => update({ serving: false }), STATUS_TIMEOUT_MS);
            return;
        }
        if (payload.slot !== STATUS_SLOT) return;
        const session = payload.value?.blocking === true && Number.isSafeInteger(payload.value.session) ?
            payload.value.session : null;
        window.clearTimeout(adExpiration);
        update({ adSession: session });
        if (session !== null) adExpiration = window.setTimeout(() => update({ adSession: null }), STATUS_TIMEOUT_MS);
    });
    window.addEventListener('storage', onStorage);

    api.ui.registerSlot?.('integrations.settings', {
        id: 'cleanfeed-status',
        bare: true,
        Component: function CleanFeedIntegration() {
            const { runtime, provider, serving } = useStatus();
            const selected = runtime === 'on' && provider === api.pluginId;
            let label = LIFECYCLE_LABELS[runtime];
            if (selected) label = serving ? 'Active on this stream' : 'Ready for Twitch live streams';
            else if (runtime === 'on') label = provider ? 'Another playback integration is selected' : 'Waiting for playback selection';
            const tone = selected ? 'bg-success' : runtime === 'off' ? 'bg-textMuted' : 'bg-warning';
            return h('div', { className: 'glass-panel rounded-lg p-4' },
                h('span', { className: 'flex items-center gap-1.5 text-[12px] text-textSecondary', role: 'status' },
                    h('span', { 'aria-hidden': true, className: 'h-1.5 w-1.5 shrink-0 rounded-full ' + tone }), label));
        },
    });
    api.settings.registerPanel(function CleanFeedSettings() {
        const { enabled } = useStatus();
        return h(SettingsRow, {
            label: TOGGLE_LABEL,
            description: 'Show CleanFeed at the left edge of the player�s top-right controls.',
        }, h(Toggle, { enabled, ariaLabel: TOGGLE_LABEL, onChange: toggle }));
    });
    api.ui.registerOverlay({
        id: 'ad-status',
        Component: function CleanFeedStatus() {
            const { enabled } = useStatus();
            useEffect(() => enabled
                ? mountBadge(() => state.adSession !== null)
                : undefined, [enabled]);
            return null;
        },
    });

    return () => {
        disposed = true;
        for (const unlisten of eventDisposers) unlisten?.();
        eventDisposers.clear();
        startup.dispose();
        latency.dispose();
        notice.dispose();
        window.clearTimeout(adExpiration);
        window.clearTimeout(playbackExpiration);
        window.removeEventListener('storage', onStorage);
    };
}
