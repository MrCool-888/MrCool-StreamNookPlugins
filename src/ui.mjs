// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdStatus';
const STATUS_SLOT = 'cleanfeed.ad-status';
const PLAYBACK_SLOT = 'cleanfeed.playback';
const STATUS_TIMEOUT_MS = 8000;
const TOGGLE_LABEL = 'Show ad status';
const PLAYER_CONTAINER = '.video-player-container';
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

export function activate(api) {
    const { createElement: h, useEffect, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, Toggle } = api.components;
    const subscribers = new Set();
    let state = { enabled: readPreference(), adSession: null, serving: false, runtime: 'starting', provider: null };
    let adExpiration, playbackExpiration;
    let disposed = false;
    let refreshId = 0;
    const isServing = () => state.serving && state.provider === api.pluginId && state.runtime === 'on';
    const notice = mountResolutionNotice(isServing);

    function update(changes) {
        if (Object.keys(changes).every(key => changes[key] === state[key])) return;
        const wasServing = isServing();
        state = { ...state, ...changes };
        if (wasServing !== isServing()) notice.refresh();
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
            else onReady?.();
        }).catch(error => api.log.warn('Could not subscribe to ' + event, error));
    }
    listen('plugin://state-changed', refreshRuntime, refreshRuntime);
    listen('plugin://status', payload => {
        if (payload?.plugin_id !== api.pluginId) return;
        if (payload.slot === PLAYBACK_SLOT) {
            window.clearTimeout(playbackExpiration);
            const serving = payload.value?.serving === true;
            update({ serving });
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
        notice.dispose();
        window.clearTimeout(adExpiration);
        window.clearTimeout(playbackExpiration);
        window.removeEventListener('storage', onStorage);
    };
}
