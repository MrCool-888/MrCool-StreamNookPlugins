// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

function surface() {
    const video = {
        videoWidth: 1920, videoHeight: 1080, currentTime: 7,
        buffered: { length: 2, start: i => [2, 19][i], end: i => [10.5, 30][i] },
        getVideoPlaybackQuality: () => ({ droppedVideoFrames: 3, totalVideoFrames: 480 }),
    };
    return {
        video,
        querySelector(selector) {
            assert.equal(selector, 'video');
            return this.video;
        },
        appendChild(node) {
            assert.equal(this.badge, undefined);
            node.parentElement = this;
            node.remove = () => { this.badge = undefined; };
            this.badge = node;
        },
    };
}

function mount(t) {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const doc = new EventTarget();
    const players = [surface()];
    let scans = 0;
    doc.querySelectorAll = selector => {
        assert.equal(selector, '.video-player-container');
        scans++;
        return players;
    };
    doc.createElement = () => ({ style: {} });
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, 'document', previous);
        else delete globalThis.document;
    });

    let palette, panel, subscribe;
    const dispose = activate({
        libs: { react: {
            createElement: (type, props, child) => ({ type, props, child }),
            useSyncExternalStore(fn, snapshot) { subscribe = fn; return snapshot(); },
        } },
        components: { SettingsRow() {}, Toggle() {} },
        commands: { registerPaletteItems: fn => { palette = fn; } },
        settings: { registerPanel: fn => { panel = fn; } },
    });
    return {
        players, scans: () => scans, dispose, command: () => palette()[0],
        tick: () => t.mock.timers.tick(1000),
        setHidden(hidden) {
            doc.hidden = hidden;
            doc.dispatchEvent(new Event('visibilitychange'));
        },
        openSettings() {
            let row = panel();
            const close = subscribe(() => { row = panel(); });
            return { row: () => row, close };
        },
    };
}

test('samples only a visible panel or readout and shares the toggle across both', t => {
    const { players, openSettings, command, scans, tick } = mount(t);
    tick();
    assert.equal(scans(), 0);
    const { row, close } = openSettings();
    assert.equal(row().props.description, '1920 × 1080 · 3.5 s buffered · 3 / 480 dropped');
    assert.equal(players[0].badge, undefined);
    row().child.props.onChange();
    assert.equal(row().child.props.enabled, true);
    assert.equal(players[0].badge.style.pointerEvents, 'none');
    assert.equal(command().title, 'Hide playback health');
    close();
    players[0].video.currentTime = 14;
    tick();
    assert.match(players[0].badge.textContent, /0\.0 s buffered/);
    command().run();
    assert.equal(players[0].badge, undefined);
    const calls = scans();
    tick();
    assert.equal(scans(), calls);
});

test('switches players and suppresses ambiguous, missing and unavailable video data', t => {
    const { players, command, tick } = mount(t);
    const first = players[0];
    command().run();
    const replacement = surface();
    replacement.video = { videoWidth: 1280, videoHeight: 720 };
    players[0] = replacement;
    tick();
    assert.equal(first.badge, undefined);
    assert.equal(replacement.badge.textContent, '1280 × 720 · — buffered · — dropped');
    replacement.video = {
        get buffered() { throw new Error('Source changed'); },
        getVideoPlaybackQuality() { throw new Error('Unsupported'); },
    };
    tick();
    assert.equal(replacement.badge.textContent, '— · — buffered · — dropped');
    players.push(first);
    tick();
    assert.equal(replacement.badge, undefined);
    assert.equal(first.badge, undefined);
    players.shift();
    tick();
    assert.match(first.badge.textContent, /1920 × 1080/);
    first.video = null;
    tick();
    assert.equal(first.badge, undefined);
});

test('the readout moves into Plyr for fullscreen and falls back on teardown', t => {
    const { players, command, tick } = mount(t);
    const outer = players[0];
    const plyr = surface();
    command().run();
    assert.ok(outer.badge);
    outer.video.closest = selector => selector === '.plyr' ? plyr : null;
    tick();
    assert.equal(outer.badge, undefined);
    assert.ok(plyr.badge);
    outer.video.closest = () => null;
    tick();
    assert.equal(plyr.badge, undefined);
    assert.ok(outer.badge);
});

test('hiding the document pauses work and disposal prevents reactivation', t => {
    const { players, command, setHidden, scans, tick, dispose } = mount(t);
    command().run();
    setHidden(true);
    const paused = scans();
    tick();
    assert.equal(scans(), paused);
    assert.equal(players[0].badge, undefined);
    setHidden(false);
    assert.ok(players[0].badge);
    dispose();
    const stopped = scans();
    setHidden(false);
    command().run();
    tick();
    assert.equal(scans(), stopped);
    assert.equal(players[0].badge, undefined);
});
