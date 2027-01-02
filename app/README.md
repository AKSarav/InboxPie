# InboxPie Desktop

A desktop app for **Mac and Windows** that shows what is in your mailbox — who sends the most, what takes the space,
how mail arrives over time — lets you review and clean it up, and lets an AI answer questions over all of your mail.
Everything is stored on your computer.

**Users:** download and guides are at **[inboxpie.com](https://inboxpie.com)** · [Documentation](https://inboxpie.com/docs).
This README is for developers.

> **Desktop app 0.1.0 Beta.** Windows builds are a preview (built on a Mac, not yet tested widely).

## What it reads

InboxPie reads mail over **IMAP**: Gmail, iCloud, Yahoo, Fastmail (app passwords), Microsoft accounts (device-code
sign-in with Microsoft), Proton (via Bridge), any IMAP server.

A sync reads the metadata (sender, subject, date, folder, read state, size) and is incremental: after the first sync
only new mail is fetched. Then, in the background, InboxPie keeps a local copy of your emails' **text** (never
attachments; Trash and Junk skipped): Deep search picks first, then ordinary mail newest first, then mailing lists;
high-volume automated list senders are skipped. AgentChat searches that text locally; until it is downloaded, body
search also runs on the mail server (Gmail `X-GM-RAW`, IMAP `SEARCH BODY`).

**AI models:** local via **Ollama** (any installed model, or any name you add and test), or cloud with your own key:
**OpenAI, Anthropic, Google**, or any **OpenAI-compatible** API (Groq, OpenRouter, …). One model is the default for
AgentChat.

**Deep search** (on by default, Settings → Deep search): add senders, domains or emails, and search also finds them by
meaning. The vectors are made on your computer by small open models (bge-base + bge-reranker via transformers.js,
downloaded once from Hugging Face, about 390 MB, only after you add something). LanceDB has no Intel-Mac build, so
Deep search is off on Intel Macs.

## Where things are

```text
src/
├── main/        # Electron main process: IPC handlers, IMAP, SQLite (FTS5), AI agent, analytics
├── preload/     # exposes window.browser.runtime to the page
└── renderer/    # the UI (plain HTML / CSS / JS, no framework)
shared/          # types shared by main, preload and renderer
scripts/         # renderer-smoke.mjs (headless UI smoke test), build helpers
docs/            # architecture and agent notes, publishing an update
../website/      # inboxpie.com (Vite + React), including the user docs at /docs
```

See [APP_ARCH.md](APP_ARCH.md) for the architecture and the IPC actions.

## Development

Needs **Node.js 20+**. Builds for both platforms are made on a Mac.

```bash
npm install
npm run dev           # Electron with hot reload
npm run typecheck
npm test              # unit tests (vitest)
npm run test:renderer # headless smoke test of the UI (needs Google Chrome)
```

## Build

```bash
npm run build      # compile to out/
npm run pack       # unpacked app in release/
npm run dist       # Mac arm64 + x64 (dmg, zip) and Windows x64 + arm64 (nsis) → release/
npm run dist:mac   # Mac only
npm run dist:win   # Windows only (cross-built; electron-builder fetches wine/NSIS)
```

The builds are **not code-signed**. `scripts/after-pack.cjs` ad-hoc signs the Mac app (without it a downloaded copy
shows "damaged"); users confirm the first launch once (Mac: Privacy & Security → Open Anyway; Windows: More info → Run
anyway). Publishing a release: [docs/UPDATING.md](docs/UPDATING.md).

## Privacy

No telemetry, no InboxPie server, no account. Passwords and API keys are encrypted with Electron `safeStorage` (the
macOS Keychain, or your Windows account). Data lives in `~/.inboxpie`. Only three things leave the computer: the IMAP
connection to your mail provider; at most 300 characters per email to a **cloud** AI model you configured (nothing
with Ollama); and a daily `GET https://inboxpie.com/updates.json` (Settings → Check for updates). Full text:
[inboxpie.com/docs/privacy](https://inboxpie.com/docs/privacy).

## License

GPL-3.0-or-later — see [LICENSE](../LICENSE). The InboxPie name and logo are covered by [TRADEMARKS.md](../TRADEMARKS.md).
