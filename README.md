# Twitch CleanFeed for StreamNook

Twitch CleanFeed 2.0.0 brings GiginoTV’s Twitch Adblock engine to StreamNook on Windows x64 and the Android Plugin Preview. It checks multiple public Twitch playback profiles during ad breaks, switches to compatible clean media, and keeps the same player and playlist URL when it switches feeds. [GiginoTV/Twitch-Adblock v1.4.0](https://github.com/GiginoTV/Twitch-Adblock/tree/08373fe5677bf571c6afb208d521fdb8b6363b54)

## Install from Marketplace

- On **Windows x64**, open **Marketplace → Sources → Add source** in StreamNook 8.10.0 or later.
- On **Android**, open **You → Plugins → Sources → Add source** in [StreamNook Plugin Preview](https://github.com/MrCool-888/StreamNook-Android/releases).

Paste the same source URL in either app and confirm the signing key fingerprint shown by StreamNook.

```text
https://raw.githubusercontent.com/MrCool-888/streamnook-cleanfeed/refs/heads/main/index.json
```

Open **Discover**, install **Twitch CleanFeed** from **Twitch CleanFeed by MrCool-888**, then enable it under **Installed**. Disable an existing local copy before installing from the source.

If you already installed CleanFeed from this source, choose **Update** on its **Installed** entry to move to 2.0.0. Reopen any Twitch stream that was already playing.

On Android, you can enter the shared URL again to bring a saved source back into the **Sources** list. If you added the earlier Android-only source, remove that entry after adding the shared URL.

### Install from a ZIP on Windows

Use StreamNook 8.10.0 or later on Windows x64. The ZIP includes the runtime. [Download the Windows ZIP from Releases](https://github.com/MrCool-888/streamnook-cleanfeed/releases/latest)

1. In StreamNook, go to **Settings → Plugins → Sources → Develop** and choose **Register a plugin folder**.
2. Select the folder containing `plugin.toml`. If you downloaded a ZIP, extract it first.
3. Under **Installed**, enable **Twitch CleanFeed**. If another playback resolver is enabled, disable it so StreamNook selects CleanFeed.
4. Open a Twitch live stream. If one is already open, reopen it to activate the plugin for that session.

When upgrading, disable the old copy before registering the new folder. Enable the new copy after registration.

## Ad status on Windows

On StreamNook 8.11, the top-left shield notice reads **Ad-free via CleanFeed** while CleanFeed serves the stream. Under **Settings → Integrations**, Twitch CleanFeed shows when it is ready for Twitch live streams, active on the current stream, or off. StreamNook selects one playback integration at a time.

Open the gear on **Settings → Plugins → Installed → Twitch CleanFeed** and turn on **Show ad status**. **No ads detected** appears at the left edge of the top-right controls whenever the single-stream player menu is visible. The label reads **Blocking ads** when CleanFeed detects ads in the active stream's primary feed or sees them on Twitch's public website feed while StreamNook uses its own feed. Twitch can serve different ads to different sessions. The switch is off by default, and StreamNook remembers your choice.

For broadcasts with multiple resolutions, choose **Source** for the broadcaster's original quality. During an ad break, CleanFeed prefers matching resolution and frame rate when that feed is close to the live edge. It can use a compatible lower rendition. If all available feeds carry ads, playback may buffer until clean segments return. Twitch Turbo and channel subscriptions that already provide ad-free playback use StreamNook's normal path.

## Ad-block notices on Android

A red shield and **Ads blocked by CleanFeed** appear at the top left for four seconds when CleanFeed detects an ad break and delivers fresh clean video. Tap the player to show **Blocking ads** or **No ads detected** at the top right with the playback controls.

Both indicators are on by default. To change them, open **You → Plugins → Installed**, tap the gear for **Twitch CleanFeed**, and switch **Show ad-block notices** on or off. CleanFeed remembers your choice.

## How it works

The shared engine reuses a working backup and checks Source-capable Twitch profiles before profiles with limited quality. The profiles include PlayStation, Android, TV, web, and picture-in-picture. It can try a second compatible rendition from the same profile. When every profile carries ads, it can combine verified live segments from mixed playlists or wait for clean video. Backup requests go directly to Twitch and use anonymous playback tokens. The plugin needs no proxy configuration or access to your Twitch login credentials.

The engine keeps backup video within the selected codec and container so the player can continue decoding. For HEVC or AV1 playback it checks compatible web profiles first. Available quality depends on the clean renditions Twitch supplies.

On Windows, CleanFeed uses StreamNook’s `playback.resolve` hook and gives each rendition a local playlist URL. On Android, StreamNook supplies the player’s playlists through its plugin API. The player downloads video directly from Twitch on both platforms. Starting with Android Plugin Preview 1.0.15, the player moves back toward your chosen live delay after a stall when new segments arrive. [StreamNook playback hooks](https://docs.streamnook.app/api-hooks)

For ad blocking in a browser, use GiginoTV’s original userscript. The standalone Twitch CleanFeed browser repository is archived at v1.2.9. [GiginoTV/Twitch-Adblock](https://github.com/GiginoTV/Twitch-Adblock) · [Browser CleanFeed archive](https://github.com/MrCool-888/twitch-cleanfeed)

Build the Windows ZIP from a source checkout with `.\scripts\package-windows.ps1`. The script downloads and checks the Node.js v24.20.0 Windows x64 binary. Build the Android ZIP with `.\scripts\package-android.ps1 -Esbuild <path-to-esbuild>`. Run the tests from the source folder with `.\runtime\node.exe --test test/*.test.mjs`. [Bundled runtime license and notices](./runtime/LICENSE) · [Node.js distribution files](https://nodejs.org/dist/v24.20.0/)

GiginoTV’s engine is used under the MIT license. CleanFeed and the StreamNook port are distributed under GPL-3.0-only. [GiginoTV MIT license](./GiginoTV-Twitch-Adblock-MIT.txt) · [CleanFeed license](./LICENSE) · [Attribution](./NOTICE)
