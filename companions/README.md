# Chat Drafts, Screen Shade, and Watch Reminder

Install each plugin separately from the [StreamNook Plugins Marketplace source](../README.md#install-from-marketplace). These plugins run on StreamNook 8.10.0 or later on Windows x64.

## Chat Drafts

Use the plugin’s settings to save up to 12 single-line phrases of 200 characters each. With a chat open, choose **Insert draft** in the command palette to insert a phrase at the cursor. You control when it sends. The phrases live in plain text on this device. Remove a phrase in settings to delete it.

## Screen Shade

Run **Apply screen shade** in the command palette. Use the plugin’s settings to choose a brightness between 40% and 100% and add a warm tint. You can assign a shortcut under **Player**. Chat and player controls keep their normal brightness.

## Watch Reminder

Choose a stretch interval in the plugin’s settings. Time counts while one visible stream is actively playing. A reminder appears on the player and playback continues. Set the interval to **Off** to stop reminders.

## Test and package

Run these commands from the repository root with Node.js 24 and PowerShell.

```powershell
node --test "companions/*/test/*.test.mjs"
.\companions\package.ps1
```

Each ZIP in `dist/companions` contains one plugin. For local development, register the individual plugin folder through **Settings → Plugins → Sources → Develop → Register a plugin folder**, then enable it under **Installed**.
