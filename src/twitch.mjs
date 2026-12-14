// SPDX-License-Identifier: GPL-3.0-only
import { resolve } from './hls.mjs';
import { USHER, MAX_PLAYLIST_BYTES, loadPublicMaster, readMaster } from './twitch-master.mjs';

async function twitchText(input, signal, options = {}) {
    let url = resolve(USHER, input);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    for (let redirects = 0; redirects <= 2; redirects++) {
        const response = await fetch(url, { ...options, signal: timeout, cache: 'no-store', redirect: 'manual' });
        const location = response.headers.get('location');
        if (!options.method && response.status >= 300 && response.status < 400 && location) {
            await response.body?.cancel();
            url = resolve(url, location);
            continue;
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw Object.assign(new Error('Twitch request failed'), { status: response.status });
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
            size += chunk.byteLength;
            if (size > MAX_PLAYLIST_BYTES) throw new Error('Twitch response too large');
            chunks.push(chunk);
        }
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), url };
    }
    throw new Error('Too many Twitch redirects');
}

const publicMaster = (channel, context, signal, codecs) => loadPublicMaster(channel, context, signal, twitchText, codecs);

export { publicMaster, readMaster, twitchText };
