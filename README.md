# Twitch CleanFeed for StreamNook

A StreamNook plugin for Twitch live playback on Windows x64 and the StreamNook Android Plugin Preview. It filters detected ads from HLS playlists and uses clean public Twitch feeds during breaks. The playlist URL stays stable during a handoff.

## Install from Marketplace

- On **Windows x64**, open **Marketplace → Sources → Add source** in StreamNook 8.10.0 or later.
- On **Android**, open **You → Plugins → Sources → Add source** in [StreamNook Plugin Preview](https://github.com/MrCool-888/StreamNook-Android/releases).

Paste the same source URL in either app and confirm the signing key fingerprint shown by StreamNook.

```text
https://raw.githubusercontent.com/MrCool-888/streamnook-cleanfeed/refs/heads/main/index.json
```

Open **Discover**, install **Twitch CleanFeed** from **Twitch CleanFeed by MrCool-888**, then enable it under **Installed**. Disable an existing local copy before installing from the source.

On Android, you can enter the shared URL again to bring a saved source back into the **Sources** list. If you added the earlier Android-only source, remove that entry after adding the shared URL.

### Install from a ZIP on Windows

Use StreamNook 8.10.0 or later on Windows x64. The ZIP includes the runtime. [Download the Windows ZIP from Releases](https://github.com/MrCool-888/streamnook-cleanfeed/releases/latest)

1. In StreamNook, go to **Settings → Plugins → Sources → Develop** and choose **Register a plugin folder**.
2. Select the folder containing `plugin.toml`. If you downloaded a ZIP, extract it first.
3. Under **Installed**, enable **Twitch CleanFeed**. If another playback resolver is enabled, disable it so StreamNook selects CleanFeed.
4. Open a Twitch live stream. If one is already open, reopen it to activate the plugin for that session.

When upgrading, disable the old copy before registering the new folder. Enable the new copy after registration.

## Ad status on Windows

When CleanFeed resolves a stream, StreamNook's playback notice reads **Ad-free via CleanFeed** and **CleanFeed resolved this stream**.

Open the gear on **Settings → Plugins → Installed → Twitch CleanFeed** and turn on **Show ad status**. **No ads detected** appears at the left edge of the top-right controls whenever the single-stream player menu is visible. The label reads **Blocking ads** when CleanFeed detects ads in the active stream's primary feed or sees them on Twitch's public website feed while StreamNook uses its own feed. Twitch can serve different ads to different sessions. The switch is off by default, and StreamNook remembers your choice.

For broadcasts with multiple resolutions, choose **Source** for the broadcaster's original quality. During an ad break, CleanFeed prefers matching resolution and frame rate when that feed is close to the live edge. It can use a compatible lower rendition. If all available feeds carry ads, playback may buffer until clean segments return. Twitch Turbo and channel subscriptions that already provide ad-free playback use StreamNook's normal path.

### Optional desktop companions

Two separate UI plugins can read CleanFeed’s status while you watch a single Twitch live stream on Windows. **Break Notices** briefly shows when a detected break starts and ends, with an optional timer. **Break History** keeps the latest eight intervals in the current window. Both work with **Show ad status** switched off. See the [companion setup guide](./companions/README.md) to try either one from a source checkout.

## Ad-block notices on Android

A red shield and **Ads blocked by CleanFeed** appear at the top left for four seconds when CleanFeed detects an ad break and delivers fresh clean video. Tap the player to show **Blocking ads** or **No ads detected** at the top right with the playback controls.

Both indicators are on by default. To change them, open **You → Plugins → Installed**, tap the gear for **Twitch CleanFeed**, and switch **Show ad-block notices** on or off. CleanFeed remembers your choice.

## How it works

On Windows, the process plugin uses StreamNook's `playback.resolve` hook. It retains the quality ladder received from the host and gives each rendition a loopback media URL. Behind that URL, CleanFeed keeps a forward-only playlist and switches between compatible feeds. A verified recent backup can keep the player moving while the primary playlist refresh is pending. It warms the public embed feed and refreshes the active backup once a handoff occurs. It uses no account credential grants or third-party playback service. [StreamNook playback hooks](https://docs.streamnook.app/api-hooks)

On Android, the plugin keeps backup playlists ready inside StreamNook and switches when one can supply newer clean video. The player downloads complete segments directly from Twitch. Starting with Android Plugin Preview 1.0.15, the player moves back toward your chosen live delay after a stall when new segments arrive.

Build the ZIP from a source checkout with `.\scripts\package-windows.ps1`. The script downloads and checks the Node.js v24.20.0 Windows x64 binary. Run the checks with `.\runtime\node.exe --test` from the source folder. See [runtime/LICENSE](./runtime/LICENSE) for the bundled runtime's license and third-party notices. [Node.js distribution files](https://nodejs.org/dist/v24.20.0/)

Verified on Windows with StreamNook 8.10.0. The plugin returned advancing 1080p video during a real preroll, and StreamNook's relay served decodable 1080p60 Source video. The automated tests cover switching feeds and returning to native playback through the same URL.

Adapted from Twitch CleanFeed with playback improvements through v1.2.8. See [LICENSE](./LICENSE), [NOTICE](./NOTICE), and [TwitchAdBlock-MIT.txt](./TwitchAdBlock-MIT.txt) for attribution and terms. [Twitch CleanFeed v1.2.8](https://github.com/MrCool-888/twitch-cleanfeed/tree/v1.2.8)
