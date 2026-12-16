// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

function host() {
    const ui = {};
    activate({
        libs: { react: { createElement: (type, props, ...children) => ({ type, props, children }),
            useSyncExternalStore: (_, read) => read() } },
        components: {},
        ui: { registerOverlay({ Component }) { ui.shade = Component; } },
        settings: { registerPanel(panel) { ui.panel = panel; } },
        commands: {
            registerPaletteItems(items) { ui.items = items; },
            registerKeybinding(binding) { ui.binding = binding; },
        },
    });
    return ui;
}

test('off initially, palette and unbound shortcut toggle only the video', () => {
    const ui = host();
    assert.equal(ui.shade(), null);
    assert.deepEqual(ui.binding.defaultBindings, []);
    ui.items()[0].run();
    assert.equal(ui.shade().children[0], '.video-player-container video { filter: brightness(80%); }');
    ui.binding.run();
    assert.equal(ui.shade(), null);
});

test('shade controls clamp brightness, ignore arbitrary CSS and preserve preferences between toggles', () => {
    const ui = host();
    const control = i => ui.panel().children[i].children[0].props;
    control(0).onChange();
    control(1).onChange(0);
    control(1).onChange('50%); } body {display:none');
    control(2).onChange();
    ui.binding.run();
    ui.binding.run();
    assert.match(ui.shade().children[0], /brightness\(40%\) sepia\(24%\)/);
    control(1).onChange(150);
    assert.match(ui.shade().children[0], /brightness\(100%\)/);
});
