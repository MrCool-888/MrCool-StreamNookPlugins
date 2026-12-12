// SPDX-License-Identifier: GPL-3.0-only
const LIMIT = 40;
const LABEL_LENGTH = 80;
const COMMAND = 'community.sdrifter.moment-marks.add';

function offset(ms) {
    const seconds = Math.floor(ms / 1000);
    const pad = n => String(n).padStart(2, '0');
    return '+' + pad(Math.floor(seconds / 3600)) + ':' + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60);
}

function timeline(marks) {
    return marks.map(mark => [mark.offset, mark.date.toLocaleString(), mark.label.trim()].filter(Boolean).join(' · ')).join('\n');
}

export function activate(api) {
    const { createElement: h, useSyncExternalStore, useState } = api.libs.react;
    const { SettingsRow, KitButton = 'button' } = api.components;
    const subscribers = new Set();
    let marks = [];
    let origin, timeout;
    let toast = null;
    let nextId = 0;
    let disposed = false;

    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    function update(next) {
        marks = next;
        for (const refresh of subscribers) refresh();
    }
    function add() {
        if (disposed) return;
        const now = performance.now();
        // Keep the original time base even if its mark is deleted or rolls off.
        if (!marks.length) origin = now;
        const mark = { id: ++nextId, date: new Date(), offset: offset(now - origin), label: '' };
        toast = 'Moment marked · ' + mark.offset;
        clearTimeout(timeout);
        timeout = setTimeout(() => {
            toast = null;
            update(marks);
        }, 1600);
        update([...marks, mark].slice(-LIMIT));
    }

    const label = 'Mark a moment';
    const keywords = 'highlight timestamp bookmark moment marks';
    api.commands.registerKeybinding({
        id: COMMAND, label, category: 'Player', defaultBindings: [], keywords, run: add,
    });
    api.commands.registerPaletteItems(() => [{
        id: COMMAND, title: label, initial: 'M', keywords, run: add,
        subtitle: 'Moment Marks · ' + marks.length + ' of ' + LIMIT + ' in this window',
    }]);
    api.ui.registerOverlay({
        id: 'moment-marked',
        Component() {
            const message = useSyncExternalStore(subscribe, () => toast);
            return message ? h('div', {
                role: 'status',
                style: { position: 'fixed', left: '16px', bottom: '72px', zIndex: 'var(--sn-z-player-fs-osd, 100)', pointerEvents: 'none',
                    background: '#13151cec', color: '#f8fafc', border: '1px solid #ffffff30', padding: '8px 14px',
                    fontSize: '13px', borderRadius: '16px', fontVariantNumeric: 'tabular-nums' },
            }, message) : null;
        },
    });

    api.settings.registerPanel(function MomentMarks() {
        const entries = useSyncExternalStore(subscribe, () => marks);
        const [action, setAction] = useState(null);
        // Any edit invalidates the old copy result or pending confirmation.
        const state = action?.entries === entries ? action : null;
        async function copy() {
            const text = timeline(entries);
            try {
                await navigator.clipboard.writeText(text);
                setAction({ entries, copied: true });
            } catch {
                setAction({ entries, manual: text });
            }
        }
        const header = h(SettingsRow, {
            label: 'Moment Marks · ' + entries.length + ' / ' + LIMIT,
            description: 'Use “Mark a moment” in the palette or assign a shortcut. Times are local, with offsets from the first mark. Only the latest 40 stay in this window.',
        }, h(KitButton, { onClick: add }, 'Mark now'));
        if (!entries.length) return header;

        const rows = entries.slice().reverse().map(mark => h('div', {
            key: mark.id,
            style: { display: 'flex', gap: '8px', alignItems: 'center', padding: '5px 0' },
        },
        h('time', { dateTime: mark.date.toISOString(), title: mark.date.toLocaleString(),
            style: { fontVariantNumeric: 'tabular-nums', fontSize: '12px' } },
            mark.date.toLocaleTimeString(), h('br'), mark.offset),
        h('input', {
            className: 'glass-input', style: { flex: 1, minWidth: 0, padding: '6px 8px', borderRadius: '6px' },
            'aria-label': 'Label for mark ' + mark.id, placeholder: 'Optional label', maxLength: LABEL_LENGTH,
            value: mark.label,
            onChange(event) {
                const label = event.target.value.slice(0, LABEL_LENGTH);
                update(marks.map(row => row.id === mark.id ? { ...row, label } : row));
            },
        }),
        h(KitButton, { onClick: () => update(marks.filter(row => row.id !== mark.id)) }, 'Delete')));

        return h('div', null, header,
            h('div', { style: { maxHeight: '240px', overflowY: 'auto' } }, ...rows),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
                h(KitButton, { onClick: copy }, state?.copied ? 'Copied' : 'Copy timeline'),
                state?.confirm
                    ? h(KitButton, { onClick: () => { setAction(null); update([]); } }, 'Confirm clear')
                    : h(KitButton, { onClick: () => setAction({ entries, confirm: true }) }, 'Clear all'),
                state?.confirm && h(KitButton, { onClick: () => setAction(null) }, 'Cancel')),
            state?.manual && h('textarea', {
                'aria-label': 'Copy this timeline manually', className: 'glass-input',
                style: { width: '100%', marginTop: '8px' }, rows: 4, readOnly: true,
                value: state.manual, onFocus: event => event.target.select(),
            }));
    });

    return () => {
        disposed = true;
        clearTimeout(timeout);
        subscribers.clear();
        marks = [];
        toast = null;
    };
}
