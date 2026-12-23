import assert from 'node:assert/strict';
import test from 'node:test';
import { mountStartupCatchup } from '../src/ui.mjs';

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
    let now = 100;
    t.mock.method(performance, 'now', () => now);
    const catchup = mountStartupCatchup(options.isServing ?? (() => true), options.getTarget ?? (() => 2),
        options.log ?? (() => {}), options.getEarlyDuration);
    t.after(() => {
        if (listeners.size) catchup.dispose();
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
    });
    return {
        video, catchup, listeners,
        emit(type, fields) { listeners.get(type)?.({ type, target: video, ...fields }); },
        advance(ms) { now += ms; },
    };
}

test('early requests keep just one segment and a refill margin on a cold start', t => {
    const s = setup(t, { getEarlyDuration: () => 2, video: { currentTime: 27 } });
    s.emit('play');
    assert.equal(s.video.currentTime, 26.65);
    s.emit('seeked');
    s.emit('playing');
    s.advance(650);
    s.video.buffered = ranges([[20, 31]]);
    s.emit('progress');
    assert.equal(s.video.currentTime, 28.8);
});

test('a refill before playback settles waits for the next append to catch up', t => {
    const s = setup(t, { getEarlyDuration: () => 2 });
    s.emit('playing');
    s.advance(200);
    s.video.buffered = ranges([[20, 31]]);
    s.emit('progress');
    s.advance(700);
    s.emit('timeupdate');
    s.catchup.refresh();
    assert.equal(s.video.currentTime, 24);
    s.advance(1300);
    s.video.buffered = ranges([[20, 33]]);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 30.8);
});

test('sustained excess delay is corrected only after consecutive refills, with manual seeks taking priority', t => {
    const s = setup(t, { getEarlyDuration: () => 2 });
    s.emit('playing');
    s.advance(8000);
    s.emit('timeupdate');
    s.video.buffered = ranges([[20, 31]]);
    s.emit('progress');
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24);
    s.video.buffered = ranges([[20, 33]]);
    s.emit('progress');
    assert.equal(s.video.currentTime, 30.8);
    s.emit('seeked');
    s.video.buffered = ranges([[20, 35]]);
    s.emit('progress');
    s.video.buffered = ranges([[20, 37]]);
    s.emit('progress');
    assert.equal(s.video.currentTime, 30.8, 'no repeated jump during cooldown');
    s.video.currentTime = 26;
    s.emit('seeking');
    s.advance(20000);
    for (const end of [39, 41, 43]) {
        s.video.buffered = ranges([[20, end]]);
        s.emit('progress');
    }
    assert.equal(s.video.currentTime, 26);
});

test('the first native seek leaves more playable video and catch-up waits for another append', t => {
    const originalMediaElement = globalThis.HTMLMediaElement;
    globalThis.HTMLMediaElement = class {
        get duration() { return this.mediaDuration; }
    };
    t.after(() => {
        if (originalMediaElement === undefined) delete globalThis.HTMLMediaElement;
        else globalThis.HTMLMediaElement = originalMediaElement;
    });
    const s = setup(t, {
        video: {
            currentTime: 26, duration: 28, mediaDuration: Infinity,
            buffered: ranges([[24, 28]]), seekable: ranges([[24, 30]]),
        },
    });
    s.catchup.refresh();
    s.emit('seeking');
    assert.equal(s.video.currentTime, 24.5, 'keeps 3.5 seconds ahead before the first frame');
    s.emit('playing');
    s.emit('seeking');
    s.emit('seeked');
    s.advance(600);
    s.emit('progress');
    assert.equal(s.video.currentTime, 24.5, 'a published segment has to be appended first');

    s.video.currentTime = 25.5;
    s.video.buffered = ranges([[24, 30]]);
    s.video.seekable = ranges([[24, 32]]);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 28);
    s.emit('seeked');
    s.emit('seeking');
    assert.equal(s.video.currentTime, 28, 'later seeks are never moved backward');

    s.video.currentSrc = 'recording';
    s.video.currentTime = 28;
    s.video.mediaDuration = 150;
    s.emit('play');
    assert.equal(s.video.currentTime, 28, 'finite recordings are left alone');
});

test('a throwing automated catch-up seek is abandoned without reporting success or retrying', t => {
    const messages = [];
    const s = setup(t, { log: message => messages.push(message) });
    s.emit('playing');
    s.advance(600);
    Object.defineProperty(s.video, 'currentTime', {
        configurable: true,
        get: () => 24,
        set: () => { throw new Error('seek rejected'); },
    });
    s.emit('timeupdate');
    s.emit('timeupdate');
    assert.equal(messages.some(message => message.startsWith('Caught up')), false);
});

test('an automated seek that ends before readyState 3 resumes startup observation', t => {
    const s = setup(t);
    s.emit('playing');
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 27);
    s.video.readyState = 2;
    s.emit('seeked');
    s.advance(1000);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 27, 'waits for playback readiness after the seek');
    s.video.readyState = 3;
    s.emit('playing');
    s.advance(600);
    s.video.buffered = ranges([[20, 33]]);
    s.emit('progress');
    assert.equal(s.video.currentTime, 31);
});

