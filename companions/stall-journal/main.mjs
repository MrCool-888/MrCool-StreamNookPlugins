// SPDX-License-Identifier: GPL-3.0-only
const LIMIT = 8;
const MIN_WAIT = 2000;
const EVENTS = ['playing', 'waiting', 'pause', 'seeking', 'ended', 'emptied', 'error', 'loadstart'];

function currentVideo() {
    if (document.hidden) return;
    const videos = document.querySelectorAll('.video-player-container video');
    if (videos.length === 1) return videos[0];
}

export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, KitButton = 'button' } = api.components;
    const subscribers = new Set();
    let rows = [];
    let waiting;
    let playing;

    function publish(next) {
        rows = next;
        for (const refresh of subscribers) refresh();
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    function reset() {
        waiting = playing = undefined;
    }
    function onVisibility() {
        reset();
        const video = currentVideo();
        if (video && !video.paused && !video.seeking && !video.ended && video.readyState >= 3) playing = video;
    }
    function onMedia({ type, target }) {
        const video = currentVideo();
        if (!video || video !== playing) reset();
        if (target !== video) return;
        if (video.paused || video.seeking || video.ended || video.error) return reset();
        if (type === 'playing') {
            if (waiting) {
                const ms = performance.now() - waiting.start;
                if (ms >= MIN_WAIT) publish([{ date: waiting.date, ms }, ...rows.slice(0, LIMIT - 1)]);
            }
            waiting = undefined;
            playing = video;
        } else if (type === 'waiting' && playing) {
            // Repeated waiting events during one gap must not restart the clock.
            waiting ??= { date: new Date(), start: performance.now() };
        } else {
            reset();
        }
    }

    // Media events do not bubble. Capture handles a replacement player without polling.
    onVisibility();
    for (const event of EVENTS) document.addEventListener(event, onMedia, true);
    document.addEventListener('visibilitychange', onVisibility);
    api.settings.registerPanel(function Journal() {
        const entries = useSyncExternalStore(subscribe, () => rows);
        if (!entries.length) return h(SettingsRow, {
            label: 'No recovered stalls',
            description: 'Records waits of at least two seconds after playback starts in a visible, single player.',
        });
        const seconds = ms => (ms / 1000).toFixed(1) + ' s';
        const total = entries.reduce((sum, item) => sum + item.ms, 0);
        const longest = Math.max(...entries.map(item => item.ms));
        return h('div', null,
            h(SettingsRow, {
                label: seconds(total) + ' waiting · ' + seconds(longest) + ' longest',
                description: 'Last eight recoveries in this window. Pauses and seeks are excluded.',
            }, h(KitButton, { onClick: () => publish([]) }, 'Clear journal')),
            h('ol', { style: { margin: 0, padding: '0 12px 8px', listStyle: 'none' } },
                ...entries.map(({ date, ms }, i) => h('li', { key: i,
                    style: { display: 'flex', alignItems: 'center', gap: '12px', fontSize: '12px',
                        fontVariantNumeric: 'tabular-nums', padding: '4px 0' } },
                    h('time', { dateTime: date.toISOString(), title: date.toLocaleString() }, date.toLocaleTimeString()),
                    h('div', { 'aria-hidden': true, style: { flex: 1, background: '#8883', borderRadius: '4px' } },
                        h('div', { style: { width: (100 * ms / longest) + '%', height: '5px',
                            background: 'var(--color-accent, #66dcc0)', borderRadius: '4px' } })),
                    h('span', null, seconds(ms))))));
    });
    return () => {
        for (const event of EVENTS) document.removeEventListener(event, onMedia, true);
        document.removeEventListener('visibilitychange', onVisibility);
        reset();
        subscribers.clear();
        rows = [];
    };
}
