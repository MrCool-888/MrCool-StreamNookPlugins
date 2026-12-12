# StreamNook desktop companions

Pick any of these ten optional UI plugins for StreamNook on Windows 8.10.0 or later. Only the two break plugins require Twitch CleanFeed. The other eight work independently. No plugin here makes network requests or needs account credentials.

## Try one

1. Open **Settings → Plugins → Sources → Develop → Register a plugin folder**.
2. Select the individual folder linked below, or extract its development ZIP and select the folder containing `plugin.toml`.
3. Enable it under **Installed**. Open the gear for settings. Commands appear in the command palette. Bind optional shortcuts under **Player** if you want them. The plugins assign none by default.
4. For break events, enable Twitch CleanFeed as your resolver and open a single Twitch live stream. Reopen the stream if you changed resolvers during playback.

These are local development plugins, separate from the signed marketplace package. They do not change the resolver or the Android app.

## Pick a tool

| Plugin | How to use it |
| --- | --- |
| [Break Notices](./break-notices) | See a four-second notice when a detected break starts or ends. Enable **Keep the timer visible** for a running count. |
| [Break History](./break-history) | Check start times, durations and the total for the latest eight intervals. Clearing the list preserves a live interval. |
| [Moment Marks](./moment-marks) | Run **Mark a moment** or bind a key. Label, delete or copy up to 40 highlights in settings. Offsets are elapsed time from the first mark, so they include pauses and cannot be used as exact VOD timestamps. |
| [Chat Drafts](./chat-drafts) | Save up to 12 single-line phrases of 200 characters each. Choose **Insert draft** in the palette to insert one at the cursor in an open chat. You still control sending. |
| [Stream Clocks](./stream-clocks) | Run **Open stream clocks** or use the gear. Compare local time and date with two selectable broadcast regions in a popout. |
| [Screen Shade](./screen-shade) | Run **Apply screen shade** or bind a key. Adjust video brightness from 40% to 100% and optionally add a warm tint. Chat and controls stay bright. |
| [Score Cover](./score-cover) | Run **Show score cover** or bind a key. Manually cover the top or bottom 4–32% of the picture to hide tickers. Check the position before watching a delayed game. |
| [Watch Reminder](./watch-reminder) | Choose a stretch interval in settings. Only active playback in one visible player counts. Reminders leave the video playing. |
| [Playback Health](./playback-health) | Run **Show playback health** for resolution, continuous buffer ahead and frame statistics reported by a single player. |
| [Stall Journal](./stall-journal) | Review the eight latest recovered waits of at least two seconds, with total and longest durations. Skips startup, seeks, pauses and hidden or multiple players. |

### What a break means

Both break plugins work with **Show ad status** switched off. Each starts timing with the first CleanFeed report it receives. CleanFeed can detect ads on a different feed from the one you see, so these times describe the signal and cannot tell you how much video was skipped. Repeated reports extend the same interval. Switching streams or going eight seconds without a report stops the count at the last observation, without an end notice. Android and multistream playback do not provide this signal.

### Local data

The notice timer preference, reminder interval, clock regions and saved drafts use local storage. Phrases are stored as plain text and appear in the palette. Avoid saving sensitive text. Remove a phrase in settings to delete it. Break history, moment marks and stall records stay in memory and disappear when the plugin is disabled or the window closes. Copy the highlights you want to keep before closing.

## Test and package

From the repository root with Node.js 24 and PowerShell, run the companion tests and build separate development ZIPs.

```powershell
node --test "companions/*/test/*.test.mjs"
.\companions\package.ps1
```

Each ZIP in `dist` contains a root manifest, one ES module and the license. StreamNook loads the extracted module directly without a signing key, Node.js runtime or build step.
