import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('the Android ad-block notice expires, follows its owner, and remembers the toggle', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let mounted;
    let badge;
    function element() {
        return {
            style: {}, attributes: {}, children: [], parentElement: undefined,
            setAttribute(key, value) { this.attributes[key] = value; },
            appendChild(child) {
                if (child.parentElement) child.parentElement.children = child.parentElement.children.filter(item => item !== child);
                this.children.push(child); child.parentElement = this; return child;
            },
            remove() {
                if (mounted === this) mounted = undefined;
                if (badge === this) badge = undefined;
                if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(item => item !== this);
            },
        };
    }
    const controls = element();
    controls.className = 'absolute inset-0 opacity-100';
    controls.style.background = 'linear-gradient(to bottom, black, transparent)';
    const surface = { children: [controls], appendChild: node => { mounted = node; } };
    const document = {
        querySelector(selector) {
            assert.equal(selector, 'video.sn-turn-video');
            return { parentElement: { parentElement: surface } };
        },
        createElement: () => element(),
        createElementNS: () => element(),
    };
    const storage = new Map();
    const localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
    const source = await readFile(new URL('../src/mobile-notice.mjs', import.meta.url), 'utf8');
    const createNotice = runInNewContext(source.replace('export function', 'function') + '\ncreateMobileNotice;', {
        document, localStorage, setTimeout, clearTimeout,
    });

    let settings;
    const api = {
        libs: { react: {
            createElement: (_component, props, child) => ({ props, child }),
            useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
        } },
        components: { SettingsRow() {}, Toggle() {} },
        settings: { registerPanel: panel => { settings = panel; } },
    };
    const notice = createNotice(api);
    const toggle = () => settings().child.props;
    const owner = {}, other = {};
    assert.equal(toggle().enabled, true);
    assert.equal(toggle().ariaLabel, 'Show ad-block notices');

    notice.setStatus(owner, true);
    badge = controls.children.find(child => child.attributes['data-cleanfeed-ad-status'] !== undefined);
    notice.show(owner);
    assert.equal(mounted.children[1].textContent, 'Ads blocked by CleanFeed');
    assert.equal(mounted.style.pointerEvents, 'none');
    assert.equal(mounted.children[0].style.color, '#f87171');
    assert.equal(mounted.children[0].children[0].attributes.stroke, 'currentColor');
    notice.hide(other);
    t.mock.timers.tick(3999);
    assert.ok(mounted);
    t.mock.timers.tick(1);
    assert.equal(mounted, undefined);
    assert.equal(badge.textContent, 'Blocking ads', 'the controls badge survives toast expiry');

    notice.setStatus(owner, true);
    badge = controls.children.find(child => child.attributes['data-cleanfeed-ad-status'] !== undefined);
    assert.equal(badge.textContent, 'Blocking ads');
    assert.equal(badge.style.pointerEvents, 'none');
    assert.equal(badge.style.right, '12px');
    notice.setStatus(owner, false);
    assert.equal(badge.textContent, 'No ads detected');
    notice.hide(other);
    assert.ok(badge);
    notice.hide(owner);
    assert.equal(badge, undefined);

    notice.setStatus(owner, true);
    badge = controls.children.find(child => child.attributes['data-cleanfeed-ad-status'] !== undefined);
    const remountedControls = element();
    remountedControls.className = 'absolute inset-0 opacity-0 pointer-events-none';
    remountedControls.style.background = 'linear-gradient(to bottom, black, transparent)';
    surface.children = [remountedControls];
    notice.setStatus(owner, false);
    assert.equal(remountedControls.children[0], badge);
    assert.equal(controls.children.includes(badge), false);

    notice.show(owner);
    toggle().onChange();
    assert.equal(toggle().enabled, false);
    assert.equal(mounted, undefined);
    assert.equal(badge, undefined);
    notice.show(owner);
    assert.equal(mounted, undefined);
    notice.dispose();

    const reloaded = createNotice(api);
    assert.equal(toggle().enabled, false);
    toggle().onChange();
    reloaded.show(other);
    assert.ok(mounted);
    reloaded.setStatus(other, true);
    assert.ok(remountedControls.children.length);
    reloaded.hide(other);
    assert.equal(mounted, undefined);
    assert.equal(remountedControls.children.length, 0);
    reloaded.show(other);
    reloaded.dispose();
    assert.equal(mounted, undefined);
    const finalNotice = createNotice(api);
    finalNotice.setStatus(other, false);
    assert.ok(remountedControls.children.length);
    finalNotice.dispose();
    assert.equal(remountedControls.children.length, 0);
});
