// SPDX-License-Identifier: GPL-3.0-only
const EMPTY = 'Open a single video to see playback statistics.';

function bufferAhead(video) {
    try {
        const { buffered, currentTime } = video;
        if (!buffered || !Number.isFinite(currentTime)) return '—';
        // A later buffered island cannot keep playback going through a gap.
        for (let i = 0; i < buffered.length; i++) {
            const end = buffered.end(i);
            if (buffered.start(i) <= currentTime && currentTime < end) {
                return (end - currentTime).toFixed(1) + ' s';
            }
        }
        return '0.0 s';
    } catch { return '—'; }
}

function frames(video) {
    try {
        const { droppedVideoFrames: dropped, totalVideoFrames: total } = video.getVideoPlaybackQuality();
        if (Number.isSafeInteger(dropped) && Number.isSafeInteger(total) && dropped >= 0 && dropped <= total) {
            return dropped + ' / ' + total;
        }
    } catch { /* This player does not expose frame counts. */ }
    return '—';
}

function describe(video) {
    const { videoWidth, videoHeight } = video;
    const resolution = videoWidth && videoHeight ? videoWidth + ' × ' + videoHeight : '—';
    return resolution + ' · ' + bufferAhead(video) + ' buffered · ' + frames(video) + ' dropped';
}

function mountReadout(player) {
    const node = document.createElement('div');
    Object.assign(node.style, {
        position: 'absolute', top: '60px', right: '12px', zIndex: '35', pointerEvents: 'none',
        padding: '6px 10px', borderRadius: '8px', background: 'rgba(18,19,25,.90)', color: '#fafafa',
        fontSize: '12px', fontWeight: '500', fontVariantNumeric: 'tabular-nums', lineHeight: '1.5',
        maxWidth: 'calc(100% - 24px)', boxSizing: 'border-box', border: '1px solid #ffffff26',
    });
    player.appendChild(node);
    return node;
}

export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, Toggle } = api.components;
    const subscribers = new Set();
    let enabled = false;
    let disposed = false;
    let state = { enabled, summary: EMPTY };
    let readout, interval;

    function sample() {
        if (disposed || document.hidden) return;
        const players = document.querySelectorAll('.video-player-container');
        const player = players.length === 1 ? players[0] : null;
        const video = player?.querySelector('video');
        // Plyr makes its own root fullscreen. A sibling of that root would disappear.
        const mount = video?.closest?.('.plyr') ?? player;
        const summary = video ? describe(video) : EMPTY;
        if (readout && (!video || !enabled || readout.parentElement !== mount)) {
            readout.remove();
            readout = undefined;
        }
        if (enabled && video) {
            readout ??= mountReadout(mount);
            if (readout.textContent !== summary) readout.textContent = summary;
        }
        if (enabled === state.enabled && summary === state.summary) return;
        state = { enabled, summary };
        for (const refresh of subscribers) refresh();
    }

    function sync() {
        clearInterval(interval);
        if (disposed || document.hidden || !(enabled || subscribers.size)) {
            readout?.remove();
            readout = undefined;
            return;
        }
        sample();
        interval = setInterval(sample, 1000);
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        sync();
        return () => {
            subscribers.delete(refresh);
            sync();
        };
    }
    function toggle() {
        if (disposed) return;
        enabled = !enabled;
        sync();
    }

    api.commands.registerPaletteItems(() => [{
        id: 'community.sdrifter.playback-health.toggle',
        title: enabled ? 'Hide playback health' : 'Show playback health',
        subtitle: 'Resolution, buffer and dropped frames',
        keywords: 'video quality performance stats',
        run: toggle,
    }]);
    api.settings.registerPanel(function PlaybackHealth() {
        const snapshot = useSyncExternalStore(subscribe, () => state);
        const label = 'Show playback health in the player';
        return h(SettingsRow, { label, description: snapshot.summary },
            h(Toggle, { enabled: snapshot.enabled, ariaLabel: label, onChange: toggle }));
    });

    document.addEventListener('visibilitychange', sync);
    return () => {
        disposed = true;
        document.removeEventListener('visibilitychange', sync);
        subscribers.clear();
        sync();
    };
}
