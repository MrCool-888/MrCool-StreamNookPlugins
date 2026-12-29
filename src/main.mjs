// SPDX-License-Identifier: GPL-3.0-only
import { startPlaybackServer } from './playback.mjs';
import { readStartupTarget, validateTarget } from './startup.mjs';

const VERSION = '2.1.11';
const FRAME_LIMIT = 4 * 1024 * 1024;

async function* readFrames(input) {
    let buffer = Buffer.alloc(0);
    for await (const chunk of input) {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length) {
            const headerEnd = buffer.indexOf('\r\n\r\n');
            if (headerEnd < 0) {
                if (buffer.length > 64) throw new Error('Invalid RPC header');
                break;
            }
            const header = /^Content-Length: (\d+)$/i.exec(buffer.subarray(0, headerEnd).toString('ascii'));
            const length = Number(header?.[1]);
            if (!(length > 0 && length <= FRAME_LIMIT)) throw new Error('Invalid RPC length');
            const start = headerEnd + 4;
            if (buffer.length < start + length) break;
            const message = JSON.parse(buffer.subarray(start, start + length).toString('utf8'));
            buffer = buffer.subarray(start + length);
            if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') throw new Error('Invalid RPC message');
            yield message;
        }
    }
}

function send(id, fields) {
    const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, ...fields }));
    process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + payload.length + '\r\n\r\n'), payload]));
}

function setStatus(slot, value) {
    send(undefined, { method: 'set_status', params: { slot, value } });
}

let targetLatency = null;
const playback = await startPlaybackServer({
    getTargetLatency: () => targetLatency,
    onAdStatus: value => setStatus('cleanfeed.ad-status', value),
    reportStartupChannel: process.platform === 'linux',
    onPlaybackStatus: value => setStatus('cleanfeed.playback', value),
});
let stopped;
function stop() {
    stopped ??= playback.close();
    return stopped;
}

try {
    for await (const { id, method, params } of readFrames(process.stdin)) {
        if (method === 'exit' && id === undefined) break;
        if (id === undefined) continue;
        switch (method) {
            case 'initialize':
                if (params?.protocol_version === 1) {
                    targetLatency = await readStartupTarget(params.data_dir);
                    send(id, { result: { plugin_version: VERSION, hooks: [] } });
                } else {
                    send(id, { error: { code: -32602, message: 'Requires StreamNook plugin protocol v1' } });
                }
                break;
            case 'ping':
                send(id, { result: {} });
                break;
            case 'invoke_action':
                if (params?.action === 'playback.resolve') {
                    // A slow Twitch request cannot delay an unrelated plugin heartbeat.
                    playback.resolve(params.args)
                        .then(result => send(id, { result }))
                        .catch(() => send(id, { result: { declined: true } }));
                } else if (params?.action === 'playback.ended') {
                    playback.end(params.args);
                    send(id, { result: null });
                } else if (params?.action === 'cleanfeed.stalled') {
                    playback.stalled(params.args);
                    send(id, { result: null });
                } else if (params?.action === 'cleanfeed.set-target-latency') {
                    targetLatency = validateTarget(params.args?.seconds);
                    send(id, { result: null });
                } else {
                    send(id, { error: { code: -32601, message: 'Unknown action' } });
                }
                break;
            case 'shutdown':
                await stop();
                send(id, { result: null });
                break;
            default:
                send(id, { error: { code: -32601, message: 'Unknown method' } });
        }
    }
} catch {
    console.error('Twitch CleanFeed stopped after a plugin protocol error.');
    process.exitCode = 1;
} finally {
    await stop();
}
