// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdBlockNotices';
const LABEL = 'Show ad-block notices';
const MESSAGE = 'Ads blocked by CleanFeed';
const DURATION = 4000;

function readEnabled() {
    try { return globalThis.localStorage?.getItem(PREFERENCE) !== 'false'; }
    catch { return true; }
}

export function createMobileNotice(api) {
    const { createElement: h, useSyncExternalStore } = api.libs?.react ?? {};
    const { SettingsRow, Toggle } = api.components ?? {};
    const subscribers = new Set();
    let enabled = readEnabled();
    let activeOwner;
    let timer;
    let node;
    let statusNode;
    let statusOwner;
    let disposed = false;

    function clearToast() {
        if (timer !== undefined) globalThis.clearTimeout(timer);
        timer = undefined;
        activeOwner = undefined;
        node?.remove();
        node = undefined;
    }
    function clearStatus() {
        statusNode?.remove();
        statusNode = undefined;
        statusOwner = undefined;
    }
    function clear() {
        clearToast();
        clearStatus();
    }
    function update(value) {
        if (enabled === value) return;
        enabled = value;
        if (!enabled) clear();
        for (const refresh of subscribers) refresh();
    }
    function toggle() {
        const value = !enabled;
        try { globalThis.localStorage?.setItem(PREFERENCE, String(value)); } catch { /* Keep the in-memory setting. */ }
        update(value);
    }
    function onStorage(event) {
        if (event?.key === PREFERENCE || event?.key === null) update(readEnabled());
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    if (h && useSyncExternalStore && SettingsRow && Toggle) {
        api.settings?.registerPanel?.(function MobileNoticeSettings() {
            const value = useSyncExternalStore(subscribe, () => enabled);
            return h(SettingsRow, { label: LABEL, description: 'Show the ad-block notice and ad status with the player controls.' },
                h(Toggle, { enabled: value, ariaLabel: LABEL, onChange: toggle }));
        });
    }
    globalThis.addEventListener?.('storage', onStorage);

    function show(owner) {
        if (disposed || !enabled || typeof document === 'undefined') return;
        clearToast();
        // The frame contains the zoomed video and the controls as siblings.
        const video = document.querySelector('video.sn-turn-video');
        const surface = video?.parentElement?.parentElement;
        if (!surface?.appendChild) return;
        node = document.createElement('div');
        const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        icon.setAttribute('viewBox', '0 0 24 24');
        icon.setAttribute('width', '16');
        icon.setAttribute('height', '16');
        icon.setAttribute('fill', 'none');
        icon.setAttribute('aria-hidden', 'true');
        Object.assign(icon.style, { flex: '0 0 16px', color: '#f87171' });
        const shield = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        shield.setAttribute('d', 'M12 3 19 6v5c0 4.7-2.9 8-7 10-4.1-2-7-5.3-7-10V6l7-3Z');
        shield.setAttribute('stroke', 'currentColor');
        shield.setAttribute('stroke-width', '1.8');
        shield.setAttribute('stroke-linejoin', 'round');
        icon.appendChild(shield);
        node.appendChild(icon);
        const label = document.createElement('span');
        label.textContent = MESSAGE;
        node.appendChild(label);
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        Object.assign(node.style, {
            position: 'absolute', top: 'max(8px, env(safe-area-inset-top))',
            left: 'max(8px, env(safe-area-inset-left))', zIndex: '50',
            boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: '8px',
            maxWidth: 'calc(100% - 24px)', padding: '8px 12px',
            borderRadius: '8px', background: 'rgba(0, 0, 0, 0.78)', color: '#fff',
            font: '600 14px/1.35 system-ui, sans-serif', overflowWrap: 'anywhere',
            pointerEvents: 'none',
        });
        surface.appendChild(node);
        activeOwner = owner;
        timer = globalThis.setTimeout(() => {
            if (activeOwner === owner) clearToast();
        }, DURATION);
    }
    function hide(owner) {
        if (activeOwner === owner) clearToast();
        if (statusOwner === owner) clearStatus();
    }
    function setStatus(owner, blocking) {
        if (disposed || !enabled || typeof document === 'undefined') return;
        // A repeated update also rebinds after the native player remounts.
        const video = document.querySelector('video.sn-turn-video');
        const surface = video?.parentElement?.parentElement;
        const controls = [...(surface?.children ?? [])].find(child => {
            const classes = typeof child.className === 'string' ? child.className : '';
            return classes.includes('absolute') && classes.includes('inset-0') &&
                (classes.includes('opacity-100') || classes.includes('opacity-0')) &&
                typeof child.style?.background === 'string' && child.style.background.includes('linear-gradient');
        });
        if (statusOwner !== owner) {
            clearStatus();
            statusOwner = owner;
        }
        if (!controls?.appendChild) return;
        if (!statusNode) {
            statusNode = document.createElement('div');
            statusNode.setAttribute('role', 'status');
            statusNode.setAttribute('aria-live', 'polite');
            statusNode.setAttribute('data-cleanfeed-ad-status', '');
            Object.assign(statusNode.style, {
                position: 'absolute', right: '12px', top: 'max(72px, calc(env(safe-area-inset-top) + 72px))',
                zIndex: '10', boxSizing: 'border-box', padding: '6px 9px', borderRadius: '7px',
                background: 'rgba(0, 0, 0, 0.68)', color: '#fff',
                font: '600 12px/1.25 system-ui, sans-serif', pointerEvents: 'none',
            });
        }
        const message = blocking ? 'Blocking ads' : 'No ads detected';
        if (statusNode.textContent !== message) statusNode.textContent = message;
        if (statusNode.parentElement !== controls) controls.appendChild(statusNode);
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        clear();
        globalThis.removeEventListener?.('storage', onStorage);
        subscribers.clear();
    }
    return { show, hide, setStatus, dispose };
}
