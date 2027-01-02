# Updating InboxPie

When a new version is out, InboxPie shows a small **"InboxPie x.y.z is available"** box in the top-right corner. Updating takes about a minute, and **you don't lose anything**: your mail, settings, chats and sign-ins are kept.

## Will I lose my data?

No. InboxPie keeps everything in a folder in your home directory (`~/.inboxpie` on Mac, `C:\Users\<you>\.inboxpie` on Windows), **not inside the app**. Replacing the app only replaces the program; the new version opens the same folder and carries on.

## Update on a Mac

1. Click **Download** in the update box (or get it from the [download section](/#download)).
2. **Quit InboxPie** completely: press **⌘Q**.
3. Open the downloaded `.dmg` and drag **InboxPie** onto **Applications**. Choose **Replace** when asked.
4. Open InboxPie. The first time, macOS asks you to confirm the new version: open **System Settings → Privacy & Security** and click **Open Anyway**.

After an update macOS may ask whether InboxPie may use **"InboxPie Safe Storage"** in your Keychain. That key unlocks your saved passwords and AI keys: type your Mac login password and click **Always Allow**. If you click **Deny**, your mail is safe, but you'll need to sign in to your accounts and enter your AI keys again.

## Update on Windows

1. Download the new `.exe` (`win-x64` for most PCs, `win-arm64` for Windows on ARM).
2. Run it. If Windows shows **"Windows protected your PC"**, click **More info → Run anyway**.
3. The installer replaces the old version. Your data is kept.

## Something went wrong?

- **The app won't open:** download it again; the download may have been cut short.
- **I want the previous version back:** download it from the [GitHub Releases page](https://github.com/AKSarav/InboxPie/releases) and install it the same way.
- **I want to remove InboxPie completely:** delete the app, then (only if you want your saved data gone too) delete the `.inboxpie` folder. Your mail on the server is never touched.

## Turning the update check off

**Settings → Check for updates.** When it's on, InboxPie asks `inboxpie.com/updates.json` once a day whether a newer version exists. That request carries nothing about you or your mail.
