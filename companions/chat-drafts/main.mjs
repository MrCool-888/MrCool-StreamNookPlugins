// SPDX-License-Identifier: GPL-3.0-only
const KEY = 'streamnook.sdrifter.chatDrafts';
const LIMIT = 12;

function read() {
    try {
        const drafts = JSON.parse(localStorage.getItem(KEY));
        if (Array.isArray(drafts)) {
            const safe = [];
            for (const draft of drafts) {
                if (typeof draft?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(draft.id) || !valid(draft.text)) continue;
                if (!safe.some(row => row.id === draft.id || row.text === draft.text)) safe.push(draft);
                if (safe.length === LIMIT) break;
            }
            return safe;
        }
    } catch { /* Invalid settings or restricted storage. */ }
    return [];
}

function valid(value) {
    return typeof value === 'string' && value.trim() && value.length <= 200 && !/[\r\n]/.test(value);
}

export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsBlock, ChipList } = api.components;
    const subscribers = new Set();
    let state = { drafts: read() };
    let timer;
    function notice(text) {
        clearTimeout(timer);
        state = { ...state, notice: text };
        for (const refresh of subscribers) refresh();
        if (text) timer = setTimeout(() => notice(null), 3500);
    }

    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    function update(drafts, message) {
        state = { drafts, message };
        for (const refresh of subscribers) refresh();
    }
    function save(items) {
        if (items.length > LIMIT || !items.every(valid) || new Set(items).size !== items.length) {
            update(state.drafts, 'Use up to 12 single-line phrases of 200 characters each.');
            return;
        }
        // The host stores recent command IDs. Keep a stable opaque ID for each surviving phrase.
        const drafts = items.map(text => state.drafts.find(row => row.text === text)
            ?? { id: crypto.randomUUID(), text });
        try {
            if (items.length) localStorage.setItem(KEY, JSON.stringify(drafts));
            else localStorage.removeItem(KEY);
            update(drafts);
        } catch {
            update(drafts, 'Storage unavailable. Changes only apply in this window.');
        }
    }
    function sync(event) {
        if (event.key === KEY || event.key === null) update(read());
    }
    window.addEventListener('storage', sync);

    api.settings.registerPanel(function DraftsPanel() {
        const { drafts, message } = useSyncExternalStore(subscribe, () => state);
        return h(SettingsBlock, {
            label: 'Chat drafts (' + drafts.length + '/12)',
            description: 'Up to 200 characters per phrase. Saved on this device. Choose a draft in the command palette to insert it without sending.',
        }, h(ChipList, { items: drafts.map(row => row.text), placeholder: 'Add a phrase…', onChange: save }),
        message && h('p', { role: 'status' }, message));
    });

    api.ui.registerOverlay({
        id: 'draft-feedback',
        Component: function Feedback() {
            const text = useSyncExternalStore(subscribe, () => state.notice);
            return text ? h('div', {
                role: 'status', style: { position: 'fixed', bottom: '72px', left: '50%', transform: 'translateX(-50%)',
                    padding: '9px 15px', borderRadius: '10px', background: '#18181bf2', color: 'white',
                    zIndex: 'var(--sn-z-player-fs-osd, 100)', pointerEvents: 'none' },
            }, text) : null;
        },
    });
    api.commands.registerPaletteItems(() => state.drafts.map(({ id, text: phrase }) => ({
        id: 'sdrifter.chat-drafts.' + id, initial: 'D', title: 'Insert draft · ' + phrase,
        keywords: 'chat draft phrase ' + phrase, subtitle: 'Insert into the active chat without sending',
        run() {
            // A draft may have been deleted in a second window while the palette was open.
            if (!state.drafts.some(row => row.id === id && row.text === phrase)) return;
            notice(api.chat.insertText(phrase) ? null : 'Open a chat before inserting a draft.');
        },
    })));
    return () => {
        clearTimeout(timer);
        window.removeEventListener('storage', sync);
        subscribers.clear();
        state = { drafts: [] };
    };
}
