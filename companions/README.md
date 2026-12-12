# CleanFeed desktop companions

These optional UI plugins listen to Twitch CleanFeed on StreamNook for Windows 8.10.0 or later. You can use either one or both. They do not replace CleanFeed, access your Twitch account, request playlists, or modify playback.

## Try a plugin

1. Install and enable **Twitch CleanFeed**. Leave it selected as the playback resolver.
2. Open **Settings → Plugins → Sources → Develop → Register a plugin folder**. Select [break-notices](./break-notices) or [break-history](./break-history) from this checkout. Each has its own `plugin.toml`.
3. Enable the companion under **Installed**. Open its gear to change the timer setting or view the history.
4. Watch a single Twitch live stream resolved by CleanFeed. If the stream was already open when you enabled the resolver, reopen it.

The companions are separate from the signed marketplace package. They need the desktop status signal. Android and multistream playback do not provide it.

## What you’ll see

**Break Notices** displays a four-second message inside the player when CleanFeed detects a break. The end notice includes the observed duration. Turn on **Keep the timer visible** to follow elapsed time as reports arrive. Only this preference is stored locally. The notices are click-through and do not require the player menu to be open.

**Break History** shows start times in your local time zone and durations in minutes and seconds. The total covers the latest eight intervals. **Clear history** keeps a live interval until it finishes. Disabling the companion or closing the window clears the history. Channel names and viewing history are never saved.

The clock starts with the first report a companion receives. CleanFeed can detect ads on a different feed from the one you see, so these times describe the signal and cannot tell you how much video was skipped. Repeated reports extend the same interval. Switching streams or going eight seconds without a report stops the count at the last observation, without an end notice.

## Test and package

From the repository root, run the tests with Node.js 24 and build the two development ZIPs with PowerShell.

```powershell
node --test companions/break-notices/test/notices.test.mjs companions/break-history/test/history.test.mjs
.\companions\package.ps1
```

Each ZIP in `dist` contains a root manifest, one ES module and the license. Extract it before registering its folder. No signing key, Node.js runtime or build step is needed to run either module inside StreamNook.
