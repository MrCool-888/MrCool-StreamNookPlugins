import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { startPlaybackServer } from '../src/playback.mjs';
import { LiveWindow, parse } from '../src/hls.mjs';
import { PartWindow } from '../src/parts.mjs';
import { readMaster } from '../src/twitch.mjs';
import { createMobileResolver, selectQuality } from '../src/mobile.mjs';
import { loadPublicMaster } from '../src/twitch-master.mjs';
import { twitchText as browserTwitchText } from '../src/twitch-web.mjs';
import { monitorHandoff, watchPlayerLatency } from '../src/ui.mjs';
import { readStartupTarget } from '../src/startup.mjs';

const CDN = 'https://example.ttvnw.net';
const LIVE_AT = 1760000000000;
const VIDEO = '#EXT-X-STREAM-INF:BANDWIDTH=6000000,VIDEO="chunked",RESOLUTION=1920x1080,FRAME-RATE=60,CODECS="avc1.64002A,mp4a.40.2"';
const SOURCE = '#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="chunked",NAME="1080p60 (source)"';
const master = context => ['#EXTM3U', SOURCE, VIDEO, CDN + '/' + context + '.m3u8'].join('\n');
const media = (first, last, { path = 'live', signed = 'a', hints = true, map = null, duration = 2 } = {}) => {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:6',
        '#EXT-X-MEDIA-SEQUENCE:400', '#EXT-X-TWITCH-LIVE-SEQUENCE:' + first];
    if (map) lines.push('#EXT-X-MAP:URI="' + CDN + '/' + map + '"');
    for (let sequence = first; sequence <= last; sequence++) {
        lines.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(LIVE_AT + sequence * 2000).toISOString(),
            '#EXTINF:' + duration + ',live', CDN + '/' + path + '/' + sequence + '.ts?session=' + signed);
    }
    if (hints) lines.push('#EXT-X-TWITCH-PREFETCH:' + CDN + '/' + path + '/' + (last + 1) + '.ts?session=' + signed);
    return lines.join('\n') + '\n';
};
const AD = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:405\n' +
    '#EXT-X-DATERANGE:ID="stitched-ad-test",CLASS="twitch-stitched-ad",START-DATE="2026-12-08T00:00:00Z",DURATION=15\n' +
    '#EXTINF:2,Amazon|test\n' + CDN + '/adsquared/ad.ts\n' +
    '#EXT-X-TWITCH-PREFETCH:' + CDN + '/adsquared/next.ts\n';

async function relay(t, feeds, onAdStatus, onPlaybackStatus, options) {
    const server = await startPlaybackServer({
        onAdStatus,
        onPlaybackStatus,
        loadMaster: async (_channel, context) => readMaster(master(context)),
        readText: async url => ({ url, text: await feeds[new URL(url).pathname.slice(1, -5)] }),
        ...options,
    });
    t.after(() => server.close());
    async function resolve(streamId = 'solo') {
        const result = await server.resolve({ stream_id: streamId, channel: 'example', auth_master: master('main') });
        const url = result.master.split('\n').find(line => line.startsWith('http'));
        return { result, url, load: async () => (await fetch(url)).text() };
    }
    return { ...(await resolve()), resolve, end: server.end, stalled: server.stalled };
}

test('all packaged contributions use identifiers accepted by StreamNook', async () => {
    const manifest = await readFile(new URL('../plugin.toml', import.meta.url), 'utf8');
    const contributes = manifest.split('[contributes]')[1];
    for (const name of ['actions', 'provides', 'status']) {
        const line = contributes.split('\n').find(line => line.startsWith(name + ' = '));
        const ids = JSON.parse(line.split(' = ')[1]);
        for (const id of ids) assert.match(id, /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
        if (name === 'actions') {
            assert.ok(ids.includes('cleanfeed.set-target-latency'));
            assert.ok(ids.includes('cleanfeed.stalled'));
        }
    }
});

test('when two requests hang, another profile can advance the desktop player', { timeout: 3000 }, async t => {
    const slow = Promise.withResolvers();
    t.after(() => slow.resolve(AD));
    const { load } = await relay(t, { main: slow.promise, embed: slow.promise, popout: media(100, 102) });
    const result = await Promise.race([load(), delay(1000, null, { ref: false })]);
    assert.match(result, /live\/102\.ts/);
});

test('a matching playlist clock cannot hide an incompatible binary clock, including on return to main', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: media(100, 102), embed: AD };
    const probes = [];
    const { load } = await relay(t, feeds, undefined, undefined, {
        readPrefix: async uri => {
            probes.push(uri);
            const [, path, sequence] = new URL(uri).pathname.match(/^\/(\w+)\/(\d+)\.ts/);
            const pts = (Number(sequence) * 2 + (path === 'bad' ? 9392 : 0)) * 90000;
            const packet = Buffer.alloc(188);
            packet.set([0x47, 0x40, 1, 0x10, 0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21,
                pts >>> 22, (pts >>> 14 & 254) | 1, pts >>> 7, (pts << 1 & 254) | 1]);
            return packet;
        },
    });
    const elapsed = (path, last) => media(101, last, { path }).replace('#EXTM3U', '#EXTM3U\n#EXT-X-TWITCH-ELAPSED-SECS:202');
    feeds.main = media(100, 102).replace('#EXTM3U', '#EXTM3U\n#EXT-X-TWITCH-ELAPSED-SECS:200');
    now = 500;
    await load();
    assert.equal(probes.length, 0, 'ordinary startup does not probe media');
    feeds.main = AD;
    feeds.embed = elapsed('bad', 105);
    feeds.popout = elapsed('good', 104);
    now += 1500;
    const switched = await load();
    assert.match(switched, /good\/104\.ts/);
    assert.doesNotMatch(switched, /bad\/|adsquared/);
    assert.ok(probes.some(uri => uri.includes('bad/103.ts')));
    feeds.main = elapsed('bad', 106);
    feeds.popout = elapsed('good', 105);
    now += 1500;
    const back = await load();
    assert.doesNotMatch(back, /bad\/|adsquared/);
    assert.match(back, /good\/105\.ts/);
});

test('decoder stalls rotate only the current backup and respect pauses and decoded frames', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const old = globalThis.document;
    globalThis.document = { hidden: false };
    t.after(() => { if (old) globalThis.document = old; else delete globalThis.document; });
    const video = { currentSrc: 'blob:test', currentTime: 1, played: { length: 1 }, webkitDecodedFrameCount: 1 };
    const stalled = monitorHandoff();
    const feeds = { main: AD, embed: media(100, 102, { path: 'stuck' }) };
    const updates = [];
    const server = await relay(t, feeds, undefined, update => updates.push(update));
    await server.load();
    const id = updates.at(-1).handoff;
    assert.ok(id);
    assert.equal(stalled(video, id), false);
    now += 2000;
    assert.equal(stalled(video, id), false);
    now += 2000;
    video.webkitDecodedFrameCount++;
    assert.equal(stalled(video, id), false);
    video.paused = true;
    now += 4000;
    assert.equal(stalled(video, id), false);
    video.paused = false;
    assert.equal(stalled(video, id), false);
    now += 2000;
    assert.equal(stalled(video, id), false);
    now += 2000;
    assert.equal(stalled(video, id), true);
    server.stalled({ handoff: id });
    feeds.embed = media(101, 106, { path: 'stuck' });
    feeds.popout = media(101, 105, { path: 'moving' });
    assert.match(await server.load(), /moving\/105\.ts/);
    server.stalled({ handoff: id });
    now += 2000;
    feeds.popout = media(104, 107, { path: 'moving' });
    assert.match(await server.load(), /moving\/107\.ts/);
});

test('settings events coalesce while a previous read is in flight and stop on disposal', async t => {
    const previousWindow = globalThis.window;
    t.after(() => { if (previousWindow) globalThis.window = previousWindow; else delete globalThis.window; });
    const first = Promise.withResolvers();
    let reads = 0;
    const targets = [];
    const settings = seconds => ({ cleanfeed_initial_latency_applied: true, video_player: { ll_target_latency: seconds } });
    globalThis.window = { __TAURI_INTERNALS__: { invoke: async () => ++reads === 1 ? first.promise : settings(2) } };
    const watch = watchPlayerLatency({ events: { async listen() {} } }, target => targets.push(target));
    await delay(0);
    const refresh = watch.refresh();
    for (let i = 0; i < 1000; i++) assert.equal(watch.refresh(), refresh);
    first.resolve(settings(1));
    await refresh;
    assert.equal(reads, 2);
    assert.deepEqual(targets, [2]);
    watch.dispose();
    await watch.refresh();
    assert.equal(reads, 2);
});

test('browser Twitch fetch omits credentials and follows opaque cross-origin redirects', async () => {
    const originalFetch = globalThis.fetch;
    let options;
    globalThis.fetch = async (_url, requestOptions) => {
        options = requestOptions;
        return { ok: true, url: 'https://video-edge.example.ttvnw.net/live.m3u8',
            headers: new Headers(), body: null, text: async () => '#EXTM3U\n' };
    };
    try {
        const result = await browserTwitchText('https://usher.ttvnw.net/live.m3u8', new AbortController().signal);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'follow');
        assert.equal(result.url, 'https://video-edge.example.ttvnw.net/live.m3u8');
    } finally { globalThis.fetch = originalFetch; }
});

