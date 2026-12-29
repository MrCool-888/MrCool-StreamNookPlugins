# StreamNook Plugins

Add one Marketplace source to install and enable any of these plugins individually.

| Plugin | What it does | Platforms |
| --- | --- | --- |
| [Twitch CleanFeed](#twitch-cleanfeed) | Switches to compatible clean media during detected Twitch live ad breaks. | Windows x64, Android Plugin Preview, Linux x64 and ARM64 |
| [Chat Drafts](./companions/README.md#chat-drafts) | Saves reusable chat phrases and inserts one at the cursor for you to send. | Windows x64 |
| [Screen Shade](./companions/README.md#screen-shade) | Dims the video and optionally adds a warm tint while leaving chat and controls bright. | Windows x64 |
| [Watch Reminder](./companions/README.md#watch-reminder) | Shows a stretch reminder after your chosen amount of active viewing time. | Windows x64 |

## Install from Marketplace

- On **Windows x64 or Linux x64/ARM64**, open **Marketplace → Sources → Add source** in StreamNook 8.10.0 or later.
- On **Android**, open **You → Plugins → Sources → Add source** in [StreamNook Plugin Preview](https://github.com/MrCool-888/StreamNook-Android/releases).

Paste the same source URL in either app and confirm the signing key fingerprint shown by StreamNook.

```text
https://raw.githubusercontent.com/MrCool-888/MrCool-StreamNookPlugins/refs/heads/main/index.json
```

Open **Discover** and choose a plugin from **StreamNook Plugins**. Install it, then enable it under **Installed**. Each plugin has its own settings and can run independently. Disable an existing local copy before installing the same plugin from the source.

## Twitch CleanFeed

Twitch CleanFeed 2.0.0 brings GiginoTV’s Twitch Adblock engine to StreamNook. It checks multiple public Twitch playback profiles during ad breaks and keeps the same player and playlist URL when it switches feeds. [GiginoTV/Twitch-Adblock v1.4.0](https://github.com/GiginoTV/Twitch-Adblock/tree/08373fe5677bf571c6afb208d521fdb8b6363b54)

CleanFeed sets StreamNook’s **Target latency** to **1.0 s** the first time it initializes this setting. Later changes in **Settings → Player → Latency & Buffering** are kept. The target controls how much video is buffered ahead of playback. Total delay also depends on Twitch’s publishing schedule, the player and your connection.

CleanFeed 2.1.11 checks again when Twitch finishes sending video before updating its playlist. This helps avoid an extra player reload without increasing the startup buffer or changing your latency setting. On Linux, CleanFeed also retries autoplay once if StreamNook leaves a new live video paused after buffering. It checks the signed-in account locally to preserve chat-only playback on your own channel. The retry skips streams you have already played, manual pauses on the current player, and players with autoplay turned off.

CleanFeed on Windows and Linux keeps video available through short segments and brief playlist delays. On supported streams, it can deliver two-second segments in three pieces and four-second segments in six. It switches to these shorter refills only after finding enough safe video boundaries. When a two-second segment runs long, CleanFeed can send the extra video in a fourth piece without waiting for another full segment.

With one stream open and **Target latency** set between **1 and 2 seconds**, CleanFeed can fetch video while Twitch is still encoding it. When it can split that video, CleanFeed aims to keep about 1.38 seconds buffered at startup. It sets the starting position before the first frame. A target above 2 seconds keeps whole-segment playback.

If a four-second stream opens without early video, CleanFeed keeps up to one full segment plus a small margin to cover the first reload. Once early video arrives, CleanFeed can temporarily play at 1.055× to recover the extra delay or time lost to a stall. It slows back down when the buffer runs low and leaves manual pauses, seeks and speed changes alone. Recovery never jumps the playhead forward.

CleanFeed prepares a backup playlist in parallel, an approach inspired by [AdParry](https://github.com/adparry/adparry/blob/main/extension/src/worker-hook.js). If the main feed stops listing early video, a full-quality backup can supply the missing download hint when the two feeds match. If no compatible feed offers early video, CleanFeed waits for confirmed segments. This can still cause buffering or extra delay.

For Marketplace upgrades, choose **Update** on the **Installed** entry when the new version is available. Reopen any Twitch stream that was already playing.

### Install on Linux

CleanFeed 2.1.11 includes the Linux autoplay fix. The Linux ZIP includes Node.js. Follow the Marketplace instructions above for automatic update checks. For a manual installation, follow the steps below. Use StreamNook 8.10.0 or later on a glibc-based distribution such as Ubuntu or Fedora.

1. Extract the Linux ZIP for your CPU into a permanent folder in your home directory. Choose `linux-x64` for Intel or AMD computers and `linux-arm64` for 64-bit ARM.
2. In the folder containing `plugin.toml`, run `chmod +x runtime/node` if your archive manager dropped the executable permission.
3. In StreamNook, open **Settings → Plugins → Sources → Develop → Register a plugin folder** and select that folder.
4. Enable **Twitch CleanFeed** under **Installed**. Disable any other playback resolver and reopen your Twitch stream.

To build from source with Python 3.11 or later, run `python3 scripts/package-linux.py` for x64 or add `--arch arm64`. The script verifies the Node.js v24.20.0 download and writes the ZIP to `dist/`.

### Install from a ZIP on Windows

Use StreamNook 8.10.0 or later on Windows x64. The ZIP includes the runtime. [CleanFeed releases](https://github.com/MrCool-888/MrCool-StreamNookPlugins/releases)

1. In StreamNook, go to **Settings → Plugins → Sources → Develop** and choose **Register a plugin folder**.
2. Select the folder containing `plugin.toml`. If you downloaded a ZIP, extract it first.
3. Under **Installed**, enable **Twitch CleanFeed**. If another playback resolver is enabled, disable it so StreamNook selects CleanFeed.
4. Open a Twitch live stream. If one is already open, reopen it to activate the plugin for that session.

When upgrading, disable the old copy before registering the new folder. Enable the new copy after registration.

### Ad status on desktop

On StreamNook 8.11, the top-left shield notice reads **Ad-free via CleanFeed** while CleanFeed serves the stream. Under **Settings → Integrations**, Twitch CleanFeed shows when it is ready for Twitch live streams, active on the current stream, or off. StreamNook selects one playback integration at a time.

Open the gear on **Settings → Plugins → Installed → Twitch CleanFeed** and turn on **Show ad status**. **No ads detected** appears at the left edge of the top-right controls whenever the single-stream player menu is visible. The label reads **Blocking ads** when CleanFeed detects ads in the active stream's primary feed or sees them on Twitch's public website feed while StreamNook uses its own feed. Twitch can serve different ads to different sessions. The switch is off by default, and StreamNook remembers your choice.

For broadcasts with multiple resolutions, choose **Source** for the broadcaster’s original quality. During an ad break, CleanFeed prefers the most up-to-date compatible feed and keeps the requested quality when feeds are at nearly the same point. If all available feeds carry ads, playback may buffer until clean segments return. Twitch Turbo and channel subscriptions that already provide ad-free playback use StreamNook's normal path.

### Ad-block notices on Android

A red shield and **Ads blocked by CleanFeed** appear at the top left for four seconds when CleanFeed detects an ad break and delivers fresh clean video. Tap the player to show **Blocking ads** or **No ads detected** at the top right with the playback controls.

Both indicators are on by default. To change them, open **You → Plugins → Installed**, tap the gear for **Twitch CleanFeed**, and switch **Show ad-block notices** on or off. CleanFeed remembers your choice.

### How it works

The shared engine reuses a working backup and checks Source-capable Twitch profiles before profiles with limited quality. The profiles include PlayStation, Android, TV, web, and picture-in-picture. It can try a second compatible rendition from the same profile. When every profile carries ads, it can combine verified live segments from mixed playlists or wait for clean video. Backup requests go directly to Twitch and use anonymous playback tokens. The plugin needs no proxy configuration or access to your Twitch login credentials.

The engine keeps backup video within the selected codec and container so the player can continue decoding. For HEVC or AV1 playback it checks compatible web profiles first. Available quality depends on the clean renditions Twitch supplies.

CleanFeed also checks the media clock when switching profiles, following the recovery changes in [PlugPlayStudio Twitch Adblock v2.1.1](https://github.com/PlugPlayStudio/twitch-adblock/releases/tag/v2.1.1). It can request the first 64 KiB of a segment or initialization file directly from Twitch. If the clocks disagree or repeated backup deliveries leave the player stuck, it temporarily skips that profile and looks for another clean feed.

On Windows and Linux, CleanFeed uses StreamNook’s `playback.resolve` hook and gives each rendition a local playlist URL. For early delivery, CleanFeed fetches video directly from Twitch, separates it at existing media boundaries and serves the pieces over the local connection. At tight latency targets it also serves confirmed two-second segments and their initialization files locally, so the player can start without opening another connection to Twitch. If that download fails, the player can request the confirmed file directly. CleanFeed caches up to four media files in memory and saves no video to disk.

On Android, StreamNook supplies the player’s playlists through its plugin API. The Android player downloads video directly from Twitch. Starting with Android Plugin Preview 1.0.15, the player moves back toward your chosen live delay after a stall when new segments arrive. [StreamNook playback hooks](https://docs.streamnook.app/api-hooks)

For ad blocking in a browser, use GiginoTV’s original userscript. The standalone Twitch CleanFeed browser repository is archived at v1.2.9. [GiginoTV/Twitch-Adblock](https://github.com/GiginoTV/Twitch-Adblock) · [Browser CleanFeed archive](https://github.com/MrCool-888/twitch-cleanfeed)

Build the Windows ZIP from a source checkout with `.\scripts\package-windows.ps1`. The script downloads and checks the Node.js v24.20.0 Windows x64 binary. Build the Android ZIP with `.\scripts\package-android.ps1 -Esbuild <path-to-esbuild>`. Run the tests from the source folder with `.\runtime\node.exe --test test/*.test.mjs`. [Bundled runtime license and notices](./runtime/LICENSE) · [Node.js distribution files](https://nodejs.org/dist/v24.20.0/)

GiginoTV’s engine is used under the MIT license. CleanFeed and the StreamNook port are distributed under GPL-3.0-only. [GiginoTV MIT license](./GiginoTV-Twitch-Adblock-MIT.txt) · [CleanFeed license](./LICENSE) · [Attribution](./NOTICE)

## Contributors

[SDrifter](https://github.com/SDrifter) created Chat Drafts, Screen Shade, and Watch Reminder. The published packages use this repository’s signing key. [Original contribution](https://github.com/MrCool-888/MrCool-StreamNookPlugins/pull/1)
