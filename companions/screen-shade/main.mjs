// SPDX-License-Identifier: GPL-3.0-only
// Only style the picture. The player controls, chat and native notices stay bright.
export function activate(api) {
    const { createElement: h, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, SettingsBlock, Slider, Toggle } = api.components;
    const listeners = new Set();
    let state = { enabled: false, brightness: 80, warm: false };

    function update(changes) {
        state = { ...state, ...changes };
        for (const refresh of listeners) refresh();
    }
    function subscribe(refresh) {
        listeners.add(refresh);
        return () => listeners.delete(refresh);
    }
    function useShade() {
        return useSyncExternalStore(subscribe, () => state);
    }
    function toggle() {
        update({ enabled: !state.enabled });
    }
    api.commands.registerPaletteItems(() => [{
        id: 'sdrifter.screen-shade.toggle',
        title: state.enabled ? 'Remove screen shade' : 'Apply screen shade',
        subtitle: 'Adjust video brightness without dimming chat or controls',
        keywords: 'night mode brightness warmth dim player',
        run: toggle,
    }]);
    api.commands.registerKeybinding({
        id: 'sdrifter.screen-shade.toggle', label: 'Toggle screen shade',
        category: 'Player', defaultBindings: [], run: toggle,
    });
    api.ui.registerOverlay({
        id: 'screen-shade',
        Component: function Shade() {
            const { enabled, brightness, warm } = useShade();
            if (!enabled) return null;
            const filter = 'brightness(' + brightness + '%)' + (warm ? ' sepia(24%)' : '');
            // Scoped CSS follows player replacements and vanishes when the host unmounts it.
            return h('style', null, '.video-player-container video { filter: ' + filter + '; }');
        },
    });
    api.settings.registerPanel(function ShadeSettings() {
        const { enabled, brightness, warm } = useShade();
        return h('div', null,
            h(SettingsRow, { label: 'Screen shade', description: 'Only the video changes. You can also set a shortcut under Player.' },
                h(Toggle, { enabled, ariaLabel: 'Screen shade', onChange: toggle })),
            h(SettingsBlock, { label: 'Video brightness' },
                h(Slider, { value: brightness, min: 40, max: 100, step: 5, unit: '%',
                    onChange(value) {
                        if (Number.isFinite(value)) update({ brightness: Math.max(40, Math.min(100, value)) });
                    } })),
            h(SettingsRow, { label: 'Warm tint' },
                h(Toggle, { enabled: warm, ariaLabel: 'Warm tint', onChange: () => update({ warm: !warm }) })));
    });
}