test('GiginoTV profiles request public tokens and compatible master codecs from Twitch', async () => {
    const requests = [];
    const signal = new AbortController().signal;
    const readText = async (input, signalForRequest, options) => {
        assert.equal(signalForRequest, signal);
        const url = new URL(input);
        requests.push({ url, options });
        const text = options?.method === 'POST' ? JSON.stringify({
            data: { streamPlaybackAccessToken: { value: 'example-token', signature: 'example-signature' } },
        }) : master('backup');
        return { text, url };
    };
    assert.ok(await loadPublicMaster('example', 'embed-tv', signal, readText, 'h265,h264'));
    const [token, playback] = requests;
    assert.equal(token.url.hostname, 'gql.twitch.tv');
    assert.deepEqual(Object.keys(token.options.headers).sort(), ['Client-ID', 'Content-Type']);
    assert.deepEqual(JSON.parse(token.options.body).variables, {
        login: 'example', isLive: true, vodID: '', isVod: false, playerType: 'embed', platform: 'web',
    });
    assert.equal(playback.url.hostname, 'usher.ttvnw.net');
    assert.equal(playback.url.searchParams.get('allow_source'), 'false');
    assert.equal(playback.url.searchParams.get('supported_codecs'), 'h265,h264');
    assert.equal(playback.url.searchParams.get('allow_4k'), 'true');
    assert.equal(playback.url.searchParams.has('play_session_id'), false);
    assert.ok(await loadPublicMaster('example', 'picture-by-picture-android', signal, readText));
    assert.equal(JSON.parse(requests[2].options.body).variables.platform, 'android');
    assert.equal(JSON.parse(requests[2].options.body).variables.playerType, 'picture-by-picture');
    assert.equal(requests[3].url.searchParams.get('player'), 'twitchandroid');
});
test('mobile resolver announces each ad break only after the clean playlist advances', async t => {
    assert.equal(selectQuality(readMaster(master('main')), '1080p60').height, 1080);
    assert.equal(selectQuality(readMaster(master('main')), 'nonsense').height, 1080, 'unsupported qualities fall back to best');
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const shown = [], hidden = [], statuses = [];
    let resolveHook;
    const dispose = createMobileResolver({
        loadMaster: async (_channel, context) => readMaster(master(context)),
        readText: async url => ({ url, text: feeds[new URL(url).pathname.slice(1, -5)] }),
        notice: { show: owner => shown.push(owner), hide: owner => hidden.push(owner),
            setStatus: (owner, blocking) => statuses.push({ owner, blocking }) },
    })({ playback: { registerResolver: callback => { resolveHook = callback; return () => {}; } } });
    t.after(dispose);
    const feeds = { site: media(100, 102), embed: media(100, 102), popout: AD };
    const handle = resolveHook({ channel: 'example', quality: '1080p60' });
    assert.ok(handle, 'valid channel resolver is synchronous');
    assert.equal(resolveHook({ channel: 'invalid channel', quality: 'best' }), null);
    const before = await handle.playlist(new AbortController().signal);
    assert.match(before, /live\/102\.ts/);
    assert.deepEqual(shown, []);
    assert.deepEqual(statuses.at(-1), { owner: handle, blocking: false });

    feeds.site = AD;
    feeds.embed = AD;
    now += 2000;
    assert.match(await handle.playlist(), /live\/102\.ts/);
    assert.deepEqual(shown, [], 'held clean segments are insufficient');
    assert.deepEqual(statuses.at(-1), { owner: handle, blocking: true });

    feeds.embed = media(101, 105, { signed: 'mobile-backup' });
    now += 2000;
    const after = await handle.playlist(new AbortController().signal);
    assert.match(after, /#EXT-X-MEDIA-SEQUENCE:100\n/);
    assert.match(after, /live\/105\.ts\?session=mobile-backup/);
    assert.doesNotMatch(after, /adsquared|Amazon|stitched-ad/);
    assert.deepEqual(shown, [handle]);

    feeds.embed = media(103, 107);
    now += 2000;
    assert.match(await handle.playlist(), /live\/107\.ts/);
    assert.deepEqual(shown, [handle], 'a single ad break does not repeat the notice');

    feeds.site = media(104, 108);
    now += 2000;
    assert.match(await handle.playlist(), /live\/108\.ts/);
    feeds.site = AD;
    feeds.embed = media(106, 110);
    now += 2000;
    assert.match(await handle.playlist(), /live\/110\.ts/);
    assert.deepEqual(shown, [handle, handle]);

    handle.close();
    assert.deepEqual(hidden, [handle]);
    assert.equal(await handle.playlist(), null);
});

test('Android takes an advancing warmed backup when the primary playlist repeats', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const embedMaster = Promise.withResolvers();
    const stalledPopout = Promise.withResolvers();
    const feeds = { site: media(100, 102), embed: AD, popout: stalledPopout.promise };
    const requests = [];
    const masters = [];
    let resolveHook;
    const dispose = createMobileResolver({
        loadMaster: async (_channel, context) => {
            masters.push(context);
            return context === 'embed' ? embedMaster.promise : readMaster(master(context));
        },
        readText: async url => {
            const context = new URL(url).pathname.slice(1, -5);
            requests.push(context);
            return { url, text: await feeds[context] };
        },
    })({ playback: { registerResolver: callback => { resolveHook = callback; } } });
    t.after(() => {
        embedMaster.resolve(null);
        stalledPopout.resolve(AD);
        dispose();
    });
    const source = resolveHook({ channel: 'example', quality: 'best' });
    assert.match(await source.playlist(), /live\/102\.ts/);
    assert.ok(requests.includes('popout'), 'the other fallback is already warming before ads arrive');
    assert.equal(masters.filter(context => context === 'embed').length, 1, 'reuse the in-flight startup lookup');

    now = 2000;
    feeds.embed = media(103, 105, { signed: 'advancing' });
    embedMaster.resolve(readMaster(master('embed')));
    const clean = await Promise.race([source.playlist(), delay(150, null)]);
    assert.ok(clean, 'the stalled third feed does not delay an available clean backup');
    assert.match(clean, /live\/105\.ts\?session=advancing/);
    assert.match(clean, /#EXT-X-MEDIA-SEQUENCE:100\n/);
});
test('mobile resolver retries a failed initial master and keeps worst on a video rendition', async () => {
    const audio = '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"\n' + CDN + '/audio.m3u8';
    const withAudio = readMaster(master('main') + '\n' + audio);
    assert.equal(selectQuality(withAudio, 'worst').height, 1080);
    assert.equal(selectQuality(withAudio, 'audio_only').height, 0);
    let resolveHook;
    let online = false;
    const dispose = createMobileResolver({
        loadMaster: async () => online ? withAudio : null,
        readText: async url => ({ url, text: media(100, 102) }),
    })({ playback: { registerResolver: callback => { resolveHook = callback; } } });
    const handle = resolveHook({ channel: 'example', quality: 'worst' });
    try {
        assert.equal(await handle.playlist(new AbortController().signal), null);
        online = true;
        assert.match(await handle.playlist(new AbortController().signal), /live\/102\.ts/);
    } finally { dispose(); }
});
test('the Source playlist advances through an ad and back on one URL with the same clock', async t => {
    const feeds = { main: media(100, 102), embed: media(100, 102), popout: AD, site: AD };
    const { result, load } = await relay(t, feeds);
    assert.equal(result.region, 'CleanFeed');
    assert.match(result.master, /1080p60 \(source\)/);
    assert.match(result.master, /RESOLUTION=1920x1080,FRAME-RATE=60/);
    assert.doesNotMatch(result.master, /ttvnw\.net/);
    const before = await load();
    assert.match(before, /#EXT-X-TARGETDURATION:2\n/);
    assert.match(before, /live\/102\.ts\?session=a/);

    feeds.main = AD;
    feeds.embed = media(101, 104, { signed: 'embed' });
    await delay(220);
    const during = await load();
    assert.match(during, /#EXT-X-MEDIA-SEQUENCE:100\n/);
    assert.match(during, /#EXT-X-TARGETDURATION:2\n/);
    assert.match(during, /live\/102\.ts\?session=a/);
    assert.match(during, /live\/104\.ts\?session=embed/);
    assert.doesNotMatch(during, /#EXT-X-DISCONTINUITY\n|adsquared|Amazon|stitched-ad/);

    await delay(220);
    assert.equal(await load(), during, 'a repeated active backup keeps its published window and prefetch');
    feeds.main = media(103, 106, { signed: 'returned' });
    await delay(220);
    const resumed = await load();
    assert.match(resumed, /live\/104\.ts\?session=embed/);
    assert.match(resumed, /live\/106\.ts\?session=returned/);
    assert.match(resumed, new RegExp(new Date(LIVE_AT + 106 * 2000).toISOString().replace('.', '\\.')));
    assert.doesNotMatch(resumed, /#EXT-X-DISCONTINUITY\n/);
});

test('a recent advancing backup keeps playback moving while primary refresh is pending', { timeout: 5000 }, async t => {
    const feeds = { main: media(100, 102), embed: media(101, 105, { signed: 'warm' }), popout: AD, site: AD };
    const { load } = await relay(t, feeds);
    const before = await load();
    assert.match(before, /live\/102\.ts/);
    assert.doesNotMatch(before, /live\/105\.ts/);

    const mainRefresh = Promise.withResolvers();
    const warmRefresh = Promise.withResolvers();
    feeds.main = mainRefresh.promise;
    feeds.embed = warmRefresh.promise;
    t.after(() => { mainRefresh.resolve(AD); warmRefresh.resolve(AD); });
    await delay(1300);
    const handoff = await Promise.race([load(), delay(1200, null, { ref: false })]);
    assert.ok(handoff, 'the relay served media before either outstanding refresh finished');
    assert.match(handoff, /#EXT-X-MEDIA-SEQUENCE:100\n/);
    assert.match(handoff, /live\/105\.ts\?session=warm/);
    assert.doesNotMatch(handoff, /#EXT-X-DISCONTINUITY\n|adsquared/);
});

test('desktop takes a clean standby after the primary repeats for a segment', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: media(100, 102), embed: media(100, 102), popout: AD, site: AD };
    const { load } = await relay(t, feeds);
    assert.match(await load(), /live\/102\.ts/);

    feeds.embed = media(101, 103, { signed: 'standby' });
    now = 1500;
    assert.doesNotMatch(await load(), /103\.ts\?session=standby/, 'normal publication jitter keeps the primary');
    now = 2100;
    const advanced = await load();
    assert.match(advanced, /#EXTINF:2,live\n[^\n]+\/103\.ts\?session=a/);
    assert.match(advanced, /#EXT-X-TWITCH-PREFETCH:[^\n]+\/104\.ts\?session=standby/);
});

test('an ad handoff can take compatible video that is one segment closer to live', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = {
        main: media(100, 102),
        embed: media(101, 103, { path: 'source-backup' }),
        site: media(102, 104, { path: 'fresh-backup' }),
    };
    const { load } = await relay(t, feeds, undefined, undefined, {
        loadMaster: async (_channel, context) => {
            if (!(context in feeds)) return null;
            const source = master(context);
            return readMaster(context === 'site' ? source.replace('1920x1080', '1280x720') : source);
        },
    });
    assert.match(await load(), /live\/102\.ts/);
    feeds.main = AD;
    now = 250;
    const switched = await load();
    assert.match(switched, /#EXTINF:2,live\n[^\n]+\/fresh-backup\/104\.ts/);
    assert.doesNotMatch(switched, /source-backup|adsquared/);
});

function withFutureHint(playlist, number) {
    return playlist + '#EXT-X-TWITCH-PREFETCH:' + CDN + '/live/' + number + '.ts?session=a\n';
}

test('desktop opens just the in-progress segment while the confirmed edge stays authoritative', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: withFutureHint(media(100, 102), 104), embed: AD };
    const updates = [];
    const { load, resolve } = await relay(t, feeds, undefined, status => updates.push(status), { getTargetLatency: () => 2 });
    const first = await load();
    assert.match(first, /#EXTINF:2,live\n[^\n]+\/103\.ts/);
    assert.doesNotMatch(first, /104\.ts|PREFETCH/);
    assert.match(first, /TIME-OFFSET=-3\.5,PRECISE=NO/, 'the gate includes the newest segment, without a full segment of extra history');
    assert.equal(updates.at(-1).earlyDuration, 2);
    assert.equal(await load(), first);
    const tile = await resolve('tile');
    assert.match(await tile.load(), /#EXT-X-TWITCH-PREFETCH:[^\n]+\/103\.ts/);
    now += 2100;
    feeds.main = withFutureHint(media(101, 103), 105);
    const advanced = await load();
    assert.equal(advanced.match(/\/103\.ts/g)?.length, 1);
    assert.match(advanced, /#EXTINF:2,live\n[^\n]+\/104\.ts/);
    now += 2100;
    feeds.main = AD;
    const held = await load();
    assert.doesNotMatch(held, /104\.ts|Amazon|adsquared|PREFETCH/);
    assert.equal(updates.at(-1).earlyDuration, undefined);
    feeds.embed = withFutureHint(media(103, 105, { path: 'backup' }), 107);
    now += 2100;
    const switched = await load();
    assert.match(switched, /backup\/104\.ts[^\n]*\n#EXT-X-DISCONTINUITY\n#EXT-X-TWITCH-LIVE-SEQUENCE:105/);
    assert.doesNotMatch(switched, /adsquared/);
});

function packet(pts) {
    const bytes = Buffer.alloc(188);
    bytes.set([0x47, 0x40, 1, 0x10, 0, 0, 1, 0xe0, 0, 0, 0, 0x80, 5, 0x21,
        pts >>> 22, (pts >>> 14 & 254) | 1, pts >>> 7, (pts << 1 & 254) | 1, 0, 0, 1, 9, 0xf0]);
    return bytes;
}

test('a completed split catches late publication before hls.js backs off for another reload', async t => {
    let now = 0, reads = 0;
    t.mock.method(performance, 'now', () => now);
    const live = last => withFutureHint(media(100, last), last + 2);
    const { load } = await relay(t, {}, undefined, undefined, {
        getTargetLatency: () => 1,
        loadMaster: async () => null,
        readText: async url => ({ url, text: live(++reads < 6 ? 102 : 103) }),
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
    });
    const opening = await load();
    const head = opening.split('\n').find(line => line.endsWith('/103/0.ts'));
    assert.equal((await fetch(head)).status, 200);
    now = 2000;
    const next = await load();
    assert.match(next, /\/104\/1\.ts/);
    assert.ok(next.includes(head));
    assert.equal(reads, 6);
    assert.equal(next.match(/#EXT-X-START:.*/)[0], opening.match(/#EXT-X-START:.*/)[0]);
});

test('late publication polling stops immediately at an ad boundary', async t => {
    let now = 0, reads = 0;
    t.mock.method(performance, 'now', () => now);
    const live = withFutureHint(media(100, 102), 104);
    const { load } = await relay(t, {}, undefined, undefined, {
        getTargetLatency: () => 1,
        loadMaster: async () => null,
        readText: async url => ({ url, text: ++reads < 6 ? live : AD }),
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
    });
    const head = (await load()).split('\n').find(line => line.endsWith('/103/0.ts'));
    assert.equal((await fetch(head)).status, 200);
    now = 2000;
    assert.doesNotMatch(await load(), /adsquared|PREFETCH|\/103\//);
    assert.equal(reads, 6);
    assert.equal((await fetch(head)).status, 404);
});

test('long TS segments refill progressively and a repeat at the tail catches the next publication', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const list = last => withFutureHint(media(100, last, { duration: 4.167 }), last + 2);
    const finish = Promise.withResolvers();
    t.after(() => finish.resolve());
    const packets = [0, 94500, 188100, 281700, 351000].map(packet);
    let reads = 0;
    const { load } = await relay(t, {}, undefined, undefined, {
        getTargetLatency: () => 1,
        readText: async url => ({ url, text: url.endsWith('/main.m3u8') ? list(++reads <= 3 ? 102 : 103) : AD }),
        readMedia: async function* () {
            yield Buffer.concat(packets.slice(0, 2));
            await finish.promise;
            yield Buffer.concat(packets.slice(2));
        },
    });
    const first = await load();
    let urls = first.split('\n').filter(line => line.startsWith('http://'));
    assert.equal(urls.length, 2);
    assert.deepEqual(Buffer.from(await (await fetch(urls[0])).arrayBuffer()), packets[0]);
    finish.resolve();
    now += 950;
    urls = (await load()).split('\n').filter(line => line.startsWith('http://'));
    assert.equal(urls.length, 4);
    const pieces = await Promise.all(urls.map(async url => Buffer.from(await (await fetch(url)).arrayBuffer())));
    assert.deepEqual(Buffer.concat(pieces), Buffer.concat(packets));
    now += 2900;
    const second = await load();
    assert.match(second, /\/104\/1\.ts/);
    for (const url of urls) assert.ok(second.includes(url));
    assert.equal(reads, 4);
});

for (const [duration, short, cuts] of [[4.167, 3.7, [0, 94500, 188100, 281700]], [2, 1.133, [0, 81000]]]) {
    test('one short tail preserves both subsequent refills on a ' + duration + 's feed', async t => {
        let now = 0;
        t.mock.method(performance, 'now', () => now);
        const list = last => withFutureHint(media(100, last, { duration }), last + 2)
            .replace('#EXTINF:' + duration + ',live\n' + CDN + '/live/103.ts', '#EXTINF:' + short + ',live\n' + CDN + '/live/103.ts');
        const feeds = { main: list(102) };
        const updates = [];
        const { load } = await relay(t, feeds, undefined, status => updates.push(status), {
            getTargetLatency: () => 1,
            readMedia: async function* () { yield Buffer.concat(cuts.map(packet)); },
        });
        const opening = await load();
        const paths = opening.split('\n').filter(line => line.includes('/103/'));
        assert.equal(paths.length, cuts.length);
        for (const edge of [103, 104, 105]) {
            now += 2000;
            feeds.main = list(edge);
            const result = await load();
            assert.ok(result.includes('/' + (edge + 1) + '/0.ts'), 'next piece after ' + edge);
            assert.equal(updates.at(-1).earlyDuration, duration);
            const lines = result.split('\n');
            const total = paths.reduce((sum, url) => sum + Number(lines[lines.indexOf(url) - 1].split(/[:,]/)[1]), 0);
            assert.ok(Math.abs(total - short) < 0.0001, 'confirmed duration and piece URLs stay intact');
        }
    });
}

test('irregular video needs prior split evidence, clean hints and a successful next cut', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const ordinary = withFutureHint(media(100, 102), 104);
    const shorter = withFutureHint(media(100, 103), 105)
        .replace('#EXTINF:2,live\n' + CDN + '/live/103.ts', '#EXTINF:1.133,live\n' + CDN + '/live/103.ts');
    const feeds = { main: shorter };
    let probes = 0;
    const { load, resolve } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 1,
        readMedia: async function* (uri) {
            if (uri.includes('/104.ts')) { probes++; yield packet(0); }
            else yield Buffer.concat([packet(0), packet(81000)]);
        },
    });
    assert.equal((await load()).match(/#EXTINF:/g).length, 4, 'cold start has no split history');
    for (const text of [
        shorter.replace('#EXT-X-TWITCH-PREFETCH:', '#EXT-X-PREFETCH-DISCONTINUITY\n#EXT-X-TWITCH-PREFETCH:'),
        shorter.replace('#EXT-X-TWITCH-PREFETCH:', '#EXT-X-MAP:URI="new.mp4"\n#EXT-X-TWITCH-PREFETCH:'),
        shorter.replace('/live/104.ts', '/adsquared/104.ts'),
        shorter,
    ]) {
        feeds.main = ordinary;
        const session = await resolve();
        assert.match(await session.load(), /\/103\/1\.ts/);
        now += 2000;
        feeds.main = text;
        const result = await session.load();
        assert.doesNotMatch(result, /adsquared|\/104\/|#EXTINF:[^\n]*\n[^\n]*\/104\.ts/);
        assert.equal(probes, text === shorter ? 1 : 0);
    }
});

for (const [duration, short, cuts] of [[2, 0.633, [0, 81000]], [4.167, 2.483, [0, 94500, 188100, 281700]]]) {
    test('a ' + short + 's segment ending before the next cut keeps the following two refills', async t => {
        let now = 0;
        t.mock.method(performance, 'now', () => now);
        const list = end => withFutureHint(media(100, end, { duration }), end + 2)
            .replace('#EXTINF:' + duration + ',live\n' + CDN + '/live/104.ts', '#EXTINF:' + short + ',live\n' + CDN + '/live/104.ts');
        const feeds = { main: list(102) };
        const { load } = await relay(t, feeds, undefined, undefined, {
            getTargetLatency: () => 1,
            readMedia: async function* (uri) {
                const end = uri.includes('/104.ts') ? short : duration;
                yield Buffer.concat(cuts.filter(pts => pts < end * 90000).map(packet));
            },
        });
        assert.match(await load(), /\/103\/1\.ts/);
        now += 2000;
        feeds.main = list(103);
        const before = await load();
        for (const edge of [104, 105]) {
            now += 2000;
            feeds.main = list(edge);
            const after = await load();
            assert.ok(after.includes('/' + (edge + 1) + '/1.ts'));
            const pieces = body => body.split('\n').filter(line => line.includes('/104/') || line.includes('/104.ts'));
            assert.deepEqual(pieces(after), pieces(before), 'do not renumber previously advertised media');
            assert.equal(pieces(after).length, duration === 2 ? 1 : 3);
        }
    });
}

test('a delayed main playlist survives an empty backup search without withdrawing a requested tail', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const live = withFutureHint(media(100, 102, { duration: 4.167 }), 104);
    const feeds = { main: live };
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 1, loadMaster: async () => null,
        readMedia: async function* () { yield Buffer.concat([0, 94500, 188100, 281700].map(packet)); },
    });
    const first = await load();
    const tail = first.trim().split('\n').at(-1);
    now += 1000;
    feeds.main = delay(325, live);
    assert.equal(await load(), first);
    assert.equal((await fetch(tail)).status, 200);
    now += 1000;
    feeds.main = delay(325, AD);
    assert.doesNotMatch(await load(), /\/103\/|adsquared|PREFETCH/);
});

test('only a matching live standby can supply missing hints and it cannot replace the main feed', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const missing = media(100, 102, { hints: false });
    const standby = withFutureHint(media(100, 102, { signed: 'standby' }), 104);
    const feeds = { main: missing, embed: standby };
    const reports = [];
    const { load, resolve } = await relay(t, feeds, undefined, status => reports.push(status), {
        getTargetLatency: () => 1,
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
    });
    assert.match(await load(), /\/103\/1\.ts/);
    assert.deepEqual(reports.at(-1), { serving: true, earlyDuration: 2, split: true });
    now += 400;
    feeds.embed = standby.replace('/live/103.ts', '/other/103.ts');
    assert.doesNotMatch(await load(), /\/103\//, 'a different hint cannot authorize a pending piece');
    for (const [main, embed] of [
        [missing, AD],
        [missing, standby.replace('/live/102.ts', '/other/102.ts')],
        [missing, standby.replace(new Date(LIVE_AT + 204000).toISOString(), new Date(LIVE_AT + 204001).toISOString())],
        [missing, standby + '#EXT-X-ENDLIST\n'],
        [missing, standby + '#EXT-X-PREFETCH-DISCONTINUITY\n'],
        [missing + '#EXT-X-PREFETCH-DISCONTINUITY\n', standby],
        [media(100, 102, { signed: 'host' }), standby],
    ]) {
        Object.assign(feeds, { main, embed });
        now += 500;
        const body = await (await resolve()).load();
        assert.doesNotMatch(body, /\/103\/|adsquared/);
    }
});

test('a delayed matching standby keeps a playing split supplied when the main hint disappears', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: withFutureHint(media(100, 102), 104), embed: AD };
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 1,
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
    });
    const opening = await load();
    const head = opening.split('\n').find(line => line.endsWith('/103/0.ts'));
    assert.equal((await fetch(head)).status, 200);
    now += 2000;
    feeds.main = media(100, 103, { hints: false });
    feeds.embed = delay(270, withFutureHint(media(100, 103, { signed: 'standby' }), 105));
    assert.match(await load(), /\/104\/1\.ts/);
});

test('a short segment exactly at the first cut needs matching video across both handoff reloads', () => {
    for (const matched of [true, false]) {
        const window = new LiveWindow();
        const read = text => parse(text, CDN + '/live.m3u8', true);
        assert.ok(window.accept(read(media(100, 103)), 'embed'));
        // A split was attempted on 104, but it ended before the next access unit.
        window.parts = { entries: new Map([
            [103, { duration: 2, count: 3, cuts: [0.65, 1.31667] }],
            [104, null],
        ]) };
        for (const last of [104, 105]) {
            let list = withFutureHint(media(100, last, { signed: 'host' }), last + 2)
                .replace('#EXTINF:2,live\n' + CDN + '/live/104.ts', '#EXTINF:0.65,live\n' + CDN + '/live/104.ts');
            if (!matched) list = list.replace('/live/103.ts', '/different/103.ts');
            assert.ok(window.accept(read(list), 'main'));
            const hint = window.inProgress(undefined, undefined, true);
            assert.equal(hint?.liveSequence, matched ? last + 1 : undefined);
            if (matched) assert.ok(hint.splitOnly && hint.duration === 2);
        }
    }
});

test('on return of hints the player gets the confirmed video before waiting for another cut', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: media(100, 102, { hints: false }) };
    const reads = [];
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 1,
        readMedia: async function* (uri) {
            reads.push(new URL(uri).pathname);
            yield Buffer.concat([packet(0), packet(81000)]);
        },
    });
    assert.match(await load(), /\/102\/whole\.ts/);
    now += 2000;
    feeds.main = withFutureHint(media(101, 103), 105);
    const confirmed = await load();
    assert.match(confirmed, /\/103\/1\.ts/);
    assert.doesNotMatch(confirmed, /\/104\//);
    assert.deepEqual(reads, ['/live/101.ts', '/live/103.ts']);
    now += 1000;
    const early = await load();
    assert.match(early, /\/104\/1\.ts/);
    assert.ok(early.includes(confirmed.split('\n').find(line => line.includes('/103/1.ts'))));
    assert.equal(reads.filter(uri => uri === '/live/103.ts').length, 1);
});

test('an extended two-second segment gives the player its extra tail and keeps the next two refills', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const live = last => withFutureHint(media(100, last), last + 2)
        .replace('#EXTINF:2,live\n' + CDN + '/live/104.ts', '#EXTINF:2.85,live\n' + CDN + '/live/104.ts');
    const feeds = { main: live(102) };
    const packets = Buffer.concat(Array.from({ length: 171 }, (_, i) => packet(i * 1500)));
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 1,
        readMedia: async function* (uri) {
            yield uri.includes('/104.ts') ? packets : packets.subarray(0, 120 * 188);
        },
    });
    await load();
    now += 2000;
    feeds.main = live(103);
    const first = (await load()).split('\n');
    const pieces = first.filter(line => line.includes('/104/'));
    assert.equal(pieces.length, 4);
    const lengths = lines => pieces.map(url => Number(lines[lines.indexOf(url) - 1].split(/[:,]/)[1]));
    assert.ok(lengths(first).every(s => s > 0));
    const bytes = await Promise.all(pieces.map(async url => Buffer.from(await (await fetch(url)).arrayBuffer())));
    assert.deepEqual(Buffer.concat(bytes), packets);
    for (const edge of [104, 105]) {
        now += 2000;
        feeds.main = live(edge);
        const lines = (await load()).split('\n');
        assert.deepEqual(lines.filter(line => line.includes('/104/')), pieces);
        assert.ok(Math.abs(lengths(lines).reduce((a, b) => a + b) - 2.85) < 0.0001);
        assert.ok(lines.some(line => line.endsWith('/' + (edge + 1) + '/1.ts')));
    }
});

