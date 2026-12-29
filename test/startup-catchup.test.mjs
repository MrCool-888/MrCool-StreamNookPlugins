import assert from 'node:assert/strict';
import test from 'node:test';
import { mountLiveStart } from '../src/ui.mjs';

function ranges(values) {
    return { length: values.length, start: index => values[index][0], end: index => values[index][1] };
}

function setup(t, options = {}) {
    const listeners = new Map();
    const video = {
        isConnected: true, currentSrc: 'live-a', duration: Infinity, currentTime: 24,
        paused: false, seeking: false, readyState: 3,
        played: ranges([]), buffered: ranges([[20, 29]]), seekable: ranges([[20, 31]]),
        ...options.video,
    };
    const document = {
        addEventListener(type, handler, capture) {
            assert.equal(capture, true);
            listeners.set(type, handler);
        },
        removeEventListener(type, handler, capture) {
            assert.equal(capture, true);
            assert.equal(listeners.get(type), handler);
            listeners.delete(type);
        },
        querySelector(selector) {
            assert.equal(selector, '.video-player-container video');
            return video;
        },
    };
    const originalDocument = globalThis.document;
    globalThis.document = document;
    const startup = mountLiveStart(options.isServing ?? (() => true), options.getTarget ?? (() => 2),
        options.log ?? (() => {}), options.getEarlyDuration, options.isSplit, options.getChannel);
    t.after(() => {
        if (listeners.size) startup.dispose();
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    });
    return {
        video, startup, listeners,
        emit(type, fields) { listeners.get(type)?.({ type, target: video, ...fields }); },
    };
}

test('split delivery places the player before its first frame and never seeks again', t => {
    const s = setup(t, { isSplit: () => true, getEarlyDuration: () => 2, video: { currentTime: 27 } });
    s.emit('play');
    assert.equal(s.video.currentTime, 27.62);
    s.emit('playing');
    s.video.buffered = ranges([[20, 31]]);
    for (const event of ['timeupdate', 'waiting', 'progress', 'playing', 'play']) s.emit(event);
    assert.equal(s.video.currentTime, 27.62);
});

test('a half-second burst before the first long-stream frame is recovered without another seek', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const s = setup(t, { isSplit: () => true, getEarlyDuration: () => 4.167,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1 } });
    s.emit('play');
    s.video.buffered = ranges([[20, 29.5]]);
    s.emit('playing');
    assert.equal(s.video.currentTime, 27.62);
    assert.equal(s.video.playbackRate, 1.055);
    now += 8000;
    const position = s.video.currentTime + 8 * s.video.playbackRate;
    s.video.currentTime = position;
    s.video.buffered = ranges([[20, position + 1.45]]);
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1);
    assert.equal(s.video.currentTime, position);
});

test('a late burst after the first long-stream frame does not leave a permanent delay', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const s = setup(t, { isSplit: () => true, getEarlyDuration: () => 4.167,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1 } });
    s.emit('play');
    s.emit('playing');
    assert.equal(s.video.playbackRate, 1);
    now = 750;
    s.video.currentTime += 0.75;
    s.video.buffered = ranges([[20, 31.37]]);
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1.055);
    assert.equal(s.video.currentTime, 28.37);
    now += 30000;
    s.video.currentTime += 30 * s.video.playbackRate;
    s.video.buffered = ranges([[35, s.video.currentTime + 1.35]]);
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1);
});

test('a four-second whole-segment opening covers the first reload, then gives up the extra reserve', t => {
    let split = false;
    const s = setup(t, { isSplit: () => split, getEarlyDuration: () => 4.167,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1, buffered: ranges([[24.83, 29]]) } });
    s.emit('play');
    assert.ok(s.video.currentTime > 24.83 && s.video.currentTime < 24.9);
    const position = s.video.currentTime;
    s.emit('playing');
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1);
    split = true;
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1.055);
    assert.equal(s.video.currentTime, position);
});