test('the play event can protect startup, but only for an automatic live seek on CleanFeed', t => {
    let serving = false;
    let target = 2;
    const s = setup(t, {
        isServing: () => serving, getTarget: () => target,
        video: { currentTime: 26, buffered: ranges([[24, 28]]) },
    });
    s.emit('play');
    assert.equal(s.video.currentTime, 26);
    serving = true;
    target = null;
    s.emit('play');
    assert.equal(s.video.currentTime, 26);
    target = 2;
    s.video.duration = 80;
    s.emit('play');
    assert.equal(s.video.currentTime, 26);
    s.video.duration = Infinity;
    s.video.played = ranges([[24, 26]]);
    s.emit('play');
    assert.equal(s.video.currentTime, 26);
    s.video.played = ranges([]);
    s.video.currentTime = 27;
    s.emit('seeking');
    assert.equal(s.video.currentTime, 27, 'leaves other seek positions alone');
    s.video.currentTime = 26;
    s.emit('play');
    assert.equal(s.video.currentTime, 24.5);
});

test('trusted player input keeps both startup seeks out of the viewer’s way', t => {
    const s = setup(t, { video: { currentTime: 26, buffered: ranges([[24, 28]]) } });
    s.emit('pointerdown', { isTrusted: true, target: { closest: () => ({}) } });
    s.emit('seeking');
    assert.equal(s.video.currentTime, 26);
    s.emit('playing');
    s.advance(600);
    s.video.buffered = ranges([[24, 32]]);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 26);

    s.video.currentSrc = 'live-b';
    s.video.currentTime = 30;
    s.emit('seeking');
    assert.equal(s.video.currentTime, 28.5);
});

test('catch-up happens once per live source and leaves two seconds of buffered video', t => {
    const s = setup(t);
    s.emit('playing');
    s.advance(599);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24);
    s.advance(1);
    s.emit('progress');
    assert.equal(s.video.currentTime, 27);

    s.video.buffered = ranges([[20, 33]]);
    s.video.seekable = ranges([[20, 35]]);
    s.emit('playing');
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 27);

    s.video.currentSrc = 'live-b';
    s.emit('playing');
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 31);
});

test('catch-up waits for a continuous buffer and respects a larger configured target', t => {
    const s = setup(t, { getTarget: () => 4 });
    s.emit('playing');
    s.advance(600);
    s.video.buffered = ranges([[20, 25], [26, 33]]);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24, 'does not jump across an unbuffered gap');
    s.video.buffered = ranges([[20, 28.4]]);
    s.emit('progress');
    assert.equal(s.video.currentTime, 24, 'does not make a small corrective jump');
    s.video.buffered = ranges([[20, 30]]);
    s.emit('progress');
    assert.equal(s.video.currentTime, 26);
});

test('catch-up waits for playback to settle and honors two seconds even when seekable ends at the buffer', t => {
    const s = setup(t, { video: { seekable: ranges([[20, 29]]) } });
    s.emit('playing');
    s.advance(300);
    s.emit('waiting');
    s.advance(800);
    s.emit('progress');
    assert.equal(s.video.currentTime, 24, 'does not seek during a stall');

    s.emit('playing');
    s.advance(599);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24);
    s.advance(1);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 27, 'does not silently add a second to the target');
});

test('a long stall can recover excess delay once after playback settles, without overriding a pause', t => {
    const s = setup(t);
    s.emit('playing');
    s.advance(8000);
    s.emit('timeupdate');
    s.emit('waiting');
    s.advance(3000);
    s.emit('playing');
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 27);
    s.emit('seeked');
    s.video.buffered = ranges([[20, 35]]);
    s.emit('waiting');
    s.advance(2000);
    s.emit('pause');
    s.emit('playing');
    s.emit('waiting');
    s.advance(2000);
    s.emit('playing');
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 27);
});

test('a pause or seek cancels catch-up for the current source', t => {
    const s = setup(t);
    for (const event of ['pause', 'seeking']) {
        s.video.currentSrc = event;
        s.emit('playing');
        s.emit(event);
        s.emit('playing');
        s.advance(600);
        s.emit('timeupdate');
        assert.equal(s.video.currentTime, 24);
    }
});

test('a late CleanFeed status can catch a new start, while a recording or older playback is left alone', t => {
    let serving = false;
    const s = setup(t, { isServing: () => serving, video: { played: ranges([[23, 24]]) } });
    s.catchup.refresh();
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24);

    serving = true;
    s.catchup.refresh();
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 27);

    s.video.currentSrc = 'old';
    s.video.currentTime = 24;
    s.video.played = ranges([[10, 24]]);
    s.catchup.refresh();
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24);

    s.video.currentSrc = 'recording';
    s.video.duration = 80;
    s.video.played = ranges([]);
    s.emit('playing');
    s.advance(600);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24);
});

test('startup expires and disposal removes the player listeners', t => {
    const s = setup(t);
    s.emit('playing');
    s.advance(7001);
    s.emit('timeupdate');
    assert.equal(s.video.currentTime, 24);
    s.catchup.dispose();
    assert.equal(s.listeners.size, 0);
});
