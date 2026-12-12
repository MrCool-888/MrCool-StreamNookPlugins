// SPDX-License-Identifier: GPL-3.0-only
const SOURCE = 'community.mrcool-888.cleanfeed';
const PREFERENCE = 'streamnook.cleanfeedNotices.keepTimer';
const NOTICE_MS = 4000;
const STALE_MS = 8000; // Same heartbeat grace period as CleanFeed's player badge.

function readPreference() {
    try { return localStorage.getItem(PREFERENCE) === 'true'; }
    catch { return false; }
}

function elapsed(ms) {
    const seconds = Math.floor(ms / 1000);
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

// Attach to the same single-player surface as CleanFeed, away from the top controls.
function createNotice(player, label, finished) {
    const node = document.createElement('div');
    node.setAttribute('role', 'status');
    node.setAttribute('aria-label', 'CleanFeed');
    Object.assign(node.style, {
        position: 'absolute', bottom: 'max(16%, 64px)', left: '50%', transform: 'translateX(-50%)',
        zIndex: '45', maxWidth: 'calc(100% - 24px)', boxSizing: 'border-box',
        pointerEvents: 'none', display: 'flex', alignItems: 'center', gap: '8px',
        color: '#fafafa', background: 'rgba(18, 19, 25, .93)', border: '1px solid #ffffff26',
        borderRadius: '18px', padding: '7px 13px', fontSize: '12px', fontWeight: '600',
        boxShadow: '0 3px 12px #0003',
    });
    const dot = document.createElement('span');
    Object.assign(dot.style, {
        width: '7px', height: '7px', flexShrink: '0', borderRadius: '50%',
        background: finished ? '#6ce5b1' : '#ffd070',
    });
    const message = document.createElement('span');
    message.textContent = label;
    const time = document.createElement('span');
    time.style.fontVariantNumeric = 'tabular-nums';
    time.style.color = '#ceced8';
    // Avoid announcing the clock again on every heartbeat.
    time.setAttribute('aria-hidden', 'true');
    node.append(dot, message, time);
    player.appendChild(node);
    return { node, time };
}

export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, Toggle } = api.components;
    const subscribers = new Set();
    let keepTimer = readPreference();
    let active, notice, displayTimer, expiry;
    let disposed = false;
    let unavailable = false;

    function hide() {
        clearTimeout(displayTimer);
        notice?.node.remove();
        notice = undefined;
    }

    function reset() {
        clearTimeout(expiry);
        active = undefined;
        hide();
    }

    function showActive(now) {
        if (!active) return;
        if (now - active.last >= STALE_MS || active.player.isConnected === false) return reset();
        const age = now - active.start;
        if (!keepTimer && age >= NOTICE_MS) return hide();
        notice ??= createNotice(active.player, 'Ad break detected', false);
        notice.time.hidden = !keepTimer;
        notice.time.textContent = keepTimer ? elapsed(age) : '';
        clearTimeout(displayTimer);
        // Playlist reports can arrive several seconds apart. Tick on second boundaries.
        displayTimer = keepTimer
            ? setTimeout(() => showActive(performance.now()), Math.ceil(1000 - age % 1000))
            : setTimeout(hide, Math.ceil(NOTICE_MS - age));
    }

    function onStatus(payload) {
        if (disposed || payload?.plugin_id !== SOURCE || payload.slot !== 'cleanfeed.ad-status') return;
        const { session, blocking } = payload.value ?? {};
        if (!Number.isSafeInteger(session) || session <= 0 || typeof blocking !== 'boolean') return;
        const players = document.querySelectorAll('.video-player-container');
        if (players.length !== 1) return reset();
        const player = players[0];
        const now = performance.now();

        // A channel switch may first send "false" with the next session's id.
        // A missing heartbeat is also not proof of a completed break.
        if (active && (active.session !== session || active.player !== player || now - active.last >= STALE_MS)) {
            reset();
        }
        if (!blocking) {
            if (!active) return;
            const duration = elapsed(now - active.start);
            reset();
            notice = createNotice(player, 'Break ended', true);
            notice.time.textContent = duration;
            displayTimer = setTimeout(hide, NOTICE_MS);
            return;
        }

        if (!active) {
            hide();
            active = { session, player, start: now };
        }
        active.last = now;
        clearTimeout(expiry);
        expiry = setTimeout(reset, STALE_MS);
        showActive(now);
    }

    function update(enabled) {
        if (enabled === keepTimer) return;
        keepTimer = enabled;
        if (active) showActive(performance.now());
        for (const refresh of subscribers) refresh();
    }
    function onStorage(event) {
        if (event.key === PREFERENCE || event.key === null) update(readPreference());
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    api.settings.registerPanel(function BreakNoticesSettings() {
        const enabled = useSyncExternalStore(subscribe, () => unavailable ? null : keepTimer);
        if (enabled === null) return h(SettingsRow, {
            label: 'Status unavailable', description: 'Re-enable Break Notices to try again.',
        });
        const label = 'Keep the timer visible';
        return h(SettingsRow, { label, description: 'Show elapsed time throughout a detected break instead of a four-second notice.' },
            h(Toggle, { enabled, ariaLabel: label, onChange() {
                try { localStorage.setItem(PREFERENCE, String(!enabled)); }
                catch { /* Still apply the setting in this window. */ }
                update(!enabled);
            } }));
    });

    window.addEventListener('storage', onStorage);
    api.events.listen('plugin://status', onStatus).then(unlisten => {
        // The host disposes registered listeners unless activation finished too late.
        if (disposed) unlisten();
    }).catch(error => {
        if (disposed) return;
        api.log.warn('Could not subscribe to CleanFeed status', error);
        unavailable = true;
        for (const refresh of subscribers) refresh();
    });
    return () => {
        disposed = true;
        reset();
        window.removeEventListener('storage', onStorage);
        subscribers.clear();
    };
}