function stalled(t) {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const s = setup(t, { isSplit: () => true, getEarlyDuration: () => 4.167,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1 } });
    s.emit('play');
    s.emit('playing');
    s.video.readyState = 2;
    s.emit('waiting');
    now = 1500;
    s.video.readyState = 3;
    s.video.buffered = ranges([[20, 31]]);
    s.emit('playing');
    return { ...s, advance(ms) { now += ms; s.video.currentTime += ms * s.video.playbackRate / 1000; } };
}

test('after a 1.5s stall, recover elapsed time without seeking or overshooting', t => {
    const s = stalled(t);
    assert.equal(s.video.currentTime, 27.62);
    assert.ok(s.video.playbackRate > 1);
    s.advance(26000);
    const position = s.video.currentTime;
    s.video.buffered = ranges([[35, position + 2]]);
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1);
    assert.equal(s.video.currentTime, position);
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1);
});

test('a stall during a handoff counts once split delivery and sufficient buffer return', t => {
    let now = 0, split = true;
    t.mock.method(performance, 'now', () => now);
    const s = setup(t, { isSplit: () => split, getEarlyDuration: () => 2,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1 } });
    s.emit('play');
    s.emit('playing');
    now = 1000;
    split = false;
    s.video.readyState = 2;
    s.emit('waiting');
    now = 1500;
    split = true;
    s.video.readyState = 3;
    s.video.buffered = ranges([[20, 29]]);
    s.emit('playing');
    assert.equal(s.video.playbackRate, 1, 'insufficient buffered video does not qualify');

    s.video.buffered = ranges([[20, 31]]);
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1.055);
    assert.equal(s.video.currentTime, 27.62, 'recovery never seeks');
});

test('temporarily switching to whole segments does not cancel an already measured stall', t => {
    let now = 0, split = true;
    t.mock.method(performance, 'now', () => now);
    const s = setup(t, { isSplit: () => split, getEarlyDuration: () => 4.167,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1 } });
    s.emit('play');
    s.emit('playing');
    s.video.readyState = 2;
    s.emit('waiting');
    now = 500;
    split = false;
    s.video.readyState = 3;
    s.video.buffered = ranges([[20, 31]]);
    s.emit('playing');
    assert.equal(s.video.playbackRate, 1, 'whole segments need the reserve');
    s.video.currentTime += 1;
    now += 1000;
    s.emit('timeupdate');
    split = true;
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1.055);
    assert.equal(s.video.currentTime, 28.62, 'recovery never seeks');
});

function delayedSplit(t) {
    let now = 0, split = false;
    t.mock.method(performance, 'now', () => now);
    const s = setup(t, { isSplit: () => split, getEarlyDuration: () => split ? 2 : 0,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1 } });
    s.emit('play');
    assert.equal(s.video.currentTime, 26.8);
    s.emit('playing');
    return { ...s, enable() { split = true; }, stall(ms) {
        s.video.readyState = 2;
        s.emit('waiting');
        now += ms;
        s.video.readyState = 3;
    }, update(ms, ahead) {
        now += ms;
        s.video.currentTime += ms * s.video.playbackRate / 1000;
        const position = s.video.currentTime;
        s.video.buffered = ranges([[20, position + ahead]]);
        s.emit('timeupdate');
        assert.equal(s.video.currentTime, position, 'no catch-up seek');
    } };
}

test('a whole-segment opening can recover once early refills have enough video', t => {
    const s = delayedSplit(t);
    s.update(30000, 3);
    assert.equal(s.video.playbackRate, 1, 'no acceleration while waiting for early delivery');
    s.enable();
    s.update(250, 1.1);
    assert.equal(s.video.playbackRate, 1);
    s.update(500, 2.38);
    assert.equal(s.video.playbackRate, 1.055);
    s.update(6000, 0.4);
    assert.equal(s.video.playbackRate, 1, 'yield to a thin buffer');
    s.update(500, 2);
    assert.equal(s.video.playbackRate, 1.055);
    s.update(11000, 2);
    assert.equal(s.video.playbackRate, 1, 'only the measured surplus is recovered');
    s.update(5000, 3);
    assert.equal(s.video.playbackRate, 1, 'later refills do not rearm startup catch-up');
});

