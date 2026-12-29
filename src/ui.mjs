// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdStatus';
const STATUS_SLOT = 'cleanfeed.ad-status';
const PLAYBACK_SLOT = 'cleanfeed.playback';
const INITIAL_TARGET_KEY = 'cleanfeed_initial_latency_applied';
const INITIAL_TARGET_SECONDS = 1;
const STATUS_TIMEOUT_MS = 8000;
const TOGGLE_LABEL = 'Show ad status';
const PLAYER_CONTAINER = '.video-player-container';
const EARLY_MARGIN_SECS = 0.1;
// The opening two-second segment refills in ~0.85s and ~1.15s.
// Keep this margin until the relay has seen enough safe cuts.
const SPLIT_RESERVE_SECS = 1.38;
// StreamNook controls rates from 1.0 through 1.05 on its playlist path.
// Use one temporary rate outside that range so two controllers never alternate.
const RECOVERY_RATE = 1.055;
const RECOVERY_START_SECS = 1.75;
const RECOVERY_FLOOR_SECS = 0.65;
const REFILL_SAMPLE_MS = 4000;
// At 1.055x this covers a lost four-second segment plus delivery jitter.
const RECOVERY_LIMIT_SECS = 120;
const PUBLISHED_RESERVE_SECS = 2.2;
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

