// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

function mount(t, initial) {
    const timers = t.mock.timers;
    timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 0 });
    t.mock.method(performance, 'now', () => Date.now());
    let panel, saved = initial, notice, reads = 0;
    const video = { currentTime: 0, readyState: 4, playbackRate: 1 };
    const player = {
        querySelector(selector) {
            assert.equal(selector, 'video');
            return video;
        },
        appendChild(node) {
            node.parentElement = this;
            notice = node;
        },
    };
    const players = [player];
    const document = Object.assign(new EventTarget(), {
        querySelectorAll(selector) {
            assert.equal(selector, '.video-player-container');
            reads++;
            return players;
        },
        createElement: () => ({ style: {}, setAttribute() {}, remove() { notice = undefined; } }),
    });
    const localStorage = {
        getItem: () => saved,
        setItem(key, value) {
            assert.equal(key, 'streamnook.watchReminder.minutes');
            saved = value;
        },
    };
    const window = new EventTarget();
    for (const [key, value] of Object.entries({ document, window, localStorage })) {
        const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { value, configurable: true });
        t.after(() => {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        });
    }
    const dispose = activate({
        libs: { react: {
            createElement: (type, props, ...children) => ({ props, children }),
            useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
        } },
        components: { Select() {}, SettingsRow() {} },
        settings: { registerPanel: component => { panel = component; } },
    });
    function advance(seconds, step = video.playbackRate) {
        for (let i = 0; i < seconds; i++) {
            video.currentTime += step;
            timers.tick(1000);
        }
    }
    return {
        video, players, document, window, advance, dispose,
        select: value => panel().children[0].children[0].props.onChange(value),
        remaining: () => panel().children[1]?.props?.label,
        reset: () => panel().children[1].children[0].props.onClick(),
        notice: () => notice, saved: () => saved, reads: () => reads,
    };
}

test('off by default, only saves an allowed interval, and never samples while off', t => {
    const app = mount(t, 'invalid');
    app.select('1');
    app.advance(3);
    assert.equal(app.reads(), 0);
    app.select('15');
    app.advance(1);
    assert.equal(app.saved(), '15');
    assert.match(app.remaining(), /^14:59 /);
    app.reset();
    assert.match(app.remaining(), /^15:00 /);
    app.select('0');
    const reads = app.reads();
    app.advance(30);
    assert.equal(app.reads(), reads);
    assert.equal(app.remaining(), undefined);
});

test('counts viewing time at different speeds, skipping stalls, seeks and inactive players', t => {
    const app = mount(t, '5');
    app.video.playbackRate = 2;
    app.advance(10);
    app.advance(5, 0);
    app.advance(1, 600);
    app.advance(1, -90);
    app.video.paused = true;
    app.advance(3);
    app.video.paused = false;
    app.video.readyState = 2;
    app.advance(5);
    app.video.readyState = 4;
    app.players.push({});
    app.advance(3);
    app.players.pop();
    const player = app.players.pop();
    app.advance(5);
    app.players.push(player);
    app.advance(1);
    assert.match(app.remaining(), /^4:50 /);
    app.document.hidden = true;
    app.document.dispatchEvent(new Event('visibilitychange'));
    app.advance(300);
    assert.equal(app.notice(), undefined);
    app.document.hidden = false;
    app.document.dispatchEvent(new Event('visibilitychange'));
    app.video.playbackRate = 0.5;
    app.advance(2);
    assert.match(app.remaining(), /^4:48 /);
});

test('uses the fullscreen Plyr surface and clears a notice if that surface changes', t => {
    const app = mount(t, '5');
    const surface = { appendChild: app.players[0].appendChild };
    app.video.closest = selector => {
        assert.equal(selector, '.plyr');
        return surface;
    };
    app.advance(300);
    assert.equal(app.notice().parentElement, surface);
    app.advance(1);
    assert.ok(app.notice());
    app.video.closest = () => null;
    app.advance(1);
    assert.equal(app.notice(), undefined);
    app.advance(298);
    assert.equal(app.notice().parentElement, app.players[0]);
    app.dispose();
});

test('a quiet six-second reminder repeats and unloading clears timers and listeners', t => {
    const app = mount(t, '5');
    app.advance(299);
    assert.equal(app.notice(), undefined);
    app.advance(1);
    assert.match(app.notice().textContent, /5 minutes watched/);
    assert.equal(app.notice().style.pointerEvents, 'none');
    assert.equal(app.notice().style.left, '12px');
    assert.match(app.remaining(), /^5:00 /);
    app.advance(5);
    assert.ok(app.notice());
    app.advance(1);
    assert.equal(app.notice(), undefined);
    app.advance(294);
    assert.ok(app.notice());
    app.dispose();
    assert.equal(app.notice(), undefined);
    const reads = app.reads();
    app.document.dispatchEvent(new Event('visibilitychange'));
    app.window.dispatchEvent(Object.assign(new Event('storage'), { key: null }));
    app.advance(10);
    assert.equal(app.reads(), reads);
});