test('a whole-segment opening counts a stall only once and remains eligible for later stalls', t => {
    const s = delayedSplit(t);
    s.stall(500);
    s.enable();
    s.update(500, 2.38);
    assert.equal(s.video.playbackRate, 1.055);
    s.update(17000, 2);
    assert.equal(s.video.playbackRate, 1);
    s.stall(500);
    s.update(500, 1.9);
    assert.equal(s.video.playbackRate, 1.055);
});

test('a late split cannot override a manual speed', t => {
    const s = delayedSplit(t);
    s.video.playbackRate = 1.25;
    s.update(2000, 3);
    s.enable();
    s.update(1000, 3);
    assert.equal(s.video.playbackRate, 1.25);
    s.video.playbackRate = 1;
    s.update(1000, 3);
    assert.equal(s.video.playbackRate, 1);
});

for (const event of ['pause', 'seeking']) {
    test('a late split respects a previous ' + event, t => {
        const s = delayedSplit(t);
        s.emit(event);
        s.enable();
        s.update(500, 3);
        assert.equal(s.video.playbackRate, 1);
    });
}

test('successive short stalls recover elapsed time without seeking', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const s = setup(t, { isSplit: () => true, getEarlyDuration: () => 4.167,
        getTarget: () => 1, video: { currentTime: 28, playbackRate: 1 } });
    s.emit('play');
    s.emit('playing');

    for (let stall = 0; stall < 2; stall++) {
        s.video.readyState = 2;
        s.emit('waiting');
        assert.equal(s.video.playbackRate, 1);
        now += 500;
        s.video.readyState = 3;
        s.video.buffered = ranges([[20, 31]]);
        s.emit('playing');
        assert.equal(s.video.playbackRate, 1.055);
        now += 1200;
        s.video.currentTime += 1.2 * s.video.playbackRate;
        s.emit('timeupdate');
    }
    assert.ok(Math.abs(s.video.currentTime - (27.62 + 2 * 1.2 * 1.055)) < 1e-9);
    // After 10 seconds of catch-up one stall would be repaid, but two are not.
    s.video.buffered = ranges([[20, 50]]);
    now += 7600;
    s.video.currentTime += 7.6 * s.video.playbackRate;
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1.055);
    now += 7000;
    s.video.currentTime += 7 * s.video.playbackRate;
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1);
});

for (const action of ['pause', 'seeking']) {
    test('a two second host cushion does not recover after ' + action + ' before waiting', t => {
        let now = 0;
        t.mock.method(performance, 'now', () => now);
        const s = setup(t, { isSplit: () => true, getEarlyDuration: () => 4.167,
            getTarget: () => 2, video: { currentTime: 28, playbackRate: 1,
                buffered: ranges([[20, 30]]), seekable: ranges([[20, 32]]) } });
        s.emit('play');
        assert.equal(s.video.currentTime, 28.62);
        s.emit('playing');
        if (action === 'pause') s.video.paused = true;
        s.emit(action);
        now = 2000;
        s.video.paused = false;
        s.video.seeking = false;
        s.video.readyState = 3;
        s.video.buffered = ranges([[20, 31]]);
        s.emit('waiting');
        s.emit('playing');
        assert.equal(s.video.playbackRate, 1, action + ' before waiting cancels recovery');
        assert.equal(s.video.currentTime, 28.62, 'recovery does not seek');
    });
}

test('catch-up stops at gaps, yields to manual speed and never resumes after seeking', t => {
    const s = stalled(t);
    s.video.buffered = ranges([[24, 27.7], [29, 35]]);
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1);
    s.video.buffered = ranges([[24, 35]]);
    s.emit('timeupdate');
    assert.ok(s.video.playbackRate > 1);
    s.video.playbackRate = 1.25;
    s.emit('timeupdate');
    assert.equal(s.video.playbackRate, 1.25);
    s.video.playbackRate = 1;
    s.emit('seeking');
    s.emit('waiting');
    s.advance(1500);
    s.emit('playing');
    assert.equal(s.video.playbackRate, 1);
});