export function mountLiveStart(isServing, getTarget, log = () => {}, getSegmentDuration = () => 0, isSplit = () => false, getChannel = () => null) {
    const sources = new WeakMap();
    let recovery;
    let retryTimer;
    let pausedChannel;
    let disposed = false;
    function clearRetry() {
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = undefined;
    }
    const playerSelector = PLAYER_CONTAINER + ' video';
    const mediaPrototype = globalThis.HTMLMediaElement?.prototype;
    // StreamNook exposes the buffered end as duration for the live seek bar.
    const nativeDuration = mediaPrototype && Object.getOwnPropertyDescriptor(mediaPrototype, 'duration')?.get;
    const isLive = video => (nativeDuration ? nativeDuration.call(video) : video.duration) === Infinity;

    function sourceFor(video) {
        const id = video?.currentSrc;
        if (!id || video !== document.querySelector(playerSelector)) return;
        let source = sources.get(video);
        if (source?.id !== id) {
            clearRetry();
            source = { id, done: false };
            sources.set(video, source);
        }
        return source;
    }

    function stop({ target }) {
        const source = sourceFor(target);
        if (source) source.done = true;
    }

    function releaseRate() {
        if (recovery?.ownsRate && recovery.video.playbackRate === RECOVERY_RATE) recovery.video.playbackRate = 1;
        if (recovery) recovery.ownsRate = false;
    }

    function cancel({ target }) {
        const source = sources.get(target);
        if (source?.started) {
            source.followLive = false;
            source.waitingAt = undefined;
        }
        if (recovery?.video === target) {
            releaseRate();
            recovery = undefined;
        }
    }

    function waiting({ target: video }) {
        const source = sources.get(video);
        if (!source?.followLive || video.seeking || video.paused || !isServing() ||
            source !== sourceFor(video) || document.hidden) return;
        source.waitingAt ??= performance.now();
        // Once split refills have started, use the measured interruption
        // instead of treating the refill after a stall as startup delay.
        if (source.measureUntil !== undefined) source.measureRefills = false;
        if (recovery?.video === video) {
            releaseRate();
            return;
        }
        if (video.playbackRate !== 1) return;
        releaseRate();
        recovery = { video, source, at: performance.now(), time: video.currentTime, surplus: 0 };
    }

    // Recover only the time lost while waiting or opening. Compare wall and
    // media time so any catch-up already done by the player also counts.
    function recover({ target: video }) {
        const source = sources.get(video);
        if (recovery?.video !== video && !(source?.followLive && source.measureRefills)) return;
        if (recovery && recovery.source !== source) {
            releaseRate();
            recovery = undefined;
            return;
        }
        const now = performance.now();
        const ownsRate = recovery?.ownsRate;
        if (source !== sourceFor(video) || !isServing() || getTarget() !== source.target ||
            video.paused || video.seeking || video.ended || document.hidden || !isLive(video) ||
            (ownsRate ? video.playbackRate !== RECOVERY_RATE : video.playbackRate !== 1)) {
            source.measureRefills = false;
            releaseRate();
            recovery = undefined;
            return;
        }
        const b = video.buffered;
        const i = b.length - 1;
        const ahead = i >= 0 && b.start(i) <= video.currentTime ? b.end(i) - video.currentTime : 0;
        // Whole-segment starts and late bursts can add delay before
        // early delivery settles. Count a stall during opening only once.
        if (source.measureRefills && isSplit() && video.readyState >= 3) {
            source.measureUntil ??= now + REFILL_SAMPLE_MS;
            if (now > source.measureUntil) source.measureRefills = false;
            else if (ahead >= RECOVERY_START_SECS) {
                recovery ??= { video, source, at: now, time: video.currentTime, surplus: 0 };
                const drift = (now - recovery.at) / 1000 - (video.currentTime - recovery.time);
                recovery.surplus = Math.max(recovery.surplus, ahead - SPLIT_RESERVE_SECS - drift);
            }
        }
        if (!recovery) return;
        const elapsed = (now - recovery.at) / 1000;
        const lost = recovery.surplus + elapsed - (video.currentTime - recovery.time);
        if (elapsed > RECOVERY_LIMIT_SECS || (video.readyState >= 3 && lost < (ownsRate ? 0.12 : 0.25))) {
            releaseRate();
            recovery = undefined;
            return;
        }
        // A handoff can temporarily withdraw early delivery. Preserve the
        // measured delay but never drain the buffer during that transition.
        if (!isSplit() || video.readyState < 3 || ahead < RECOVERY_FLOOR_SECS) releaseRate();
        else if (!ownsRate && ahead >= RECOVERY_START_SECS) {
            video.playbackRate = RECOVERY_RATE;
            recovery.ownsRate = true;
        }
    }

    function prepare({ target: video }) {
        const source = sourceFor(video);
        if (!source || source.done) return;
        source.done = true;
        if (!isServing() || video.paused || video.played.length || !isLive(video)) return;
        const target = getTarget();
        if (!Number.isFinite(target) || target <= 0) return;
        const buffer = video.buffered;
        const last = buffer.length - 1;
        if (last < 0) return;
        const end = buffer.end(last);
        const ahead = end - video.currentTime;
        const duration = getSegmentDuration();
        const partial = duration && isSplit() && target <= 2;
        let reserve = duration ? duration + EARLY_MARGIN_SECS : PUBLISHED_RESERVE_SECS;
        if (!partial && duration > 3) {
            // A four-second stream without hints cannot reload in 2.2 s.
            // Stay inside the first buffered range and preserve larger targets.
            if (end - buffer.start(last) < 3) return;
            reserve = target <= 2 ? Math.min(reserve, end - buffer.start(last) - 0.04) : PUBLISHED_RESERVE_SECS;
        }
        const position = end - (partial ? SPLIT_RESERVE_SECS : Math.max(target, reserve));
        const movement = video.currentTime - position;
        // Only adjust the host's automatic initial placement, before playback.
        // Leave user-selected positions and the host's larger cushions alone.
        if (Math.min(video.currentTime, position) <= buffer.start(last) ||
            Math.abs(ahead - target) > INITIAL_SEEK_TOLERANCE_SECS ||
            (partial ? Math.abs(movement) : movement) < 0.05) return;
        try {
            video.currentTime = position;
            if (target <= 2) {
                source.target = target;
                source.measureRefills = true;
            }
        }
        catch { log('Could not set the initial live buffer'); }
    }

    // Linux CEF can inherit the outgoing player's pause when StreamNook
    // rebuilds the player. Let the normal three-second gate run first.
    // Only the Linux solo relay supplies a channel. Never resume a player
    // that has already played or received viewer input on this source.
    function checkStartup({ target: video }) {
        const channel = getChannel();
        if (!channel || !isServing() || !video.paused || video !== document.querySelector(playerSelector) || !isLive(video)) return;
        const source = sourceFor(video);
        if (!source || source.done || source.started || source.retried || video.played.length) return;
        if (pausedChannel && channel !== pausedChannel) pausedChannel = undefined;
        if (pausedChannel === channel || retryTimer !== undefined) return;
        const eligible = () => !disposed && isServing() && getChannel() === channel && sourceFor(video) === source &&
            !source.done && !source.started && !video.played.length && video.paused && !video.seeking &&
            !video.ended && !video.error && !document.hidden && video.readyState >= 2 && isLive(video) &&
            video.buffered.length && video.buffered.end(video.buffered.length - 1) - video.buffered.start(0) >= 3;
        if (!eligible()) return;
        retryTimer = setTimeout(async () => {
            retryTimer = undefined;
            if (!eligible()) return;
            source.retried = true;
            try {
                // StreamNook deliberately opens the broadcaster's own channel
                // in chat-only mode. Leave it alone if identity is unknown.
                const user = await window.__TAURI_INTERNALS__.invoke('get_user_info');
                if (!user?.login || user.login.toLowerCase() === channel || !eligible()) return;
                await video.play();
                log('Resumed a paused Linux live start');
            } catch { /* Leave the native play control available. */ }
        }, 450);
    }

    function onUserInput(event) {
        if (!event.isTrusted || (event.type === 'pointerdown' && !event.target?.closest?.(PLAYER_CONTAINER)) ||
            (event.type === 'keydown' && event.target?.closest?.('input,textarea,[contenteditable="true"]'))) return;
        const video = document.querySelector(playerSelector);
        const source = sourceFor(video);
        if (source) source.inputAt = performance.now();
        stop({ target: video });
    }
    const listeners = {
        canplay: checkStartup,
        seeked: checkStartup,
        progress: checkStartup,
        play: event => {
            if (sourceFor(event.target)) {
                clearRetry();
                pausedChannel = undefined;
            }
            prepare(event);
        },
        playing: event => {
            const video = event.target;
            const source = sourceFor(video);
            if (!source) return;
            if (source.started) {
                if (source.waitingAt !== undefined) {
                    const seconds = (performance.now() - source.waitingAt) / 1000;
                    source.waitingAt = undefined;
                    if (seconds >= 0.25) log('Playback resumed after ' + seconds.toFixed(2) + 's with ' +
                        (isSplit() ? 'split' : 'whole-segment') + ' delivery');
                }
                return recover(event);
            }
            source.done = true;
            source.started = true;
            if (!isServing() || !isLive(video) || !video.buffered.length) return;
            source.followLive = !!source.target;
            const ahead = video.buffered.end(video.buffered.length - 1) - video.currentTime;
            // A burst can land just after the first frame as well as before it.
            if (source.followLive && isSplit()) recover(event);
            log('Live playback started with ' + ahead.toFixed(2) + 's buffered ahead');
        },
        pause: event => {
            const source = sourceFor(event.target);
            if (source && performance.now() - source.inputAt < 1000) pausedChannel = getChannel();
            stop(event);
            cancel(event);
        },
        seeking: cancel,
        emptied: cancel,
        ended: cancel,
        waiting,
        timeupdate: recover,
        pointerdown: onUserInput,
        keydown: onUserInput,
    };
    for (const [event, handler] of Object.entries(listeners)) document.addEventListener(event, handler, true);
    return {
        dispose() {
            disposed = true;
            clearRetry();
            releaseRate();
            recovery = undefined;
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
    let startupChannel;
    let autoplay = false;
    let segmentDuration = 0;
    let split = false;
    let startupDiagnostics = false;
    const isServing = () => state.serving && state.provider === api.pluginId && state.runtime === 'on';
    const notice = mountResolutionNotice(isServing);
    const stalled = monitorHandoff();
    const startup = mountLiveStart(isServing, () => startupTarget, message => {
        if (startupDiagnostics) {
            void window.__TAURI_INTERNALS__.invoke('log_frontend_diag', { message: '[CleanFeed] ' + message }).catch(() => {});
        }
    }, () => segmentDuration, () => split, () => autoplay ? startupChannel : null);
    const latency = watchPlayerLatency(api, (target, startsAtLive, diagnostics) => {
        autoplay = startsAtLive;
        startupTarget = startsAtLive ? target : null;
        startupDiagnostics = diagnostics;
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
            startupChannel = serving ? payload.value.channel : null;
            const duration = payload.value?.earlyDuration ?? payload.value?.wholeDuration;
            segmentDuration = serving && Number.isFinite(duration) && duration >= 0.9 &&
                (duration <= 2.1 || (duration >= 3.95 && duration <= 4.2)) ? duration : 0;
            split = serving && payload.value?.split === true;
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
            description: 'Show CleanFeed at the left edge of the player’s top-right controls.',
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
