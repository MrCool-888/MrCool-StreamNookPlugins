// SPDX-License-Identifier: GPL-3.0-only
const KEY = 'streamnook.watchReminder.minutes';
const options = [0, 5, 15, 30, 45, 60, 90].map(minutes => ({
    value: String(minutes), label: minutes ? minutes + ' min' : 'Off',
}));

function preference() {
    try {
        const value = localStorage.getItem(KEY);
        if (options.some(option => option.value === value)) return Number(value);
    } catch { /* Start disabled when preferences are unavailable. */ }
    return 0;
}

function playing() {
    if (document.hidden) return;
    const players = document.querySelectorAll('.video-player-container');
    if (players.length !== 1) return;
    const player = players[0];
    const video = player.querySelector('video');
    if (!video || video.paused || video.ended || video.seeking || video.error || video.readyState < 3) return;
    const mount = video.closest?.('.plyr') ?? player;
    return { mount, video, position: video.currentTime, time: performance.now() };
}

// Count real viewing time. A stalled media clock, a seek or a suspended window
// must not advance the reminder, even if the video still claims to be playing.
function watched(previous, current) {
    if (!previous || !current || previous.video !== current.video) return 0;
    const wall = current.time - previous.time;
    const media = (current.position - previous.position) * 1000 / current.video.playbackRate;
    if (!(wall > 0 && wall <= 2500 && media > 0 && media <= wall + 1500)) return 0;
    return Math.min(wall, media);
}

export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, Select, KitButton = 'button' } = api.components;
    const subscribers = new Set();
    let state = { minutes: preference(), elapsed: 0 };
    let previous, timer, notice, expiry;

    function publish(next) {
        state = next;
        for (const refresh of subscribers) refresh();
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    function hide() {
        clearTimeout(expiry);
        notice?.remove();
        notice = undefined;
    }
    function remind(mount) {
        hide();
        notice = document.createElement('div');
        notice.setAttribute('role', 'status');
        Object.assign(notice.style, {
            position: 'absolute', top: '40%', left: '12px', zIndex: '45', pointerEvents: 'none',
            maxWidth: 'calc(100% - 24px)', boxSizing: 'border-box', padding: '9px 13px',
            background: 'rgba(18, 19, 25, .93)', color: '#fafafa', borderRadius: '9px',
            borderLeft: '3px solid #6ce5b1', fontSize: '13px', fontWeight: '600',
        });
        notice.textContent = state.minutes + ' minutes watched · Time for a stretch?';
        mount.appendChild(notice);
        expiry = setTimeout(hide, 6000);
    }
    function tick() {
        const current = playing();
        const delta = watched(previous, current);
        previous = current;
        if (notice && notice.parentElement !== current?.mount) hide();
        if (!delta) return;
        const limit = state.minutes * 60000;
        const elapsed = state.elapsed + delta;
        if (elapsed >= limit) remind(current.mount);
        publish({ ...state, elapsed: elapsed % limit });
    }
    function configure(minutes) {
        clearInterval(timer);
        hide();
        publish({ minutes, elapsed: 0 });
        previous = minutes ? playing() : undefined;
        if (minutes) timer = setInterval(tick, 1000);
    }
    function select(value) {
        if (!options.some(option => option.value === value)) return;
        try { localStorage.setItem(KEY, value); }
        catch { /* The selection still works for this window. */ }
        configure(Number(value));
    }
    function onStorage(event) {
        if (event.key === KEY || event.key === null) configure(preference());
    }
    function onVisibility() {
        previous = state.minutes ? playing() : undefined;
        hide();
    }

    api.settings.registerPanel(function WatchReminder() {
        const { minutes, elapsed } = useSyncExternalStore(subscribe, () => state);
        const remaining = Math.ceil((minutes * 60000 - elapsed) / 1000);
        const time = Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0');
        return h('div', null,
            h(SettingsRow, {
                label: 'Stretch reminder',
                description: 'Counts active playback in one visible player. Changing the interval restarts the timer.',
            }, h(Select, { value: String(minutes), options, onChange: select })),
            minutes > 0 && h(SettingsRow, {
                label: time + ' until the next reminder',
                description: 'Only the interval is saved. Reminders never pause your stream.',
            }, h(KitButton, { onClick: () => configure(minutes) }, 'Reset timer')));
    });

    configure(state.minutes);
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
        clearInterval(timer);
        hide();
        window.removeEventListener('storage', onStorage);
        document.removeEventListener('visibilitychange', onVisibility);
        subscribers.clear();
    };
}