for (const event of ['pause', 'emptied', 'seeking', 'dispose']) {
    test('stall recovery releases its rate on ' + event, t => {
        const s = stalled(t);
        assert.ok(s.video.playbackRate > 1);
        if (event === 'dispose') s.startup.dispose();
        else s.emit(event);
        assert.equal(s.video.playbackRate, 1);
    });
}

test('split delivery preserves larger cushions and disconnected ranges', t => {
    const s = setup(t, { isSplit: () => true, getEarlyDuration: () => 2, video: { currentTime: 25 } });
    s.emit('play');
    assert.equal(s.video.currentTime, 25);
    Object.assign(s.video, { currentSrc: 'new', currentTime: 27, buffered: ranges([[20, 27], [27.4, 29]]) });
    s.emit('play');
    assert.equal(s.video.currentTime, 27);
});

test('early video opens with just one segment plus jitter protection at a tight target', t => {
    const s = setup(t, { getEarlyDuration: () => 2, getTarget: () => 1, video: { currentTime: 28 } });
    s.emit('play');
    assert.equal(s.video.currentTime, 26.9);
    s.emit('playing');
    s.video.buffered = ranges([[20, 33]]);
    for (const event of ['progress', 'timeupdate', 'playing', 'play']) s.emit(event);
    assert.equal(s.video.currentTime, 26.9);
});

test('fallback starts closer than the old 3.5 second reserve and never jumps on refill', t => {
    const s = setup(t, { video: { currentTime: 27 } });
    s.emit('play');
    assert.equal(s.video.currentTime, 26.8);
    s.emit('playing');
    s.video.buffered = ranges([[20, 35]]);
    s.emit('progress');
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 26.8);
});

test('startup never writes the playhead after the first frame, even on drift or rebuffer', t => {
    const s = setup(t, { getEarlyDuration: () => 2 });
    let writes = 0;
    Object.defineProperty(s.video, 'currentTime', { get: () => 24, set: () => writes++ });
    s.emit('playing');
    for (const end of [31, 33, 35, 37]) {
        s.video.buffered = ranges([[20, end]]);
        for (const event of ['progress', 'timeupdate', 'waiting', 'playing', 'play']) s.emit(event);
    }
    assert.equal(writes, 0);
});

test('the native live duration wins over the host seek bar, and recordings are ignored', t => {
    const original = globalThis.HTMLMediaElement;
    globalThis.HTMLMediaElement = class { get duration() { return this.mediaDuration; } };
    t.after(() => {
        if (original === undefined) delete globalThis.HTMLMediaElement;
        else globalThis.HTMLMediaElement = original;
    });
    const s = setup(t, { video: { currentTime: 27, duration: 29, mediaDuration: Infinity } });
    s.emit('play');
    assert.equal(s.video.currentTime, 26.8);
    Object.assign(s.video, { currentSrc: 'recording', currentTime: 27, mediaDuration: 90 });
    s.emit('play');
    assert.equal(s.video.currentTime, 27);
});

test('a late plugin status or target cannot move an already playing stream', t => {
    let serving = false, target = null;
    const s = setup(t, { isServing: () => serving, getTarget: () => target, video: { currentTime: 27 } });
    s.emit('play');
    serving = true;
    s.emit('playing');
    target = 2;
    s.emit('play');
    assert.equal(s.video.currentTime, 27);
    s.video.currentSrc = 'live-b';
    s.emit('play');
    assert.equal(s.video.currentTime, 26.8);
});

test('a trusted interaction or pause cancels placement for that source only', t => {
    const s = setup(t, { video: { currentTime: 27 } });
    for (const event of ['pointerdown', 'keydown', 'pause']) {
        s.video.currentSrc = event;
        s.emit(event, { isTrusted: true, target: event === 'pause' ? s.video :
            { closest: () => event === 'pointerdown' ? {} : null } });
        s.emit('play');
        assert.equal(s.video.currentTime, 27);
    }
    s.video.currentSrc = 'another';
    s.emit('keydown', { isTrusted: true, target: { closest: () => ({}) } });
    s.emit('play');
    assert.equal(s.video.currentTime, 26.8, 'typing in chat leaves automatic startup enabled');
});

