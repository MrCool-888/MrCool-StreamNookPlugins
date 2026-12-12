// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

function mount(t, { timer = false, registration = Promise.resolve(() => {}) } = {}) {
    const timers = t.mock.timers;
    timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    t.mock.method(performance, 'now', () => Date.now());
    const players = [];
    const preference = new Map([['streamnook.cleanfeedNotices.keepTimer', String(timer)]]);
    const storage = new EventTarget();
    function player() {
        return { appendChild(node) {
            this.badge = node;
            node.remove = () => { this.badge = undefined; };
        } };
    }
    const surface = player();
    players.push(surface);
    const document = {
        querySelectorAll(selector) {
            assert.equal(selector, '.video-player-container');
            return players;
        },
        createElement: () => ({
            style: {}, setAttribute(name, value) { this[name] = value; },
            append(...children) { this.children = children; },
        }),
    };
    const localStorage = {
        getItem: key => preference.get(key),
        setItem: (key, value) => preference.set(key, value),
    };
    for (const [name, value] of Object.entries({ document, window: storage, localStorage })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        t.after(() => {
            if (previous) Object.defineProperty(globalThis, name, previous);
            else delete globalThis[name];
        });
    }
    let handler, panel;
    const dispose = activate({
        libs: { react: {
            createElement: (type, props, child) => ({ type, props, child }),
            useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
        } },
        components: { SettingsRow() {}, Toggle() {} },
        settings: { registerPanel: component => { panel = component; } },
        events: { listen(name, callback) {
            assert.equal(name, 'plugin://status');
            handler = callback;
            return registration;
        } },
        log: { warn() {} },
    });
    const emit = (blocking, session = 1, fields) => handler({
        plugin_id: 'community.mrcool-888.cleanfeed', slot: 'cleanfeed.ad-status', value: { blocking, session }, ...fields,
    });
    return { surface, players, player, emit, timers, dispose, preference, panel, toggle: () => panel().child.props.onChange() };
}

test('one four-second notice per transition, even with repeated heartbeats', t => {
    const { surface, timers, emit } = mount(t);
    emit(true, 1, { plugin_id: 'other' });
    emit(true, 1, { slot: 'other' });
    for (const id of [0, -1, null, 1.5, '1']) emit(true, id);
    emit('false');
    emit(false);
    assert.equal(surface.badge, undefined);
    emit(true);
    const start = surface.badge;
    assert.equal(start.children[1].textContent, 'Ad break detected');
    assert.equal(start.style.pointerEvents, 'none');
    timers.tick(3000);
    emit(true);
    assert.equal(surface.badge, start);
    timers.tick(1000);
    assert.equal(surface.badge, undefined);
    emit(true);
    assert.equal(surface.badge, undefined);
    timers.tick(2000);
    emit(false);
    assert.equal(surface.badge.children[1].textContent, 'Break ended');
    assert.equal(surface.badge.children[2].textContent, '0:06');
    timers.tick(4000);
    assert.equal(surface.badge, undefined);
});

test('timer can be enabled mid-break and expires silently if reports stop', t => {
    const { surface, timers, emit, toggle, preference } = mount(t);
    emit(true);
    timers.tick(5200);
    emit(true);
    toggle();
    assert.equal(preference.get('streamnook.cleanfeedNotices.keepTimer'), 'true');
    assert.equal(surface.badge.children[2].textContent, '0:05');
    for (let i = 0; i < 11; i++) {
        timers.tick(5000);
        emit(true);
    }
    assert.equal(surface.badge.children[2].textContent, '1:00');
    timers.tick(8000);
    emit(false);
    assert.equal(surface.badge, undefined);
});

test('elapsed seconds advance between reports and stop on toggle or expiry', t => {
    const { surface, timers, emit, toggle } = mount(t, { timer: true });
    emit(true);
    timers.tick(2300);
    assert.equal(surface.badge.children[2].textContent, '0:02');
    emit(true);
    timers.tick(700);
    assert.equal(surface.badge.children[2].textContent, '0:03');
    toggle();
    timers.tick(1000);
    assert.equal(surface.badge, undefined);
    toggle();
    assert.equal(surface.badge.children[2].textContent, '0:04');
    timers.tick(6300);
    assert.equal(surface.badge, undefined);
});

test('a switch, ambiguous player or delayed end cannot claim a break ended', t => {
    const { surface, timers, players, player, emit } = mount(t, { timer: true });
    emit(true);
    emit(false, 2);
    assert.equal(surface.badge, undefined);
    emit(true, 2);
    players.push(player());
    emit(true, 2);
    assert.equal(surface.badge, undefined);
    assert.equal(players[1].badge, undefined);
    players.shift();
    emit(true, 3);
    timers.setTime(21000);
    emit(false, 3);
    assert.equal(players[0].badge, undefined);
});

test('disposal removes the badge and ignores callbacks delivered after unload', async t => {
    let resolve;
    const registration = new Promise(done => { resolve = done; });
    const { surface, emit, dispose } = mount(t, { registration });
    emit(true);
    dispose();
    let removed = false;
    resolve(() => { removed = true; });
    await registration;
    emit(true);
    assert.equal(removed, true);
    assert.equal(surface.badge, undefined);
});

test('settings report a missing status subscription', async t => {
    const { panel } = mount(t, { registration: Promise.reject(new Error('Unavailable')) });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(panel().props.label, 'Status unavailable');
});
