// SPDX-License-Identifier: GPL-3.0-only
const COMMAND = 'community.sdrifter.score-cover.toggle';

export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, SettingsBlock, Slider, Toggle } = api.components;
    const listeners = new Set();
    let state = { enabled: false, top: false, height: 12 };

    function subscribe(refresh) {
        listeners.add(refresh);
        return () => listeners.delete(refresh);
    }
    function useCover() {
        return useSyncExternalStore(subscribe, () => state);
    }
    function update(changes) {
        state = { ...state, ...changes };
        for (const refresh of listeners) refresh();
    }
    function toggle() {
        update({ enabled: !state.enabled });
    }

    api.commands.registerPaletteItems(() => [{
        id: COMMAND,
        title: state.enabled ? 'Remove score cover' : 'Show score cover',
        subtitle: 'Hide sports and esports tickers along the ' + (state.top ? 'top' : 'bottom') + ' edge',
        keywords: 'spoilers scores sports esports ticker scoreboard mask',
        run: toggle,
    }]);
    api.commands.registerKeybinding({
        id: COMMAND, label: 'Toggle score cover', category: 'Player', defaultBindings: [], run: toggle,
    });

    api.ui.registerOverlay({
        id: 'score-cover',
        Component: function ScoreCover() {
            const { enabled, top, height } = useCover();
            if (!enabled) return null;
            // Keep the strip inside Plyr's fullscreen root and below its control bar.
            // Fall back to the player surface when no Plyr wrapper is present.
            const edge = top ? 'top' : 'bottom';
            return h('style', null, '.video-player-container .plyr__video-wrapper::after, ' +
                '.video-player-container:not(:has(.plyr))::after { content: ""; position: absolute; ' +
                'inset-inline: 0; ' + edge + ': 0; height: ' + height + '%; background: #0d0f14; ' +
                'pointer-events: none; z-index: 2; }');
        },
    });
    api.settings.registerPanel(function ScoreCoverSettings() {
        const { enabled, top, height } = useCover();
        return h('div', null,
            h(SettingsRow, { label: 'Score cover', description: 'Hide a ticker without blocking player controls.' },
                h(Toggle, { enabled, ariaLabel: 'Score cover', onChange: toggle })),
            h(SettingsRow, { label: 'Cover the top edge', description: 'Leave off to cover the bottom edge.' },
                h(Toggle, { enabled: top, ariaLabel: 'Cover the top edge', onChange: () => update({ top: !top }) })),
            h(SettingsBlock, { label: 'Cover height' },
                h(Slider, { value: height, min: 4, max: 32, step: 2, unit: '%',
                    onChange(value) {
                        if (Number.isFinite(value)) update({ height: Math.max(4, Math.min(32, Math.round(value))) });
                    } })));
    });
    // StreamNook unmounts both components on unload, removing their subscriptions
    // and the scoped stylesheet. No observers, timers or saved settings are needed.
}