test('manual positions, non-live playback, short buffers and gaps are left alone', t => {
    const s = setup(t);
    for (const video of [
        { currentTime: 26 }, { duration: 45 }, { paused: true }, { played: ranges([[24, 26]]) },
        { buffered: ranges([]) }, { buffered: ranges([[20, 25], [26.8, 29]]) },
    ]) {
        Object.assign(s.video, { currentSrc: JSON.stringify(video), currentTime: 27, played: ranges([]),
            buffered: ranges([[20, 29]]), paused: false, duration: Infinity }, video);
        s.emit('play');
        assert.equal(s.video.currentTime, video.currentTime ?? 27);
    }
});

test('larger player cushions and viewer targets are preserved', t => {
    let target = 2;
    const s = setup(t, { getTarget: () => target, video: { currentTime: 25 } });
    s.emit('play');
    assert.equal(s.video.currentTime, 25);
    target = 4;
    s.video.currentSrc = 'second';
    s.emit('play');
    assert.equal(s.video.currentTime, 25);
});

test('a rejected startup placement is never retried and disposal removes all listeners', t => {
    const s = setup(t);
    let writes = 0;
    Object.defineProperty(s.video, 'currentTime', { get: () => 27, set: () => { writes++; throw Error(); } });
    s.emit('play');
    s.emit('play');
    s.emit('playing');
    assert.equal(writes, 1);
    s.startup.dispose();
    assert.equal(s.listeners.size, 0);
});

function pausedStart(t, channel = 'example', login = 'viewer') {
    const old = globalThis.window;
    globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => ({ login }) } };
    t.after(() => {
        if (old === undefined) delete globalThis.window;
        else globalThis.window = old;
    });
    let callback, plays = 0;
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
        assert.equal(ms, 450);
        callback = fn;
        return 1;
    });
    t.mock.method(globalThis, 'clearTimeout', () => { callback = undefined; });
    const s = setup(t, { getChannel: () => channel,
        video: { paused: true, async play() { plays++; } } });
    return { ...s, tick: async () => {
        const run = callback;
        callback = undefined;
        await run?.();
        return plays;
    } };
}

test('Linux retries a parked fresh source once after the host gate, without seeking', async t => {
    const s = pausedStart(t);
    s.emit('canplay');
    s.emit('seeked');
    assert.equal(await s.tick(), 1);
    s.emit('progress');
    assert.equal(await s.tick(), 1);
    assert.equal(s.video.currentTime, 24);
});

for (const reason of ['disabled', 'own channel', 'viewer', 'played', 'replacement', 'disposed', 'VOD', 'short buffer']) {
    test('Linux paused start leaves playback alone for ' + reason, async t => {
        const s = pausedStart(t, reason === 'disabled' ? null : 'example', reason === 'own channel' ? 'Example' : 'viewer');
        s.emit('canplay');
        if (reason === 'viewer') s.emit('keydown', { isTrusted: true });
        if (reason === 'played') s.video.played = ranges([[20, 21]]);
        if (reason === 'replacement') s.video.currentSrc = 'another';
        if (reason === 'disposed') s.startup.dispose();
        if (reason === 'VOD') s.video.duration = 100;
        if (reason === 'short buffer') s.video.buffered = ranges([[23, 25]]);
        assert.equal(await s.tick(), 0);
    });
}

test('a deliberate Linux pause survives a rebuild on the same channel', async t => {
    const s = pausedStart(t);
    s.emit('playing');
    s.emit('keydown', { isTrusted: true });
    s.emit('pause');
    s.video.currentSrc = 'rebuilt';
    s.emit('canplay');
    assert.equal(await s.tick(), 0);
});
