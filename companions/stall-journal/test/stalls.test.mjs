// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

function setup(t) {
    const listeners = new Map();
    const video = { readyState: 0 };
    let now = 0, panel;
    t.mock.method(performance, 'now', () => now);
    const players = [video];
    globalThis.document = {
        querySelectorAll: () => players,
        addEventListener(name, fn, capture) {
            if (name !== 'visibilitychange') assert.equal(capture, true);
            listeners.set(name, fn);
        },
        removeEventListener(name, fn) {
            assert.equal(listeners.get(name), fn);
            listeners.delete(name);
        },
    };
    const dispose = activate({
        libs: { react: { createElement: (_, props, ...children) => ({ props, children }),
            useSyncExternalStore: (_, snapshot) => snapshot() } },
        settings: { registerPanel(fn) { panel = fn; } }, components: {},
    });
    t.after(() => {
        dispose();
        delete globalThis.document;
        assert.equal(listeners.size, 0);
    });
    return { players, panel, emit(type, delta = 0) {
        now += delta;
        listeners.get(type)({ type, target: players[0] });
    } };
}

test('excludes startup, short waits and duplicate signals, keeps a bounded journal', t => {
    const { emit, panel } = setup(t);
    emit('waiting');
    emit('playing', 4500);
    emit('waiting');
    emit('playing', 1999);
    assert.equal(panel().props.label, 'No recovered stalls');
    for (let i = 0; i < 10; i++) {
        emit('waiting');
        emit('waiting', 1300);
        emit('playing', 700);
        emit('playing');
    }
    const [header, list] = panel().children;
    assert.equal(header.props.label, '16.0 s waiting · 2.0 s longest');
    assert.equal(list.children.length, 8);
    header.children[0].props.onClick();
    assert.equal(panel().props.label, 'No recovered stalls');
});

test('pause, seek, hidden window, channel change or second player cancel a pending wait', t => {
    const { emit, players, panel } = setup(t);
    for (const type of ['pause', 'seeking', 'emptied', 'loadstart', 'error', 'ended']) {
        emit('playing');
        emit('waiting');
        emit(type, 3000);
        emit('playing');
    }
    emit('waiting');
    document.hidden = true;
    emit('visibilitychange');
    document.hidden = false;
    emit('playing', 9000);
    emit('waiting');
    players[0] = {};
    emit('playing', 4000);
    emit('waiting');
    players.push({});
    emit('playing', 3000);
    assert.equal(panel().props.label, 'No recovered stalls');
});
