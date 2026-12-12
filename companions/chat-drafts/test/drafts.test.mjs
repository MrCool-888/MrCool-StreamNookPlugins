// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

function host(t, stored, blocked = false) {
    let panel, items, feedback, open = true;
    const inserted = [];
    globalThis.window = new EventTarget();
    const local = {
        getItem: () => stored, removeItem() { stored = null; },
        setItem(_, value) { if (blocked) throw Error('Unavailable'); stored = value; },
    };
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local });
    t.after(() => {
        delete globalThis.window;
        if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
        else delete globalThis.localStorage;
    });
    const dispose = activate({
        libs: { react: { createElement: (_, props, child) => ({ props, child }),
            useSyncExternalStore: (_, read) => read() } },
        ui: { registerOverlay({ Component }) { feedback = Component; } },
        components: {}, settings: { registerPanel(fn) { panel = fn; } },
        commands: { registerPaletteItems(fn) { items = fn; } },
        chat: { insertText(text) { if (open) inserted.push(text); return open; } },
    });
    return { items, inserted, dispose, feedback, closeChat() { open = false; }, save: list => panel().child.props.onChange(list), stored: () => stored };
}

test('only an explicit selection inserts text, and deleted drafts cannot be inserted', t => {
    const app = host(t, 'broken');
    app.save(['good game', 'great play']);
    assert.deepEqual(JSON.parse(app.stored()).map(row => row.text), ['good game', 'great play']);
    const row = app.items()[1];
    assert.deepEqual(app.inserted, []);
    row.run();
    app.save([]);
    row.run();
    assert.deepEqual(app.inserted, ['great play']);
    assert.equal(app.stored(), null);
    app.dispose();
});

test('rejects invalid phrases and tolerates blocked storage', t => {
    const app = host(t, JSON.stringify([{ id: crypto.randomUUID(), text: 'hello' }, 123, null, {}]), true);
    for (const list of [[''], ['z'.repeat(201)], ['a\nb'], Array(13).fill('a')]) app.save(list);
    assert.equal(app.items().length, 1);
    app.save(['replacement']);
    app.items()[0].run();
    assert.deepEqual(app.inserted, ['replacement']);
    app.dispose();
    assert.deepEqual(app.items(), []);
});

test('recent IDs survive deletions without exposing text and missing chat gives feedback', t => {
    const app = host(t, null);
    app.save(['first', 'second']);
    const [first, second] = app.items();
    app.save(['second']);
    assert.equal(app.items()[0].id, second.id);
    assert.ok(!second.id.includes('second'));
    assert.notEqual(first.id, second.id);
    app.closeChat();
    second.run();
    assert.match(app.feedback().child, /Open a chat/);
    assert.deepEqual(app.inserted, []);
    app.dispose();
});