for (const [duration, count] of [[2, 3], [4.167, 6]]) {
    test('frequent video boundaries allow ' + count + ' intact TS pieces after startup', async t => {
        let now = 0;
        t.mock.method(performance, 'now', () => now);
        const live = last => withFutureHint(media(100, last, { duration }), last + 2);
        const feeds = { main: live(102) };
        const bytes = Buffer.concat(Array.from({ length: Math.round(duration * 60) }, (_, i) => packet(i * 1500)));
        const { load } = await relay(t, feeds, undefined, undefined, {
            getTargetLatency: () => 1,
            readMedia: async function* () { yield bytes; },
        });
        assert.equal((await load()).split('\n').filter(line => line.includes('/103/')).length, duration === 2 ? 2 : 4);
        now += duration * 1000;
        feeds.main = live(103);
        const lines = (await load()).split('\n');
        const urls = lines.filter(line => line.includes('/104/'));
        assert.equal(urls.length, count);
        for (const url of urls) {
            const seconds = Number(lines[lines.indexOf(url) - 1].split(/[:,]/)[1]);
            assert.ok(seconds > 0.6 && seconds < 0.75);
        }
        const data = await Promise.all(urls.map(async url => Buffer.from(await (await fetch(url)).arrayBuffer())));
        assert.deepEqual(Buffer.concat(data), bytes);
        assert.equal((await fetch(urls[0].replace('/0.ts', '/' + count + '.ts'))).status, 404);
    });
}

