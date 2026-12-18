// SPDX-License-Identifier: GPL-3.0-only
// Public playback profiles adapt GiginoTV/Twitch-Adblock v1.4.0. See NOTICE.
import { attributes, parse } from './hls.mjs';

const USHER = 'https://usher.ttvnw.net/';
const MAX_PLAYLIST_BYTES = 512 * 1024;
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const ANDROID_CLIENT_ID = 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp';
const TV_CLIENT_ID = 'ue6666qo983tsx6so1t0vnawi233wa';
const BACKUP_PROFILES = Object.freeze([
    'site-ps4', 'picture-by-picture-web', 'mobile_feed', 'popout', 'mobile_web',
    'picture-by-picture-android', 'site-android', 'frontpage', 'channel_home_live',
    'embed-tv', 'autoplay', 'embed-limited',
]);
const TOKEN_QUERY = 'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
    ' streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature __typename }' +
    ' videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) { value signature __typename } }';

// Contexts emitted by the existing player and the upstream backup waterfall.
// The Android app uses its public client id; no account or device identifiers
// are sent. Site/embed/popout stay web profiles for the current callers.
const PROFILES = Object.freeze({
    'site-ps4': { clientId: WEB_CLIENT_ID, platform: 'ps4', playerType: 'site', allowSource: true },
    'picture-by-picture-web': { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'picture-by-picture', allowSource: true },
    mobile_feed: { clientId: ANDROID_CLIENT_ID, platform: 'android', playerType: 'mobile_feed', allowSource: true },
    popout: { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'popout', allowSource: true },
    mobile_web: { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'mobile_web', allowSource: true },
    'picture-by-picture-android': { clientId: ANDROID_CLIENT_ID, platform: 'android', playerType: 'picture-by-picture', allowSource: true },
    'site-android': { clientId: ANDROID_CLIENT_ID, platform: 'android', playerType: 'site', allowSource: true },
    frontpage: { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'frontpage', allowSource: true },
    channel_home_live: { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'channel_home_live', allowSource: true },
    'embed-tv': { clientId: TV_CLIENT_ID, platform: 'web', playerType: 'embed', allowSource: false },
    autoplay: { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'autoplay', allowSource: false },
    'embed-limited': { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'embed', allowSource: false },
    site: { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'site', allowSource: true },
    embed: { clientId: WEB_CLIENT_ID, platform: 'web', playerType: 'embed', allowSource: true },
});

function getPublicProfile(context) {
    return Object.hasOwn(PROFILES, context) ? { ...PROFILES[context] } : null;
}

function readMaster(text, base = USHER) {
    if (typeof text !== 'string' || text.length > MAX_PLAYLIST_BYTES) return null;
    const playlist = parse(text, base);
    if (!playlist.supported || playlist.ads || !playlist.variants.length || playlist.segments.length) return null;
    // Keep the quality labels and in-band groups the native StreamNook resolver reads.
    const groups = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line.startsWith('#EXT-X-MEDIA:')) continue;
        let group;
        try { group = attributes(line.slice('#EXT-X-MEDIA:'.length)); }
        catch { return null; }
        if (group.URI) return null;
        groups.push(line);
    }
    return { groups, variants: playlist.variants };
}

function selectQuality(master, quality) {
    const requested = typeof quality === 'string' ? quality.trim().toLowerCase() : '';
    const videos = master.variants.filter(variant => variant.height > 0);
    const variants = [...(videos.length ? videos : master.variants)].sort((a, b) =>
        a.height - b.height || a.width - b.width || a.frameRate - b.frameRate || a.bandwidth - b.bandwidth);
    if (!variants.length) return null;
    if (requested === 'audio_only') return master.variants.find(variant => variant.height === 0) ?? variants[0];
    if (requested === 'worst') return variants[0];
    const match = /^(\d{3,4})(?:p(\d{2,3})?)?\b/.exec(requested);
    if (!match) return variants.at(-1);
    const height = Number(match[1]);
    const fps = Number(match[2] || 0);
    return variants.findLast(variant => variant.height <= height && (!fps || variant.frameRate <= fps)) ?? variants[0];
}

async function loadPublicMaster(channel, context, signal, readText, supportedCodecs) {
    const profile = getPublicProfile(context);
    if (!profile || typeof channel !== 'string' || !/^[a-z0-9_]{1,25}$/.test(channel)) return null;
    const { text: json } = await readText('https://gql.twitch.tv/gql', signal, {
        method: 'POST',
        headers: { 'Client-ID': profile.clientId, 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({
            operationName: 'PlaybackAccessToken_Template',
            variables: { login: channel, isLive: true, vodID: '', isVod: false, playerType: profile.playerType, platform: profile.platform },
            query: TOKEN_QUERY,
        }),
    });
    const token = JSON.parse(json)?.data?.streamPlaybackAccessToken;
    if (typeof token?.signature !== 'string' || typeof token?.value !== 'string') return null;
    const url = new URL('api/v2/channel/hls/' + channel + '.m3u8', USHER);
    url.search = new URLSearchParams({
        sig: token.signature,
        token: token.value,
        player_type: profile.playerType,
        allow_source: String(profile.allowSource),
        allow_audio_only: 'true',
        allow_4k: 'true',
        fast_bread: 'true',
        player_backend: 'mediaplayer',
        cdm: 'wv',
        player: profile.platform === 'android' ? 'twitchandroid' : 'twitchweb',
        p: String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000),
    });
    if (supportedCodecs) url.searchParams.set('supported_codecs', supportedCodecs);
    const playback = await readText(url.href, signal);
    return readMaster(playback.text, playback.url);
}

export { USHER, MAX_PLAYLIST_BYTES, BACKUP_PROFILES, getPublicProfile, loadPublicMaster, readMaster, selectQuality };
