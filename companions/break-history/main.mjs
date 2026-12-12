// SPDX-License-Identifier: GPL-3.0-only
const SOURCE = 'community.mrcool-888.cleanfeed';
const LIMIT = 8;
const TIMEOUT = 8000; // Same freshness window as the CleanFeed badge.

function duration(ms) {
    const seconds = Math.floor(ms / 1000);
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, KitButton = 'button' } = api.components;
    const subscribers = new Set();
    let rows = [];
    let expiration;
    let disposed = false;
    let unavailable = false;

    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    function publish(next) {
        rows = next;
        for (const refresh of subscribers) refresh();
    }
    function clearHistory() {
        // Keep the current break so its next heartbeat does not count it twice.
        publish(rows.filter(row => row.status === 'Live'));
    }

    function receive(payload) {
        if (disposed || payload?.plugin_id !== SOURCE || payload.slot !== 'cleanfeed.ad-status') return;
        const { session, blocking } = payload.value ?? {};
        if (!Number.isSafeInteger(session) || session <= 0 || typeof blocking !== 'boolean') return;

        const now = Date.now();
        clearTimeout(expiration);
        const current = rows[0];
        let next = rows;
        if (current?.status === 'Live') {
            // A suspended window may receive a new report before its old timer runs.
            // Count only the observed span if the stream changed or reports stopped.
            const lost = now - current.last >= TIMEOUT;
            const changed = session !== current.session;
            const status = lost ? 'Signal lost' : changed ? 'Stream changed' : blocking ? 'Live' : 'Ended';
            const last = lost || changed ? current.last : Math.max(current.last, now);
            next = [{ ...current, status, last }, ...rows.slice(1)];
        }
        if (blocking) {
            if (next[0]?.status !== 'Live') {
                next = [{ session, start: now, last: now, status: 'Live' }, ...next.slice(0, LIMIT - 1)];
            }
            expiration = setTimeout(() => {
                publish([{ ...rows[0], status: 'Signal lost' }, ...rows.slice(1)]);
            }, TIMEOUT);
        }
        if (next !== rows) publish(next);
    }
    api.events.listen('plugin://status', receive).then(unlisten => {
        // StreamNook disposes registered listeners, except those still pending at unload.
        if (disposed) unlisten();
    }).catch(error => {
        if (disposed) return;
        api.log.warn('Could not subscribe to CleanFeed status', error);
        unavailable = true;
        publish([]);
    });

    api.settings.registerPanel(function BreakHistory() {
        const entries = useSyncExternalStore(subscribe, () => rows);
        if (!entries.length) {
            return h(SettingsRow, {
                label: unavailable ? 'Status unavailable' : 'No breaks observed',
                description: unavailable ? 'Re-enable Break History to try again.' :
                    'Enable Twitch CleanFeed and watch a single live stream. This history stays in this window.',
            });
        }

        const total = entries.reduce((sum, row) => sum + row.last - row.start, 0);
        const count = entries.length === 1 ? '1 break' : entries.length + ' breaks';
        const header = h(SettingsRow, {
            label: count + ' · ' + duration(total) + ' observed',
            description: 'Latest ' + LIMIT + ' in this window. Clearing keeps any live break.',
        }, h(KitButton, {
            onClick: clearHistory, disabled: entries.length === 1 && entries[0].status === 'Live',
        }, 'Clear history'));

        const headings = ['Started', 'Duration', 'Status'].map(label =>
            h('th', { key: label, scope: 'col', style: { fontWeight: 500, color: 'var(--color-text-secondary)' } }, label));
        const body = entries.map(({ start, last, status }, index) => {
            const date = new Date(start);
            return h('tr', { key: index },
                h('td', null, h('time', { dateTime: date.toISOString(), title: date.toLocaleString() }, date.toLocaleTimeString())),
                h('td', null, duration(last - start)),
                h('td', { style: status === 'Live' ? { color: 'var(--color-accent)', fontWeight: 600 } : {} }, status));
        });
        return h('div', { style: { fontVariantNumeric: 'tabular-nums' } }, header,
            h('table', {
                'aria-label': 'Recent CleanFeed breaks',
                style: { width: '100%', textAlign: 'left', borderSpacing: '12px 6px',
                    fontSize: '12px', color: 'var(--color-text-primary)' },
            }, h('thead', null, h('tr', null, ...headings)), h('tbody', null, ...body)));
    });

    return () => {
        disposed = true;
        clearTimeout(expiration);
        subscribers.clear();
        rows = [];
    };
}