for (const blocked of [false, true]) {
    test('a matching midroll backup waits for the next piece and ' +
        (blocked ? 'rejects expired evidence' : 'advances on that reload'), { timeout: 4000 }, async t => {
        let now = 0;
        t.mock.method(performance, 'now', () => now);
        const waiting = Promise.withResolvers(), finish = Promise.withResolvers();
        t.after(() => finish.resolve());
        const waitForPiece = PartWindow.prototype.waitForPiece;
        t.mock.method(PartWindow.prototype, 'waitForPiece', function (sn) {
            waiting.resolve();
            return waitForPiece.call(this, sn);
        });
        const live = withFutureHint(media(100, 102, { duration: 4.167 }), 104);
        const feeds = { main: live, embed: AD };
        const { load } = await relay(t, feeds, undefined, undefined, {
            getTargetLatency: () => 1,
            readMedia: async function* () {
                yield Buffer.concat([0, 94500, 188100].map(packet));
                await finish.promise;
                yield packet(281700);
            },
        });
        const first = await load();
        assert.doesNotMatch(first, /\/103\/3\.ts/);
        const head = first.split('\n').find(line => line.includes('/103/0.ts'));
        assert.equal((await fetch(head)).status, 200);
        now = 2100;
        feeds.main = AD;
        feeds.embed = live;
        const reload = load();
        assert.equal(await Promise.race([waiting.promise, reload]), undefined);
        if (blocked) {
            now += 500;
            feeds.embed = AD;
        }
        finish.resolve();
        const result = await reload;
        if (blocked) assert.doesNotMatch(result, /\/103\/|adsquared/);
        else assert.match(result, /\/103\/3\.ts/);
    });
}

test('a missing hint rechecks at publication before returning another empty refill', async t => {
    let now = 0, reads = 0;
    t.mock.method(performance, 'now', () => now);
    const live = withFutureHint(media(100, 102), 104);
    const missing = media(100, 103, { hints: false });
    const recovered = withFutureHint(media(100, 104), 106);
    const { load } = await relay(t, {}, undefined, undefined, {
        getTargetLatency: () => 1,
        loadMaster: async () => null,
        readText: async url => ({ url, text: !now ? live : ++reads <= 2 ? missing : recovered }),
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
    });
    const head = (await load()).split('\n').find(line => line.includes('/103/0.ts'));
    assert.equal((await fetch(head)).status, 200);
    now = 2000;
    assert.doesNotMatch(await load(), /\/104\//);
    now = 3500;
    assert.match(await load(), /\/104\/1\.ts/);
    assert.equal(reads, 3);
});

test('fresh matching backup evidence covers the second half of a long in-flight segment', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const live = withFutureHint(media(100, 102, { duration: 4.167 }), 104);
    const feeds = { main: live, embed: AD };
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 1,
        readMedia: async function* () { yield Buffer.concat([0, 94500, 188100, 281700, 351000].map(packet)); },
    });
    const opening = await load();
    assert.match(opening, /\/103\/3\.ts/);
    feeds.main = AD;
    feeds.embed = live;
    now = 3200;
    assert.equal(await load(), opening);
    now = 4300;
    assert.doesNotMatch(await load(), /\/103\/|adsquared/);
});

test('a four-second fallback reports its reload interval separately until early delivery starts', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: media(100, 102, { duration: 4.167, hints: false }) };
    const reports = [];
    const { load } = await relay(t, feeds, undefined, status => reports.push(status), {
        getTargetLatency: () => 1,
        readMedia: async function* () { yield Buffer.concat([0, 94500, 188100, 281700].map(packet)); },
    });
    await load();
    assert.deepEqual(reports.at(-1), { serving: true, wholeDuration: 4.167 });
    now += 500;
    feeds.main = withFutureHint(media(100, 102, { duration: 4.167 }), 104);
    await load();
    assert.deepEqual(reports.at(-1), { serving: true, earlyDuration: 4.167, split: true });
});

