// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

function mount() {
    const host = {};
    activate({
        libs: { react: {
            createElement: (type, props, ...children) => ({ type, props, children }),
            useSyncExternalStore: (subscribe, read) => { host.subscribe = subscribe; return read(); },
        } },
        components: {},
        commands: {
            registerPaletteItems(provider) { host.command = () => provider()[0]; },
            registerKeybinding(binding) { host.binding = binding; },
        },
        settings: { registerPanel(panel) { host.control = i => panel().children[i].children[0].props; } },
        ui: { registerOverlay({ Component }) { host.css = () => Component()?.children[0]; } },
    });
    return host;
}

test('score cover is opt-in, click-through and scoped to the player', () => {
    const ui = mount();
    assert.equal(ui.css(), undefined);
    assert.deepEqual(ui.binding.defaultBindings, []);
    assert.equal(ui.command().id, ui.binding.id);
    ui.command().run();
    assert.equal(ui.control(0).enabled, true);
    const [selectors, rules] = ui.css().split(' {');
    assert.deepEqual(selectors.split(', '), [
        '.video-player-container .plyr__video-wrapper::after',
        '.video-player-container:not(:has(.plyr))::after',
    ]);
    assert.match(rules, /bottom: 0; height: 12%;[^}]*pointer-events: none;/);
    ui.binding.run();
    assert.equal(ui.css(), undefined);
});

test('switch edges and clamp numeric percentages without accepting CSS text', () => {
    const ui = mount();
    ui.control(1).onChange();
    ui.control(2).onChange(150);
    assert.equal(ui.css(), undefined);
    ui.control(0).onChange();
    assert.match(ui.command().subtitle, /top edge/);
    assert.match(ui.css(), /top: 0; height: 32%;/);
    ui.control(2).onChange(-1);
    ui.control(2).onChange('30%; } body { display:none;');
    ui.control(2).onChange(NaN);
    assert.match(ui.css(), /top: 0; height: 4%;/);
    assert.doesNotMatch(ui.css(), /body/);
});

test('unmounted views stop receiving changes and a new activation resets the cover', () => {
    const ui = mount();
    ui.css();
    let updates = 0;
    const unsubscribe = ui.subscribe(() => updates++);
    ui.binding.run();
    unsubscribe();
    ui.control(2).onChange(18);
    assert.equal(updates, 1);
    assert.equal(mount().css(), undefined);
});
