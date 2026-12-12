// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate, windowSurface } from '../main.mjs';

test('the palette opens a dedicated clock window', async () => {
    let item, requested;
    activate({
        commands: { registerPaletteItems(provider) { [item] = provider(); } },
        settings: { registerPanel() {} }, components: {}, libs: { react: {} },
        windows: { async open(options) { requested = options; } },
    });
    await item.run();
    assert.equal(requested.surface, 'clocks');
    assert.equal(windowSurface('other', {}), null);
});

test('different dates, spring forward and minute timer cleanup', t => {
    const before = Date.parse('2026-03-08T09:59:59.000Z');
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: before });
    const values = [];
    let cursor, cleanup;
    const Clocks = windowSurface('clocks', { libs: { react: {
        createElement: (type, props, ...children) => ({ type, props, children }),
        useEffect(fn) { cleanup ??= fn(); },
        useState(init) {
            const index = cursor++;
            values[index] ??= index ? ['America/Los_Angeles', 'Pacific/Honolulu'] : init();
            return [values[index], value => { values[index] = value; }];
        },
    } } });
    function row(i) {
        cursor = 0;
        return Clocks().children[i].children[1].children.map(item => item.children[0]);
    }
    assert.notEqual(row(1)[1], row(2)[1]);
    const local = date => new Date(date).toLocaleTimeString(undefined, {
        timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit',
    });
    assert.equal(row(1)[0], local(before));
    t.mock.timers.tick(1000);
    assert.equal(row(1)[0], local(before + 1000));
    cleanup();
    t.mock.timers.tick(60000);
    assert.equal(row(1)[0], local(before + 1000));
});