test('a failed long-segment probe does not promote the whole in-flight segment', async t => {
    const feeds = { main: withFutureHint(media(100, 102, { duration: 4.167 }), 104) };
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 1,
        readMedia: async function* () { yield packet(0); },
    });
    const body = await load();
    assert.equal(body.match(/#EXTINF:/g).length, 3);
    assert.doesNotMatch(body, /http:\/\/127/);
});

test('a delayed preroll preserves split delivery across a verified overlap and repeat', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: withFutureHint(media(100, 102), 104), embed: AD };
    const updates = [], probes = [];
    const { load } = await relay(t, feeds, undefined, status => updates.push(status), {
        getTargetLatency: () => 2,
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
        readText: async url => {
            const key = new URL(url).pathname.slice(1, -5);
            probes.push(key);
            return { url, text: feeds[key] ?? AD };
        },
    });
    assert.match(await load(), /\/103\/1\.ts/);
    now = 2000;
    feeds.main = AD;
    feeds.embed = withFutureHint(media(101, 103, { signed: 'backup' }), 105);
    const switched = await load();
    assert.match(switched, /\/104\/1\.ts/);
    assert.doesNotMatch(switched, /#EXT-X-DISCONTINUITY\n|adsquared|\/105\.ts/);
    assert.ok(updates.at(-1).handoff && updates.at(-1).split);
    probes.length = 0;
    now += 900;
    assert.equal(await load(), switched);
    assert.deepEqual(probes.sort(), ['embed', 'main']);
    now += 1100;
    feeds.embed = AD;
    assert.doesNotMatch(await load(), /\/104\/|adsquared/);
    assert.equal(updates.at(-1).split, undefined);
});

test('a midroll between publications keeps a matching in-flight request through the return to live', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const live = (edge, signed) => withFutureHint(media(edge - 2, edge, { signed }), edge + 2);
    const feeds = { main: live(100, 'host'), embed: AD };
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 2,
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
    });
    await load();
    now += 2000;
    feeds.main = live(101, 'host');
    const before = await load();
    const tail = before.trim().split('\n').at(-1);
    now += 900;
    feeds.main = AD;
    feeds.embed = live(101, 'backup');
    assert.equal(await load(), before, 'the backup confirms both the edge and the outstanding piece');
    assert.equal((await fetch(tail)).status, 200);
    now += 1100;
    feeds.embed = live(102, 'backup');
    const during = await load();
    assert.ok(during.includes(tail));
    assert.match(during, /\/103\/1\.ts/);
    now += 2000;
    feeds.main = media(101, 103, { hints: false });
    feeds.embed = live(103, 'backup');
    assert.match(await load(), /\/104\/1\.ts/, 'keep the fast backup until the primary has safe hints');
    now += 2000;
    feeds.main = live(104, 'host');
    const after = await load();
    assert.match(after, /\/105\/1\.ts/);
    assert.doesNotMatch(after, /adsquared|#EXT-X-DISCONTINUITY\n/);
    now += 900;
    feeds.main = AD;
    feeds.embed = live(104, 'backup').replace('/105.ts', '/other.ts');
    assert.doesNotMatch(await load(), /\/105\/|adsquared|other\.ts/);
    assert.equal((await fetch(after.trim().split('\n').at(-1))).status, 404);
});

test('post-ad dates cannot displace early video, but a stale backup yields to the primary', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const live = edge => withFutureHint(media(edge - 2, edge), edge + 2);
    const returning = edge => media(edge - 2, edge, { hints: false, signed: 'returned' })
        .replace(/#EXT-X-PROGRAM-DATE-TIME:([^\n]+)/g, (_, date) =>
            '#EXT-X-PROGRAM-DATE-TIME:' + new Date(Date.parse(date) + 235).toISOString());
    const feeds = { main: live(100), embed: AD };
    const updates = [];
    const { load } = await relay(t, feeds, undefined, status => updates.push(status), {
        getTargetLatency: () => 1,
        readMedia: async function* () { yield Buffer.concat([packet(0), packet(81000)]); },
    });
    await load();
    now += 2000;
    feeds.main = AD;
    feeds.embed = live(101);
    const during = await load();
    assert.match(during, /\/102\/1\.ts/);
    assert.ok(updates.at(-1).handoff);
    now += 1800;
    feeds.main = returning(102);
    assert.equal(await load(), during, 'one earlier confirmation must not drop an in-flight request');
    now += 300;
    feeds.embed = live(102);
    assert.match(await load(), /\/103\/1\.ts/, 'the backup carries the same video despite the date shift');
    assert.ok(updates.at(-1).handoff && updates.at(-1).split);
    now += 2600;
    feeds.main = returning(103);
    await load();
    assert.equal(updates.at(-1).handoff, undefined, 'do not keep an unchanging backup indefinitely');
});

test('a synchronized midroll replaces blocked public sessions without reopening the player', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const opens = new Map();
    const feeds = { main: media(100, 102), embed1: media(100, 102), 'site-ps41': AD };
    const { load } = await relay(t, feeds, undefined, undefined, {
        loadMaster: async (_, context) => {
            const count = (opens.get(context) ?? 0) + 1;
            opens.set(context, count);
            return readMaster(master(context + count));
        },
    });
    await load();
    assert.equal(opens.get('embed'), 1);
    now += 2000;
    feeds.main = feeds.embed1 = AD;
    feeds.embed2 = media(101, 103, { signed: 'renewed' });
    const next = await load();
    assert.match(next, /103\.ts\?session=renewed/);
    assert.doesNotMatch(next, /adsquared/);
    assert.equal(opens.get('embed'), 2);
    feeds.embed2 = AD;
    for (let i = 0; i < 3; i++) {
        now += 2000;
        assert.doesNotMatch(await load(), /adsquared/);
    }
    assert.equal(opens.get('embed'), 2, 'repeated ad responses respect the renewal limit');
    assert.equal(opens.get('site-ps4'), 2);
    assert.equal(opens.get('site'), 1);
    now += 16000;
    feeds.embed3 = media(102, 104, { signed: 'recovered' });
    assert.match(await load(), /104\.ts\?session=recovered/);
});

test('a renamed overlap must match a full cached prefix to preserve split delivery', async t => {
    let now = 0, mismatch = false;
    t.mock.method(performance, 'now', () => now);
    const live = (edge, path) => withFutureHint(media(edge - 2, edge, { path }), edge + 2);
    const feeds = { main: live(102, 'live'), embed: AD };
    const prefix = Buffer.concat([packet(0), ...Array(350).fill(packet(0))]);
    const { load } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => 2,
        readMedia: async function* (uri) {
            const start = uri.includes('/104.ts') ? 180000 : 0;
            const head = Buffer.from(prefix);
            packet(start).copy(head);
            yield Buffer.concat([head, packet(start + 81000)]);
        },
        readPrefix: async uri => {
            const bytes = Buffer.from(prefix.subarray(0, 65536));
            const sn = Number(new URL(uri).pathname.split('/').at(-1).split('.')[0]);
            // Preserve valid segment clocks even when the final prefix byte differs.
            if (sn === 104) packet(180000).copy(bytes);
            if (sn === 105) packet(360000).copy(bytes);
            if (mismatch) bytes[65535] ^= 1;
            return bytes;
        },
    });
    await load();
    now += 2000;
    feeds.main = live(103, 'live');
    await load();
    now += 2000;
    feeds.main = AD;
    feeds.embed = live(104, 'alternate');
    const switched = await load();
    assert.match(switched, /\/105\/1\.ts/);
    assert.doesNotMatch(switched, /#EXT-X-DISCONTINUITY\n/);
    now += 2000;
    mismatch = true;
    feeds.main = live(105, 'returned');
    assert.doesNotMatch(await load(), /\/106\/1\.ts/);
});


test('cold startup reuses confirmed video and initialization bytes with a bounded direct fallback', async t => {
    let target = 2, now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: media(100, 102, { map: 'init.mp4', hints: false }) };
    const reads = [];
    const { load, resolve } = await relay(t, feeds, undefined, undefined, {
        getTargetLatency: () => target,
        readMedia: async function* (uri) {
            reads.push(new URL(uri).pathname);
            if (uri.includes('102.ts')) yield Buffer.alloc(8 * 1024 * 1024 + 1);
            else yield Buffer.from(uri.endsWith('.mp4') ? 'init' : 'video');
        },
    });
    const first = await load();
    const [opening, next] = first.split('\n').filter(line => line.startsWith('http://'));
    const init = first.match(/#EXT-X-MAP:URI="([^"]+)"/)[1];
    assert.match(opening, /\/101\/whole\.ts$/);
    assert.match(init, /^http:\/\/127\.0\.0\.1:.*\/init\.mp4$/);
    assert.deepEqual(reads, ['/live/101.ts']);
    assert.equal(await (await fetch(init)).text(), 'init');
    assert.equal(await (await fetch(opening)).text(), 'video');
    const fallback = await fetch(next, { redirect: 'manual' });
    assert.equal(fallback.status, 302);
    assert.equal(fallback.headers.get('location'), CDN + '/live/102.ts?session=a');
    assert.deepEqual(reads, ['/live/101.ts', '/init.mp4', '/live/102.ts']);
    assert.equal((await fetch(next.replace('/102/', '/999/'))).status, 404);
    now += 3000;
    feeds.main = media(120, 122, { map: 'new.mp4', hints: false });
    await load();
    assert.equal((await fetch(opening)).status, 404);
    assert.equal((await fetch(init)).status, 404);
    target = 4;
    assert.doesNotMatch(await (await resolve()).load(), /http:\/\/127/);
    assert.equal(reads.length, 3);
});


