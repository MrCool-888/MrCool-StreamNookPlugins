// SPDX-License-Identifier: GPL-3.0-only
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { playerTarget } from './ui.mjs';

const PLUGIN_ID = 'community.mrcool-888.cleanfeed';

export function validateTarget(seconds) {
    return Number.isFinite(seconds) && seconds >= 1 && seconds <= 10 ? seconds : null;
}

export async function readStartupTarget(dataDir) {
    if (typeof dataDir !== 'string' || !isAbsolute(dataDir) || basename(dataDir) !== 'data') return null;
    const pluginDir = dirname(dataDir);
    const plugins = dirname(pluginDir);
    if (basename(pluginDir) !== PLUGIN_ID || basename(plugins) !== 'plugins') return null;

    // The host can open a deep-linked stream before its UI module loads. The
    // initialize handshake gives us this profile's plugin data directory, so
    // use the saved target for the first playlist until the UI sends updates.
    try {
        const settings = await readFile(join(dirname(plugins), 'settings.json'), {
            encoding: 'utf8', signal: AbortSignal.timeout(250),
        });
        return validateTarget(playerTarget(JSON.parse(settings)));
    } catch {
        return null;
    }
}
