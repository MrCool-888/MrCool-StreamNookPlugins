// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate } from '../main.mjs';

const status = {
    plugin_id: 'community.mrcool-888.cleanfeed',
    slot: 'cleanfeed.ad-status',
};

function mount(t, registration = Promise.resolve(() => {})) {
    const timers = t.mock.timers;
    timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    let panel, listener;
    const dispose = activate({
        libs: { react: {
            createElement: (type, props, ...children) => ({ type, props, children }),
            useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
        } },
        components: { SettingsRow() {}, KitButton() {} },
        settings: { registerPanel: component => { panel = component; } },
        events: { listen(name, callback) {
            assert.equal(name, 'plugin://status');
            listener = callback;
            return registration;
        } },
        log: { warn() {} },
    });
    const emit = (blocking, session = 1, override) => listener({ ...status, value: { blocking, session }, ...override });
    function view() {
        const tree = panel();
        const [header, table] = tree.children;
        if (!table) return { label: tree.props.label, rows: [] };
        const rows = table.children[1].children.map(({ children: [time, duration, status] }) =>
            [time.children[0].props.dateTime, duration.children[0], status.children[0]]);
        return { label: header.props.label, clear: header.children[0].props, rows };
    }
    return { timers, emit, view, dispose };
}

test('only CleanFeed reports count and repeated heartbeats extend a single break', t => {
    const { timers, emit, view } = mount(t);
    emit(true, 1, { plugin_id: 'other' });
    emit(true, 1, { slot: 'other' });
    for (const id of [0, -1, 1.5, '1', NaN]) emit(true, id);
    emit('true');
    emit(false);
    assert.equal(view().label, 'No breaks observed');

    emit(true);
    for (let i = 0; i < 12; i++) {
        timers.tick(5000);
        emit(true);
    }
    assert.equal(view().clear.disabled, true);
    assert.deepEqual(view().rows, [[new Date(0).toISOString(), '1:00', 'Live']]);
    timers.tick(2000);
    emit(false);
    timers.tick(9000);
    assert.deepEqual(view().rows, [[new Date(0).toISOString(), '1:02', 'Ended']]);
});

test('expiry and stream switches close at the last report, excluding unobserved time', t => {
    const { timers, emit, view } = mount(t);
    emit(true);
    timers.tick(2000);
    emit(true);
    timers.tick(7999);
    assert.equal(view().rows[0][2], 'Live');
    timers.tick(1);
    emit(true);
    timers.tick(3000);
    emit(true);
    timers.tick(4000);
    emit(false, 2);
    assert.equal(view().label, '2 breaks · 0:05 observed');
    assert.deepEqual(view().rows.map(row => row.slice(1)), [['0:03', 'Stream changed'], ['0:02', 'Signal lost']]);
});

test('a suspended window can receive a new heartbeat before the timeout callback', t => {
    const { timers, emit, view } = mount(t);
    emit(true);
    timers.tick(1500);
    emit(true);
    timers.setTime(65000);
    emit(true);
    assert.deepEqual(view().rows.map(row => row.slice(1)), [['0:00', 'Live'], ['0:01', 'Signal lost']]);
    timers.tick(1000);
    emit(true, 2);
    assert.equal(view().rows[1][2], 'Stream changed');
});

test('history is bounded and clearing keeps a live break intact', t => {
    const { timers, emit, view } = mount(t);
    for (let i = 0; i < 12; i++) {
        emit(true);
        timers.tick(1000);
        emit(false);
    }
    assert.equal(view().label, '8 breaks · 0:08 observed');
    assert.equal(view().rows.at(-1)[0], new Date(4000).toISOString());
    emit(true);
    timers.tick(2000);
    view().clear.onClick();
    emit(false);
    assert.equal(view().label, '1 break · 0:02 observed');
    view().clear.onClick();
    assert.equal(view().label, 'No breaks observed');
});

test('unloading clears timers and ignores late events and registrations', async t => {
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    const { timers, emit, view, dispose } = mount(t, pending);
    emit(true);
    dispose();
    let removed = false;
    resolve(() => { removed = true; });
    await pending;
    assert.equal(removed, true);
    emit(true);
    timers.tick(9000);
    assert.deepEqual(view().rows, []);
});

test('a failed subscription reports that status is unavailable', async t => {
    const { view } = mount(t, Promise.reject(new Error('offline')));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view().label, 'Status unavailable');
});