test('desktop serves a split only on the active solo route and withdraws it on an ad', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: withFutureHint(media(100, 102), 104) };
    const updates = [];
    const tail = Promise.withResolvers();
    t.after(() => tail.resolve());
    let reads = 0;
    const { load, resolve, result, end } = await relay(t, feeds, undefined, status => updates.push(status), {
        getTargetLatency: () => 2,
        readMedia: async function* (uri) {
            reads++;
            if (uri.includes('/102.ts')) {
                yield packet(0);
                return;
            }
            yield Buffer.concat([packet(0), packet(81000)]);
            await tail.promise;
            yield packet(135000);
        },
    });
    const first = await load();
    assert.equal(updates.at(-1).split, true);
    assert.match(first, /#EXTINF:0\.9,live\nhttp:\/\/127\.0\.0\.1:\d+\/.*\/103\/0\.ts\n#EXTINF:1\.1,live/);
    const [opening, ...urls] = first.split('\n').filter(line => line.startsWith('http://'));
    assert.match(opening, /\/102\/whole\.ts$/);
    assert.deepEqual(Buffer.from(await (await fetch(opening)).arrayBuffer()), packet(0));
    assert.equal(urls.length, 2);
    const head = await fetch(urls[0]);
    assert.equal(head.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(Buffer.from(await head.arrayBuffer()), packet(0));
    tail.resolve();
    assert.deepEqual(Buffer.from(await (await fetch(urls[1])).arrayBuffer()), Buffer.concat([packet(81000), packet(135000)]));
    assert.equal((await fetch(urls[0].replace('/103/', '/999/'))).status, 404);
    assert.equal((await fetch(urls[0], { method: 'POST' })).status, 404);
    assert.equal(await load(), first);
    const tile = await resolve('tile');
    assert.doesNotMatch(await tile.load(), /http:\/\/127/);
    assert.equal(reads, 2, 'both the opening segment and the split are downloaded once');
    feeds.main = withFutureHint(media(101, 103), 105);
    now += 2100;
    const next = await load();
    assert.ok(next.includes(urls[1]), 'confirming the segment preserves its two playlist entries');
    const lastUrl = next.trim().split('\n').at(-1);
    assert.match(lastUrl, /\/104\/1\.ts/);
    feeds.main = AD;
    now += 2100;
    const held = await load();
    assert.doesNotMatch(held, /\/104\/|adsquared/);
    assert.equal((await fetch(lastUrl)).status, 404);
    assert.equal(updates.at(-1).split, undefined);
    end({ stream_id: 'solo', sid: result.sid });
    assert.equal((await fetch(urls[0])).status, 404);
    assert.equal((await fetch(opening)).status, 404);
});

