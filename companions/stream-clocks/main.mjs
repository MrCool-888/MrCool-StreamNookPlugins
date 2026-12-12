// SPDX-License-Identifier: GPL-3.0-only
const KEY = 'streamnook.sdrifter.streamClocks';
const DEFAULTS = ['America/Los_Angeles', 'Asia/Tokyo'];
const zones = ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [
    ...DEFAULTS, 'America/New_York', 'Europe/London', 'Europe/Berlin', 'Australia/Sydney',
])];
const options = zones.map(value => ({ value, label: value.replaceAll('_', ' ') }));

function readZones() {
    try {
        const stored = JSON.parse(localStorage.getItem(KEY));
        if (Array.isArray(stored) && stored.length === 2 && stored.every(zone => zones.includes(zone))) return stored;
    } catch { /* Fall back to two broadcast regions. */ }
    return DEFAULTS;
}

export function activate(api) {
    function open() {
        return api.windows.open({
            surface: 'clocks', title: 'Stream Clocks', width: 415, height: 340, minWidth: 325, minHeight: 285,
        }).catch(error => api.log.warn('Could not open Stream Clocks', error));
    }
    api.commands.registerPaletteItems(() => [{
        id: 'sdrifter.stream-clocks.open', title: 'Open stream clocks', initial: 'T',
        subtitle: 'Compare broadcast times across three time zones', keywords: 'schedule world time zones', run: open,
    }]);
    const { createElement: h } = api.libs.react;
    const { SettingsRow, KitButton = 'button' } = api.components;
    api.settings.registerPanel(() => h(SettingsRow, {
        label: 'Stream Clocks', description: 'Choose two broadcast regions in the popout. The first clock follows this device.',
    }, h(KitButton, { onClick: open }, 'Open clocks')));
}

export function windowSurface(surface, api) {
    if (surface !== 'clocks') return null;
    const { createElement: h, useEffect, useState } = api.libs.react;
    return function Clocks() {
        const [now, setNow] = useState(() => new Date());
        const [selected, setSelected] = useState(readZones);
        useEffect(() => {
            let timer;
            function tick() {
                setNow(new Date());
                timer = setTimeout(tick, 60000 - Date.now() % 60000);
            }
            tick();
            return () => clearTimeout(timer);
        }, []);

        function change(index, zone) {
            if (!zones.includes(zone)) return;
            const next = selected.map((old, i) => i === index ? zone : old);
            setSelected(next);
            try { localStorage.setItem(KEY, JSON.stringify(next)); }
            catch { /* Keep the current selection until the window closes. */ }
        }
        return h('div', { style: {
            padding: '8px 16px', overflowY: 'auto', height: '100%', color: 'var(--color-text-primary)',
        } }, ...[undefined, ...selected].map((timeZone, i) => {
            const time = now.toLocaleTimeString(undefined, { timeZone, hour: '2-digit', minute: '2-digit' });
            const date = now.toLocaleDateString(undefined, { timeZone, weekday: 'short', month: 'short', day: 'numeric' });
            return h('div', { key: i, style: { padding: '10px 0', borderBottom: '1px solid #8883' } },
                i === 0 ? h('strong', { style: { fontSize: '13px' } }, 'Local time') :
                    h('select', {
                        className: 'glass-input', 'aria-label': 'Broadcast region ' + i, value: timeZone,
                        style: { width: '100%', fontSize: '13px', padding: '3px 6px', borderRadius: '5px' },
                        onChange: event => change(i - 1, event.target.value),
                    }, ...options.map(({ value, label }) => h('option', { key: value, value, className: 'bg-zinc-900' }, label))),
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '8px', marginTop: '4px' } },
                    h('time', { dateTime: now.toISOString(), style: { fontVariantNumeric: 'tabular-nums', fontSize: '22px', fontWeight: 600 } }, time),
                    h('span', { style: { fontSize: '13px', color: 'var(--color-text-secondary)' } }, date)));
        }));
    };
}
