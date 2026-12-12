// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

const START = new Date(2026, 11, 12, 23, 59, 59).getTime();

function mount(t, writeText) {
    const timers = t.mock.timers;
    timers.enable({ apis: ['Date', 'setTimeout'], now: START });
    let time = 0;
    t.mock.method(performance, 'now', () => time);
    const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    t.after(() => {
        if (previous) Object.defineProperty(navigator, 'clipboard', previous);
        else delete navigator.clipboard;
    });
    let palette, binding, panel, overlay, state;
    const dispose = activate({
        libs: { react: {
            createElement: (type, props, ...children) => ({ type, props, children }),
            useSyncExternalStore: (_subscribe, get) => get(),
            useState: () => [state, next => { state = next; }],
        } },
        components: { SettingsRow() {} },
        commands: {
            registerPaletteItems: provider => { palette = provider; },
            registerKeybinding: command => { binding = command; },
        },
        settings: { registerPanel: component => { panel = component; } },
        ui: { registerOverlay: contribution => { overlay = contribution.Component; } },
    });
    function all(type, node = panel()) {
        if (!node?.children) return [];
        return [...(type === node.type ? [node] : []), ...node.children.flatMap(child => all(type, child ?? null))];
    }
    const click = label => all('button').find(node => node.children[0] === label).props.onClick();
    const advance = ms => { time += ms; timers.tick(ms); };
    return { palette, binding, overlay, click, all, advance, dispose };
}

test('palette, optional shortcut and panel add local marks with monotonic offsets across midnight', async t => {
    let copied;
    const { palette, binding, overlay, click, advance, all } = mount(t, text => { copied = text; });
    assert.deepEqual(binding.defaultBindings, []);
    palette()[0].run();
    assert.equal(overlay().props.style.zIndex, 'var(--sn-z-player-fs-osd, 100)');
    assert.match(overlay().children[0], /\+00:00:00/);
    advance(1600);
    assert.equal(overlay(), null);
    binding.run();
    all('input')[0].props.onChange({ target: { value: '  The comeback  ' } });
    advance(3661000);
    click('Mark now');
    await click('Copy timeline');
    assert.deepEqual(copied.split('\n'), [
        '+00:00:00 · ' + new Date(START).toLocaleString(),
        '+00:00:01 · ' + new Date(START + 1600).toLocaleString() + ' · The comeback',
        '+01:01:02 · ' + new Date(START + 3662600).toLocaleString(),
    ]);
});

test('dropping older marks preserves the origin until clear or deletion of the last mark', t => {
    const { binding, advance, click, all } = mount(t);
    for (let i = 0; i < 41; i++) {
        binding.run();
        advance(1000);
    }
    assert.equal(all('input').length, 40);
    assert.equal(all('time').at(-1).children.at(-1), '+00:00:01');
    click('Delete');
    assert.equal(all('input').length, 39);
    click('Clear all');
    click('Cancel');
    assert.equal(all('input').length, 39);
    click('Clear all');
    click('Confirm clear');
    assert.equal(all('input').length, 0);
    binding.run();
    assert.equal(all('time')[0].children.at(-1), '+00:00:00');
    advance(5000);
    click('Delete');
    binding.run();
    assert.equal(all('time')[0].children.at(-1), '+00:00:00');
});

test('blocked clipboard shows selectable text, and editing invalidates it', async t => {
    const { click, all } = mount(t, async () => { throw new Error('Denied'); });
    click('Mark now');
    await click('Copy timeline');
    assert.match(all('textarea')[0].props.value, /\+00:00:00/);
    all('input')[0].props.onChange({ target: { value: 'x'.repeat(90) } });
    assert.equal(all('input')[0].props.value.length, 80);
    assert.equal(all('textarea').length, 0);
});

test('unload discards the list and late commands cannot add marks', t => {
    const { binding, advance, dispose, all, overlay } = mount(t);
    binding.run();
    dispose();
    binding.run();
    assert.equal(overlay(), null);
    advance(3000);
    assert.equal(all('input').length, 0);
});