test('early loading skips discontinuities, abnormal durations and changed maps', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = {};
    const server = await relay(t, feeds);
    const clean = withFutureHint(media(100, 102), 104);
    for (const text of [
        clean.replace('#EXT-X-TWITCH-PREFETCH:', '#EXT-X-PREFETCH-DISCONTINUITY\n#EXT-X-TWITCH-PREFETCH:'),
        clean.replace('#EXT-X-TWITCH-PREFETCH:', '#EXT-X-MAP:URI="init2.mp4"\n#EXT-X-TWITCH-PREFETCH:'),
        clean.replaceAll('#EXTINF:2,', '#EXTINF:6,'),
        clean.replace('/live/103.ts', '/adsquared/103.ts'),
        clean.replace('live/103.ts', 'live/102.ts'),
        clean.replace('#EXTINF:2,live\n' + CDN + '/live/102', '#EXTINF:2,\n' + CDN + '/live/102'),
    ]) {
        feeds.main = text;
        now += 3000;
        const { load } = await server.resolve();
        const body = await load();
        assert.doesNotMatch(body, /#EXTINF:[^\n]+\n[^\n]+\/103\.ts|adsquared/);
        assert.ok((body.match(/#EXTINF:/g) ?? []).length <= 3);
    }
});

test('the desktop spare warms in parallel, refreshes periodically and is ready on a break', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    let spareReads = 0;
    const feeds = { main: media(100, 102), 'site-ps4': media(100, 102, { path: 'spare' }) };
    const { load, resolve } = await relay(t, feeds, undefined, undefined, {
        readText: async url => {
            const key = new URL(url).pathname.slice(1, -5);
            if (key === 'site-ps4') spareReads++;
            return { url, text: feeds[key] ?? AD };
        },
    });
    assert.match(await load(), /live\/102\.ts/);
    assert.equal(spareReads, 1);
    now += 2100;
    feeds.main = media(101, 103);
    await load();
    const tile = await resolve('tile');
    await tile.load();
    assert.equal(spareReads, 1, 'no spare poll on ordinary reloads or tiles');
    now = 30000;
    feeds.main = media(102, 104);
    feeds['site-ps4'] = media(103, 105, { path: 'spare' });
    await load();
    assert.equal(spareReads, 2);
    now += 300;
    feeds.main = AD;
    const result = await load();
    assert.match(result, /spare\/105\.ts/);
    assert.doesNotMatch(result, /Amazon|adsquared/);
});

test('a pending spare cannot delay or replace the clean startup playlist', { timeout: 2000 }, async t => {
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(AD));
    const { load } = await relay(t, { main: media(100, 102), 'site-ps4': pending.promise });
    const first = await Promise.race([load(), delay(800, 'timed out', { ref: false })]);
    assert.match(first, /live\/102\.ts/);
});

test('a tight solo target starts with enough published video to clear StreamNook’s buffer gate', async t => {
    let now = 0;
    let target = 2;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: media(102, 102), embed: AD, popout: AD, site: AD };
    const { load, resolve } = await relay(t, feeds, undefined, undefined, { getTargetLatency: () => target });
    assert.doesNotMatch(await load(), /#EXT-X-START:/, 'one published segment cannot supply the startup buffer');

    feeds.main = media(102, 103);
    now = 250;
    assert.match(await load(), /^#EXT-X-START:TIME-OFFSET=-3\.5,PRECISE=NO$/m);
    const tile = await resolve('tile');
    assert.doesNotMatch(await tile.load(), /#EXT-X-START:/, 'the solo buffering rule is not used in a tile');

    feeds.main = media(102, 104);
    now = 500;
    assert.match(await load(), /^#EXT-X-START:TIME-OFFSET=-3\.5,PRECISE=NO$/m, 'a two-second target needs no additional segment');
    target = 5;
    assert.doesNotMatch(await load(), /#EXT-X-START:/, 'a wider target already fetches enough and stays in control');
    target = 1;
    feeds.main = AD;
    now = 750;
    assert.doesNotMatch(await load(), /#EXT-X-START:|adsquared/, 'a held window does not advertise a fresh start');
});

test('the first desktop playlist request reuses the media fetch started during resolution', async t => {
    let requests = 0;
    const pending = Promise.withResolvers();
    t.after(() => pending.resolve(AD));
    const { load } = await relay(t, {}, undefined, undefined, {
        getTargetLatency: () => 1,
        readText: async url => {
            const primary = new URL(url).pathname === '/main.m3u8';
            if (primary) requests++;
            return { url, text: primary ? await pending.promise : AD };
        },
    });
    assert.equal(requests, 1, 'resolving the stream starts the request before the player asks for media');
    const first = load();
    pending.resolve(media(100, 102));
    const playlist = await first;
    assert.match(playlist, /^#EXT-X-START:TIME-OFFSET=-3\.5,PRECISE=NO$/m);
    assert.match(playlist, /live\/102\.ts/);
    assert.equal(requests, 1, 'the first request shares the prepared media');
});

test('tight desktop playback checks once for a segment that was about to publish', async t => {
    let now = 0;
    let reads = 0;
    t.mock.method(performance, 'now', () => now);
    const mediaReads = [media(100, 102), media(100, 102), media(101, 103), media(101, 103), AD];
    const { load } = await relay(t, {}, undefined, undefined, {
        getTargetLatency: () => 2,
        readText: async url => ({
            url,
            text: new URL(url).pathname === '/main.m3u8' ? mediaReads[reads++] ?? AD : AD,
        }),
    });
    assert.match(await load(), /#EXTINF:2,live\n[^\n]+\/102\.ts/);
    now = 1900;
    assert.match(await load(), /#EXTINF:2,live\n[^\n]+\/103\.ts/);
    assert.equal(reads, 3, 'the new segment is delivered on the current player reload');

    now = 3800;
    const held = await load();
    assert.equal(reads, 5, 'another repeat gets at most one extra primary read');
    assert.match(held, /#EXTINF:2,live\n[^\n]+\/103\.ts/);
    assert.doesNotMatch(held, /adsquared|PREFETCH|#EXT-X-START:/, 'a new ad boundary holds clean segments only');
});

test('selects the freshest clean backup at the same quality and keeps a real boundary', async t => {
    const feeds = { main: media(100, 102), embed: media(101, 103, { path: 'behind' }), popout: AD, site: AD };
    const { load } = await relay(t, feeds);
    await load();
    feeds.main = AD;
    feeds.popout = media(101, 106, { path: 'fresh' });
    await delay(220);
    const result = await load();
    assert.match(result, /fresh\/106\.ts/);
    assert.match(result, /#EXT-X-DISCONTINUITY\n/);
    assert.doesNotMatch(result, /behind\/|adsquared/);
});

test('a low-resolution backup gives way to recovered source quality without a new player', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const low = edge => media(edge - 2, edge, { path: 'low' });
    // Exercise background quality recovery on a profile outside the warm set.
    const feeds = { main: AD, embed: low(102), 'site-android': AD };
    const { load } = await relay(t, feeds, undefined, undefined, {
        loadMaster: async (_channel, context) => context in feeds
            ? readMaster(context === 'embed' ? master(context).replace('1920x1080', '320x180') : master(context)) : null,
    });
    assert.match(await load(), /low\/102\.ts/);
    now = 5100;
    feeds.embed = low(104);
    feeds['site-android'] = media(102, 105, { path: 'source' });
    assert.match(await load(), /low\/104\.ts/);
    await delay(0);
    now += 500;
    feeds.embed = low(105);
    assert.match(await load(), /source\/105\.ts/);
});

test('the profile waterfall tries another rendition on the limited TV backup after Source profiles fail', async t => {
    const contexts = [];
    const requests = [];
    const server = await startPlaybackServer({
        loadMaster: async (_channel, context, _signal, codecs) => {
            contexts.push(context);
            assert.equal(codecs, 'h264');
            if (context !== 'embed-tv') return null;
            return readMaster(master('tv-first') + '\n' + VIDEO + '\n' + CDN + '/tv-second.m3u8');
        },
        readText: async url => {
            const { pathname } = new URL(url);
            requests.push(pathname);
            return { url, text: pathname === '/tv-second.m3u8' ? media(103, 105, { path: 'second' }) : AD };
        },
    });
    t.after(() => server.close());
    const result = await server.resolve({ stream_id: 'solo', channel: 'example', auth_master: master('main') });
    const url = result.master.split('\n').find(line => line.startsWith('http'));
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const playlist = await response.text();
    assert.match(playlist, /second\/105\.ts/);
    assert.doesNotMatch(playlist, /adsquared|stitched-ad/);
    assert.ok(contexts.indexOf('embed-tv') > contexts.indexOf('site-ps4') && contexts.includes('site-ps4'));
    assert.deepEqual(requests.filter(path => path.startsWith('/tv-')), ['/tv-first.m3u8', '/tv-second.m3u8']);
});

test('a stale alternate does not replace the repeating active rendition between segment publications', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const server = await startPlaybackServer({
        loadMaster: async (_channel, context) => context === 'embed' ?
            readMaster(master('first') + '\n' + VIDEO + '\n' + CDN + '/second.m3u8') : null,
        readText: async url => {
            const { pathname } = new URL(url);
            const text = pathname === '/first.m3u8' ? media(101, 104) : pathname === '/second.m3u8' ? media(99, 102) : AD;
            return { url, text };
        },
    });
    t.after(() => server.close());
    const result = await server.resolve({ stream_id: 'solo', channel: 'example', auth_master: master('main') });
    const url = result.master.split('\n').find(line => line.startsWith('http'));
    const before = await (await fetch(url)).text();
    assert.match(before, /#EXT-X-TWITCH-PREFETCH:/);
    now += 1500;
    assert.equal(await (await fetch(url)).text(), before);
});

test('segment recovery fills a mixed playlist gap using a verified segment from another profile', async t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const feeds = { main: media(100, 102), embed: AD, popout: AD, site: AD };
    const { load } = await relay(t, feeds);
    assert.match(await load(), /live\/102\.ts/);
    const adSegment = '#EXTINF:2,Amazon|test\n' + CDN + '/adsquared/ad.ts';
    feeds.main = media(103, 105, { hints: false })
        .replace('#EXTINF:2,live\n' + CDN + '/live/104.ts?session=a', adSegment);
    feeds.mobile_feed = media(104, 105, { path: 'recovered' })
        .replace('#EXTINF:2,live\n' + CDN + '/recovered/105.ts?session=a', adSegment);
    now += 1500;
    const switched = await load();
    const uris = switched.split('\n').filter(line => line.startsWith('https:'));
    assert.deepEqual(uris.slice(-3).map(line => new URL(line).pathname), ['/live/103.ts', '/recovered/104.ts', '/live/105.ts']);
    assert.doesNotMatch(switched, /adsquared|Amazon|PREFETCH/);
    assert.equal(switched.match(/#EXT-X-DISCONTINUITY\n/g)?.length, 2);
});

test('a cold preroll waits for verified live media and a later hold keeps known clean segments', async t => {
    const feeds = { main: AD, embed: AD, popout: AD, site: AD };
    const { url, load } = await relay(t, feeds);
    assert.equal((await fetch(url)).status, 503);
    feeds.embed = media(104, 106);
    await delay(220);
    assert.match(await load(), /#EXT-X-MEDIA-SEQUENCE:104/);
    feeds.embed = AD;
    await delay(220);
    const held = await load();
    assert.match(held, /live\/106\.ts/);
    assert.doesNotMatch(held, /#EXT-X-TWITCH-PREFETCH|adsquared|#EXT-X-ENDLIST/);
});

test('ignores unverified prefetch boundaries, ad maps, and incompatible containers', async t => {
    const feeds = { main: media(100, 102, { map: 'init.mp4' }).replace('#EXT-X-TWITCH-PREFETCH:',
        '#EXT-X-PREFETCH-DISCONTINUITY\n#EXT-X-TWITCH-PREFETCH:'), embed: AD, popout: AD, site: AD };
    const { load } = await relay(t, feeds);
    assert.doesNotMatch(await load(), /#EXT-X-TWITCH-PREFETCH:/);
    feeds.main = AD;
    feeds.embed = media(103, 107);
    feeds.popout = media(103, 108, { map: 'adsquared/init.mp4' });
    await delay(220);
    const result = await load();
    assert.match(result, /live\/102\.ts/);
    assert.doesNotMatch(result, /adsquared|live\/10[3-8]\.ts/);
});

test('only confirmed ads on the current solo stream drive the indicator', async t => {
    const feeds = { main: media(100, 102), embed: AD, popout: AD, site: media(100, 102) };
    const updates = [];
    const { load, resolve } = await relay(t, feeds, status => updates.push(status));
    await load();
    assert.deepEqual(updates, [], 'an ad on a standby feed is not a blocked ad');

    feeds.main = AD;
    feeds.embed = media(101, 105);
    await delay(220);
    assert.match(await load(), /live\/105\.ts/);
    assert.deepEqual(updates, [{ blocking: true, session: 1 }]);

    feeds.main = media(104, 107);
    await delay(220);
    await load();
    assert.deepEqual(updates.at(-1), { blocking: false, session: 1 });

    const replacement = await resolve();
    feeds.main = AD;
    await delay(220);
    await load();
    assert.deepEqual(updates.at(-1), { blocking: true, session: 1 },
        'resolving a stream without consuming its media must not silence the active stream');

    await replacement.load();
    assert.deepEqual(updates.slice(-2), [{ blocking: false, session: 2 }, { blocking: true, session: 2 }]);
    const count = updates.length;
    await delay(220);
    await load();
    const tile = await resolve('grid-tile');
    await tile.load();
    assert.equal(updates.length, count, 'old sessions and grid tiles cannot light the solo indicator');
});

test('Linux reports the channel only while the solo player consumes a playlist', async t => {
    const updates = [];
    const { result, load, resolve, end } = await relay(t, { main: media(100, 102) }, undefined,
        status => updates.push(status), { reportStartupChannel: true });
    await (await resolve('tile')).load();
    assert.deepEqual(updates, []);
    await load();
    assert.deepEqual(updates, [{ serving: true, channel: 'example' }]);
    end({ stream_id: 'solo', sid: result.sid });
    assert.deepEqual(updates.at(-1), { serving: false });
});

test('playback status follows served solo media and ignores stale end calls', async t => {
    const feeds = { main: AD, embed: AD, popout: AD, site: AD };
    const updates = [];
    const { result, url, load, resolve, end } = await relay(t, feeds, undefined, status => updates.push(status));
    assert.equal((await fetch(url)).status, 503);
    assert.deepEqual(updates, [], 'resolution and an empty relay do not mean CleanFeed is serving');

    feeds.main = media(100, 102);
    await delay(220);
    assert.match(await load(), /live\/102\.ts/);
    assert.deepEqual(updates, [{ serving: true }]);

    const next = await resolve();
    assert.match(await next.load(), /live\/102\.ts/);
    end({ stream_id: 'solo', sid: result.sid });
    end({ stream_id: 'wrong-stream', sid: next.result.sid });
    assert.deepEqual(updates, [{ serving: true }, { serving: true }]);
    assert.equal((await fetch(url)).status, 404, 'the ended relay is released');

    end({ stream_id: 'solo', sid: next.result.sid });
    assert.deepEqual(updates.at(-1), { serving: false });
    const tile = await resolve('grid-tile');
    assert.match(await tile.load(), /live\/102\.ts/);
    assert.equal(updates.at(-1).serving, false, 'a grid tile does not mark the main player as active');
});

test('detects a website preroll without waiting for it or replacing the clean host feed', { timeout: 5000 }, async t => {
    const site = Promise.withResolvers();
    const blocked = Promise.withResolvers();
    const cleared = Promise.withResolvers();
    const feeds = { main: media(100, 102), embed: media(100, 102), site: site.promise };
    const updates = [];
    const { load } = await relay(t, feeds, status => {
        updates.push(status);
        (status.blocking ? blocked : cleared).resolve(status);
    });
    assert.match(await load(), /live\/102\.ts/);
    assert.deepEqual(updates, []);
    site.resolve(AD);
    assert.deepEqual(await blocked.promise, { blocking: true, session: 1 });

    feeds.main = media(102, 104);
    feeds.site = media(102, 104);
    await delay(220);
    assert.match(await load(), /live\/104\.ts/);
    assert.equal(updates.at(-1).blocking, true, 'a clean host refresh does not clear ongoing website ad evidence');
    await delay(2000);
    await load();
    assert.deepEqual(await cleared.promise, { blocking: false, session: 1 });
});

test('resumes on a dated live tail with sparse programme dates', async t => {
    const liveSince = new Date(LIVE_AT + 104 * 2000).toISOString();
    const firstAd = new Date(LIVE_AT + 102 * 2000).toISOString();
    const marked = '#EXT-X-DATERANGE:ID="stitched-ad-test",CLASS="twitch-stitched-ad",START-DATE="' + firstAd + '",DURATION=4\n' +
        '#EXT-X-DATERANGE:ID="live-test",CLASS="twitch-stream-source",START-DATE="' + liveSince + '",X-TV-TWITCH-STREAM-SOURCE="live"\n' +
        '#EXTINF:2,Amazon|test\n' + CDN + '/adsquared/ad.ts\n#EXT-X-DISCONTINUITY\n';
    const returned = media(104, 106, { hints: false })
        .replace('#EXT-X-TWITCH-LIVE-SEQUENCE:', marked + '#EXT-X-TWITCH-LIVE-SEQUENCE:')
        .replaceAll(/#EXT-X-PROGRAM-DATE-TIME:([^\n]+)\n/g, (tag, date) => date === liveSince ? tag : '');
    const { load } = await relay(t, { main: returned, embed: AD, popout: AD, site: AD });
    const result = await load();
    assert.match(result, /#EXT-X-MEDIA-SEQUENCE:104/);
    assert.match(result, /live\/106\.ts/);
    assert.doesNotMatch(result, /adsquared|stitched-ad/);
});

test('rejects unexpected upstreams and local routes', async t => {
    assert.equal(readMaster(master('main').replace('https://example.ttvnw.net', 'http://127.0.0.1')), null);
    assert.equal(readMaster(master('main').replace('example.ttvnw.net', 'ttvnw.net.example.com')), null);
    const { url } = await relay(t, { main: media(100, 102) });
    assert.equal((await fetch(url + '/unknown')).status, 404);
    assert.equal((await fetch(url, { method: 'POST' })).status, 404);
});

test('the native player notice credits only the CleanFeed resolver and restores host copy on unload', async () => {
    const player = { closest: selector => selector === '.video-player-container' ? player : null };
    function notice(detail) {
        const paragraph = data => {
            const element = { tagName: 'P', closest: player.closest };
            const text = { data, nodeType: 3, isConnected: true, parentElement: element };
            element.firstChild = element.lastChild = text;
            return element;
        };
        const heading = paragraph('Ad-free via plugin');
        const description = paragraph(detail);
        heading.nextElementSibling = description;
        return { heading, description, copy: () => [heading.firstChild.data, description.firstChild.data] };
    }
    const generic = 'An installed plugin resolved this stream.';
    const cleanFeed = 'An installed plugin resolved this stream through CleanFeed.';
    const prior = notice(generic);
    const own = notice(cleanFeed);
    let onMutation, disconnected = false;
    const document = {
        documentElement: {},
        addEventListener() {},
        removeEventListener() {},
        querySelectorAll: selector => {
            assert.equal(selector, '.video-player-container p');
            return [prior.heading, prior.description, own.heading, own.description];
        },
    };
    const api = { libs: { react: {} }, components: {}, events: { listen: async () => {} },
        ui: { registerOverlay() {} }, settings: { registerPanel() {} } };
    const window = { addEventListener() {}, removeEventListener() {}, clearTimeout };
    const source = await readFile(new URL('../src/ui.mjs', import.meta.url), 'utf8');
    const dispose = runInNewContext(source.replace(/^export /gm, '') + '\nactivate(api);', {
        document, api, window, localStorage: { getItem: () => 'false' },
        MutationObserver: class {
            constructor(callback) { onMutation = callback; }
            observe() {}
            disconnect() { disconnected = true; }
        },
    });
    assert.deepEqual(prior.copy(), ['Ad-free via plugin', generic]);
    assert.deepEqual(own.copy(), ['Ad-free via CleanFeed', 'CleanFeed resolved this stream']);

    // React can keep the heading node when the next stream is resolved by a different plugin.
    const detail = own.description.firstChild;
    detail.data = generic;
    onMutation([{ target: detail, addedNodes: [] }]);
    assert.deepEqual(own.copy(), ['Ad-free via plugin', generic]);
    detail.data = cleanFeed;
    onMutation([{ target: detail, addedNodes: [] }]);
    assert.deepEqual(own.copy(), ['Ad-free via CleanFeed', 'CleanFeed resolved this stream']);

    dispose();
    assert.equal(disconnected, true);
    assert.deepEqual(own.copy(), ['Ad-free via plugin', cleanFeed]);
});

test('StreamNook 8.11 shows the lifecycle panel and brands its shield card only during CleanFeed playback', async () => {
    function paragraph(data) {
        const element = { tagName: 'P' };
        const text = { data, nodeType: 3, isConnected: true, parentElement: element };
        element.firstChild = element.lastChild = text;
        return element;
    }
    const title = paragraph('Ad-free');
    const detail = paragraph('Ads are blocked on this stream.');
    const turbo = paragraph('Ad-free via Twitch Turbo');
    title.nextElementSibling = detail;
    turbo.nextElementSibling = paragraph('Playing straight from Twitch.');
    let now = 0;
    const playerEvents = new Map();
    const video = {
        currentSrc: 'player-a', currentTime: 24, duration: Infinity, readyState: 3,
        isConnected: true, paused: false, seeking: false,
        played: { length: 1, start: () => 23, end: () => 24 }, buffered: { length: 1, start: () => 20, end: () => 29 },
        seekable: { length: 1, end: () => 31 },
    };
    const document = {
        documentElement: {},
        addEventListener: (type, handler) => playerEvents.set(type, handler),
        removeEventListener: type => playerEvents.delete(type),
        querySelector: () => video,
        querySelectorAll: () => [title, detail, turbo, turbo.nextElementSibling],
    };
    const pluginId = 'community.mrcool-888.cleanfeed';
    const listeners = new Map();
    const timers = new Set();
    let panel, runtime = 'starting', provider = null;
    const window = {
        addEventListener() {}, removeEventListener() {},
        setTimeout: callback => { timers.add(callback); return callback; },
        clearTimeout: callback => timers.delete(callback),
        __TAURI_INTERNALS__: {
            async invoke(command, args) {
                if (command === 'plugins_list') return [{ id: pluginId, status: { state: runtime } }];
                if (command === 'load_settings') return { cleanfeed_initial_latency_applied: true, video_player: { ll_target_latency: 2 } };
                if (command === 'plugins_invoke_action') {
                    assert.equal(args.action, 'cleanfeed.set-target-latency');
                    assert.equal(args.args.seconds, 2);
                    return;
                }
                assert.equal(command, 'plugins_provides');
                assert.equal(args.feature, 'playback.resolve');
                return provider;
            },
        },
    };
    const api = {
        pluginId, components: {},
        libs: { react: { createElement: (_tag, _props, ...children) => children.flat(Infinity),
            useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() } },
        events: { listen: async (name, handler) => { listeners.set(name, handler); } },
        settings: { registerPanel() {} },
        ui: { registerOverlay() {}, registerSlot: (slot, { Component }) => {
            assert.equal(slot, 'integrations.settings');
            panel = Component;
        } },
    };
    const source = await readFile(new URL('../src/ui.mjs', import.meta.url), 'utf8');
    const dispose = runInNewContext(source.replace(/^export /gm, '') + '\nactivate(api);', {
        document, api, window, localStorage: { getItem: () => 'false' },
        performance: { now: () => now },
        MutationObserver: class { observe() {} disconnect() {} },
    });
    const label = () => panel().join('');
    const heading = () => title.firstChild.data;
    const status = serving => listeners.get('plugin://status')({ plugin_id: pluginId, slot: 'cleanfeed.playback', value: { serving } });
    async function setRuntime(state, selected = provider) {
        runtime = state;
        provider = selected;
        listeners.get('plugin://state-changed')();
        await delay(0);
    }

    await delay(0);
    assert.equal(label(), 'Starting');
    await setRuntime('on', pluginId);
    assert.equal(label(), 'Ready for Twitch live streams');
    assert.equal(heading(), 'Ad-free');

    status(true);
    assert.equal(label(), 'Active on this stream');
    assert.equal(heading(), 'Ad-free via CleanFeed');
    assert.equal(detail.firstChild.data, 'Ads are blocked on this stream.');
    assert.equal(turbo.firstChild.data, 'Ad-free via Twitch Turbo');
    playerEvents.get('playing')({ target: video });
    playerEvents.get('timeupdate')({ target: video });
    assert.equal(video.currentTime, 24, 'a late status leaves playback in place');

    status(false);
    assert.equal(heading(), 'Ad-free');
    status(true);
    [...timers][0]();
    assert.equal(label(), 'Ready for Twitch live streams');
    assert.equal(heading(), 'Ad-free');

    await setRuntime('on', 'community.ad-bypass');
    status(true);
    assert.equal(label(), 'Another playback integration is selected');
    assert.equal(heading(), 'Ad-free');
    video.currentSrc = 'player-b';
    video.currentTime = 27;
    video.played = { length: 0 };
    playerEvents.get('play')({ target: video });
    playerEvents.get('playing')({ target: video });
    assert.equal(video.currentTime, 27, 'startup placement is inactive under another provider');
    await setRuntime('retrying', null);
    assert.equal(label(), 'Restarting');
    await setRuntime('off');
    assert.equal(label(), 'Off');

    await setRuntime('on', pluginId);
    status(true);
    dispose();
    assert.equal(heading(), 'Ad-free');
});

test('the first enable sets one second once and keeps subsequent player settings', async t => {
    const player = { ll_target_latency: 2, autoplay: true, muted: true, max_buffer_length: 120 };
    const settings = { video_player: player, theme: 'dark' };
    const patches = [];
    const targets = [];
    const listeners = new Map();
    const previousWindow = globalThis.window;
    t.after(() => {
        if (previousWindow === undefined) delete globalThis.window;
        else globalThis.window = previousWindow;
    });
    globalThis.window = { __TAURI_INTERNALS__: {
        async invoke(command, args) {
            if (command === 'load_settings') return structuredClone(settings);
            assert.equal(command, 'patch_settings');
            assert.equal(args.source, null);
            patches.push(args.patch);
            Object.assign(settings, args.patch);
        },
    } };
    const api = { events: { async listen(name, callback) {
        listeners.set(name, callback);
        return () => listeners.delete(name);
    } } };
    const first = watchPlayerLatency(api, target => targets.push(target));
    await delay(0);
    assert.deepEqual(patches, [{ cleanfeed_initial_latency_applied: true, video_player: { ...player, ll_target_latency: 1 } }]);
    assert.deepEqual(targets, [1]);
    first.dispose();

    settings.video_player.ll_target_latency = 3.2;
    const next = watchPlayerLatency(api, target => targets.push(target));
    await delay(0);
    assert.equal(patches.length, 1);
    assert.deepEqual(targets, [1, 3.2]);
    settings.video_player.ll_target_latency = null;
    listeners.get('streamnook-settings-updated')({ keys: ['video_player'] });
    await delay(0);
    assert.deepEqual(targets, [1, 3.2, null]);
    next.dispose();
    assert.equal(listeners.size, 0);
});

test('desktop startup reads the current profile target before the UI loads', async t => {
    const profile = await mkdtemp(join(tmpdir(), 'cleanfeed-startup-'));
    t.after(() => rm(profile, { recursive: true, force: true }));
    const dataDir = join(profile, 'plugins', 'community.mrcool-888.cleanfeed', 'data');
    await mkdir(dataDir, { recursive: true });
    const file = join(profile, 'settings.json');
    assert.equal(await readStartupTarget(dataDir), null);
    const settings = { video_player: { ll_target_latency: 4.2 } };
    await writeFile(file, JSON.stringify(settings));
    assert.equal(await readStartupTarget(dataDir), 1, 'the first enable uses the incoming default');

    settings.cleanfeed_initial_latency_applied = true;
    await writeFile(file, JSON.stringify(settings));
    assert.equal(await readStartupTarget(dataDir), 4.2, 'subsequent cold starts respect the saved choice');
    settings.video_player.ll_target_latency = null;
    await writeFile(file, JSON.stringify(settings));
    assert.equal(await readStartupTarget(dataDir), null, 'Auto remains a valid saved choice');
    assert.equal(await readStartupTarget(profile), null);
});

test('the bundled desktop entry speaks protocol v1 without PATH', { timeout: 5000 }, async () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const runtime = join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'path'));
    const child = spawn(runtime, ['src/main.mjs'], { cwd: root, env: { ...env, PATH: '' }, windowsHide: true });
    const exited = once(child, 'close');
    const out = [];
    child.stdout.on('data', chunk => out.push(chunk));
    const message = (method, id, params) => {
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
        return Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]);
    };
    const init = message('initialize', 1, { protocol_version: 1, plugin_id: 'community.mrcool-888.cleanfeed' });
    child.stdin.write(init.subarray(0, 10));
    child.stdin.end(Buffer.concat([init.subarray(10), message('initialized'), message('ping', 2),
        message('invoke_action', 3, { action: 'cleanfeed.set-target-latency', args: { seconds: 1 } }),
        message('shutdown', 4), message('exit')]));
    assert.deepEqual(await exited, [0, null]);
    const responses = Buffer.concat(out).toString().split(/Content-Length: \d+\r\n\r\n/).slice(1).map(JSON.parse);
    assert.deepEqual(responses.map(response => response.result), [{ plugin_version: '2.1.11', hooks: [] }, {}, null, null]);
});
