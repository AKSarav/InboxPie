# Getting started

InboxPie is a desktop app for Mac and Windows. It connects to your mailbox, shows you what is in it, and lets you ask questions about your mail. Your mail is stored on your own computer.

> **Beta.** This is the InboxPie desktop app 0.1.0 Beta. It works, but you may hit rough edges. Please [report anything odd](https://github.com/AKSarav/InboxPie/issues).

## 1. Download

Go to the [download section](/#download) and pick your computer:

| Computer | File |
|---|---|
| Mac with Apple Silicon (M1 and later) | `InboxPie-…-mac-arm64.dmg` |
| Intel Mac | `InboxPie-…-mac-x64.dmg` |
| Windows PC (most PCs) | `InboxPie-…-win-x64.exe` |
| Windows on ARM (e.g. Snapdragon laptops) | `InboxPie-…-win-arm64.exe` |

Not sure which Mac you have? Click the Apple menu → **About This Mac**. "Apple M1/M2/M3/M4" means Apple Silicon; "Intel" means Intel.

> Windows builds are a **preview**: they have not been tested widely yet.

> **Download InboxPie only from [inboxpie.com](https://inboxpie.com/#download) or [github.com/AKSarav/InboxPie/releases](https://github.com/AKSarav/InboxPie/releases).** It isn't distributed anywhere else. A copy from another site may be tampered with.

### Check your download (optional)

Each release lists a **SHA256SUMS.txt** file with a fingerprint for every installer. To check yours:

- **Mac:** in Terminal, run `shasum -a 256 ~/Downloads/InboxPie-*.dmg`
- **Windows:** in PowerShell, run `Get-FileHash $HOME\Downloads\InboxPie-*.exe`

The long code it prints must match the line for that file in SHA256SUMS.txt on the [GitHub release page](https://github.com/AKSarav/InboxPie/releases). If it doesn't, delete the file and download it again from the links above.

## 2. Install and open it

**Mac:** open the `.dmg` and drag **InboxPie** onto **Applications**. Open it from Applications.

InboxPie is free and not signed with a paid Apple certificate, so the first time macOS may say it can't check the app. Open **System Settings → Privacy & Security**, scroll down and click **Open Anyway**. You only do this once.

**Windows:** run the `.exe`. If Windows shows **"Windows protected your PC"**, click **More info → Run anyway**.

## 3. Connect your first mailbox

Click **Add account** and pick your provider: Gmail, Microsoft (Outlook), iCloud, Yahoo, Fastmail, Proton (via Bridge) or any other IMAP mail. Each one shows step-by-step instructions. See [Connect your mail](/docs/connect) for details.

## 4. The first sync

InboxPie reads the list of your emails: sender, subject, date, folder, read or unread, size. A large mailbox (100,000 emails) can take a while the first time; after that only new mail is fetched.

As soon as the sync finishes you can explore your [analytics](/docs/analytics). In the background, InboxPie then keeps a copy of your emails' **text** (never attachments) so you can [ask questions](/docs/ask) about what is inside them.

## What next

- [See what's in your inbox](/docs/analytics)
- [Clean up safely](/docs/cleanup)
- [Ask your inbox anything](/docs/ask)
