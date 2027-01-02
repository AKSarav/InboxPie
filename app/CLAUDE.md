# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**InboxPie** is a privacy-first email inbox analysis tool with three independent products:

1. **CLI** (Python) — Command-line scanner for Apple Mail metadata (Envelope Index + `.emlx` fallback), generates HTML/CSV/JSON/terminal reports
2. **Thunderbird Extension** (JavaScript/WebExtension) — Interactive dashboard inside Thunderbird; shows PieView, sender/domain/size/timeline views, selection + bulk move/trash
3. **Electron Desktop App** (TypeScript/Node.js, this repo) — Port of the Thunderbird dashboard UI to a native macOS app. Reads mail over **IMAP only** (Gmail, Outlook, iCloud, Yahoo, Fastmail, any IMAP server); Apple Mail and Thunderbird support was removed

The CLI and the add-on scan **metadata only** (sender, subject, date, folder, read status, size). The Electron app syncs metadata, then downloads the **text of every email** in the background (`agent/content-sync.ts`: text parts only; Deep search picks first, then ordinary mail newest first, then mailing-list mail; list mail from a sender with >100 list emails in 30 days — automated notifications — is skipped unless picked (`NOISY_LIST_SENDER_PER_30D`, `getMailsMissingBody`); Trash/Junk skipped, failed ones marked `body_status = 'failed'`), so AgentChat searches bodies locally (`mails_body_fts`); until it finishes, body search also runs on the mail server (Gmail `X-GM-RAW`, IMAP `SEARCH BODY`). **Deep search** (`agent/deep-search.ts`, pref `vector_index_enabled`, default on) embeds only the mail the user added (sender/domain/email rules, `include_for_index`) with a local model (bge-base via transformers.js, restored `embeddings.ts`/`indexer.ts`/`lance-store.ts`); `semantic_search` merges those meaning matches automatically (`relevance: "found by meaning"`). No telemetry; the only data leaving the device are ≤300-char excerpts sent to a cloud AI model the user configured — never used for embeddings.

---

## Development Setup

### CLI (Python)
```bash
cd CLI
python -m venv .venv
source .venv/bin/activate
pip install -e ".[dev]"
```

**Test:** `pytest` (runs tests in `CLI/tests/`)

**Single test:** `pytest tests/test_file.py::test_function`

**Build & publish:** `./build-publish.sh` (Homebrew + PyPI)

### Thunderbird Extension
```bash
# Development: Load via about:debugging
# Tools → Developer Tools → Debug Add-ons → Load Temporary Add-on → select manifest.json
```

**Package release:** `zip -r app@inboxpie.com.xpi manifest.json background.js dashboard/ icons/`

### Electron Desktop App
```bash
cd app
npm install
npm run dev      # Watch mode with hot reload
npm run build    # Compile TypeScript
npm run pack     # Unpacked app
npm run dist     # Signed/notarized DMG (requires Apple cert)
npm run typecheck
npm run test     # vitest — pure aggregation/agent logic (app/src/main/agent/deep-aggregate/tools.test.ts)
```

**Optional: LLM tracing via self-hosted Langfuse.** The agent pipelines (deep-aggregate,
ReAct search, categorising) log prompts/responses to the console by default
(`dev-telemetry.ts`, dev builds only, zero setup). For a real trace tree instead, run
Langfuse yourself (`docker compose up` — see the [Langfuse self-hosting
guide](https://langfuse.com/self-hosting)) and set:
```bash
LANGFUSE_PUBLIC_KEY="pk-lf-..."
LANGFUSE_SECRET_KEY="sk-lf-..."
LANGFUSE_BASE_URL="http://localhost:3000"   # your own instance — never defaults to Langfuse Cloud
```
All three env vars must be set (and the app must be unpackaged) for tracing to turn on —
see `app/src/main/agent/langfuse-telemetry.ts`. Nothing is sent anywhere unless you set
these yourself.

**Optional: OpenTelemetry traces (SigNoz, Jaeger, Tempo).** One trace per AgentChat question:
graph nodes, find/read steps, every DB method and SQL statement, tools and LLM calls (with prompts).
Dev builds only:
```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 npm run dev   # OTEL_SERVICE_NAME defaults to inboxpie-app
```
See `app/src/main/tracing.ts`. SQL/DB spans are recorded only inside a question's trace, not during scans.

---

## Architecture at a Glance

### CLI Data Flow
```
Apple Mail (~Library/Mail/)
  ↓
Scan engine (auto: Envelope Index → fallback to .emlx)
  ↓
models.MessageRecord (dataclass)
  ↓
analytics/aggregations.py (pivot tables, time series)
  ↓
Output drivers (terminal, CSV, JSON, HTML)
```

**Key modules:**
- `sources/scan.py` — Orchestrates index + emlx, returns MessageRecord list
- `sources/envelope_index.py` — SQLite Envelope Index reader
- `sources/emlx.py` — `.emlx` file parser (plist + mailbox format)
- `analytics/aggregations.py` — Domain/sender/size/time pivots
- `output/` — Four output drivers (terminal/CSV/JSON/HTML)

### Thunderbird Extension Structure
```
THUNDERBIRD/
├── manifest.json          # Extension metadata
├── background.js          # Thunderbird API handlers (accounts, messages, moves)
└── dashboard/
    ├── popup.html         # UI root
    ├── dashboard.js       # Interactive charts + table logic (d3.js sunburst)
    └── styles.css
```

**Key entry points:**
- `background.js:getAccounts()` — List mailbox accounts
- `background.js:fetchAllMail()` — Scan + aggregate messages
- `background.js:moveMessagesToFolder()`, `deleteMessages()` — Bulk actions
- `dashboard.js` — Renders charts, handles drill-down, search, and exports

### Electron App Structure
```
app/
├── src/
│   ├── main/
│   │   ├── index.ts           # Electron main (window, IPC listeners)
│   │   ├── mail/
│   │   │   ├── provider.ts    # Mail provider interface
│   │   │   └── imap.ts        # ImapProvider — the only provider (machinery in src/main/imap/)
│   │   └── ipc/
│   │       └── handlers.ts    # IPC handler functions
│   ├── preload/
│   │   └── index.ts           # browser.runtime shim for dashboard.js
│   └── renderer/
│       ├── index.html         # Window root
│       ├── public/dashboard.js # Shared UI from Thunderbird
│       └── styles.css
├── scripts/
│   └── renderer-smoke.mjs    # Headless renderer smoke test (npm run test:renderer)
└── shared/
    └── types.ts              # MessageRecord TypeScript type
```

**Architecture:** Renderer (dashboard.js) → Preload (RPC shim) → Main (IPC handlers) → IMAP provider (in-process)

---

## Key Design Patterns

### Shared UI Between Thunderbird & Electron
The dashboard UI (`dashboard.js`, `styles.css`) is **copied** into both `THUNDERBIRD/dashboard/` and `app/src/renderer/public/`. Changes must be synchronized in both places. The Preload layer in Electron emulates Thunderbird's `browser.runtime` API so the same dashboard code works unchanged.

### In-process syncing in Electron
The Electron app syncs over IMAP in the main process — no Python. Progress is streamed back as events over IPC.

### Analytics and slash-command agents (Electron)
- `src/main/analytics/` counts account-wide numbers in code: DailyPie and Trends (ported from the add-on's
  `dailypie-core.js`), recurring senders with read rate, and cleanup insights. Received mail only (no Trash, Junk,
  Sent or Drafts).
- The DailyPie page (`public/dailypie.js`) draws them over IPC. Contacts (`public/contacts.js`) and the other views
  compute from the loaded, filtered mail in the page, like the add-on.
- New mail: every 5 minutes (pref `new_mail_check`: "5" | "15" | "off"), and after the Mac wakes, `checkNewMail` in
  `ipc/handlers.ts` asks each account's INBOX how far it got (`imap/new-mail.ts`: one STATUS, then a UID search only when
  it moved past the sync watermark). The account on screen gets the popup (`public/newmail.js`, its Sync button runs the sync); other
  accounts are synced in the background (`syncInBackground`), never alongside another sync.
- Updates: 10 s after launch and daily (pref `update_check`, default on) `src/main/updates.ts` fetches
  `https://inboxpie.com/updates.json` and `public/updates.js` shows the popup; the user downloads and replaces the app
  (builds are not code-signed, so no auto-install). All data lives in `~/.inboxpie`, so it survives. Guide: `docs/UPDATING.md`.
- Errors nothing caught (`src/main/net-errors.ts`, installed in `index.ts`) show in the in-app banner, not Electron's crash
  dialog; network ones (a socket timing out after the Mac sleeps) get a calm "lost the connection" line. Timed checks
  skip while `net.isOnline()` is false, and `public/accounts.js` shows an offline line until the network is back.
- Galaxy (`public/galaxy.js`, pref `galaxy_enabled`, off by default; its tab shows only when on) draws the loaded mail
  as an ECharts force graph — you, the top domains, their top senders, coloured by read rate. No model, nothing stored.
- "Sent to: me / CC'd / other" is `mails.addressed`, set at sync from the envelope and backfilled for older mail
  (`backfillAddressed`).
- Agents (`agent/agent-store.ts`, edited in the Agent Hub) with `pipeline: "tools"` (`/cleanup`, `/today`,
  `/unsubscribe`) skip the counting planner and use the analytics tools in `agent/analytics-tools.ts`. Agents with
  `pipeline: "auto"` (`/money`, `/orders`, …) go through the counting pipeline.
- A sync reads every folder except Trash, Spam and Drafts (`imap/fetch.ts foldersToSync`); folders the user removes or
  unticks are remembered (`excluded_folders:<account>`). Sent mail is stored but stays out of the analytics, the page
  and the agent's searches (`RECEIVED_SQL`) — it only feeds reply status: `analytics/replies.ts` links replies through the
  stored In-Reply-To header (`mails.in_reply_to`, backfilled from envelopes) and the `account:Message-ID` mail id, and
  the `reply_status` tool reads ≤300 characters of the user's last reply to tell done / holding reply / waiting on them.
- `select_for_review` never moves mail. It puts ids on the answer, and AgentChat shows "Review N emails".
- Every number an answer states is checked against the table or the tool results (`agent/number-check.ts`). The
  summarizer retries once, then writes the text in code; the ReAct path flags unchecked numbers.

### Import Compatibility (Shared Analytics)
The CLI's analytics module (`CLI/src/inboxpie_cli/analytics/aggregations.py`) and the dashboard's aggregations in `dashboard.js` implement the same pivots separately; the Electron app does not run the CLI.

---

## Critical Files & Responsibilities

| File | Purpose |
|------|---------|
| `CLI/src/inboxpie_cli/models.py` | `MessageRecord` dataclass — canonical message schema for all three products |
| `CLI/src/inboxpie_cli/analytics/aggregations.py` | Domain/sender/size/time pivots — duplicated in `dashboard.js` (should be deduplicated) |
| `THUNDERBIRD/background.js` | Mail API handlers for Thunderbird; IPC surface replicated in Electron `app/src/main/ipc/handlers.ts` |
| `THUNDERBIRD/dashboard/dashboard.js` | Interactive UI (d3.js, charts, search, export); shared with Electron |
| `app/src/preload/index.ts` | Exposes `browser.runtime` API surface to renderer so dashboard.js runs unchanged |

---

## Common Tasks

### Add a New Report Format
1. Create a new output driver in `CLI/src/inboxpie_cli/output/` (e.g. `my_format.py`)
2. Implement the `def write(records, output_path)` interface
3. Register in `CLI/src/inboxpie_cli/cli.py:handle_output()`
4. Add test in `CLI/tests/test_outputs/`

### Add a New Scan Source (e.g., Gmail, O365)
1. Create a provider in `CLI/src/inboxpie_cli/sources/my_provider.py`
2. Return a list of `MessageRecord` objects
3. Register in `CLI/src/inboxpie_cli/sources/scan.py:get_scan_source()`
4. For Electron, add a provider in `app/src/main/mail/` (TypeScript, in-process — see `imap.ts`)

### Sync Dashboard UI Changes
The `dashboard.js` and `styles.css` files are maintained in `THUNDERBIRD/dashboard/` and copied to `app/src/renderer/public/`. When modifying:
1. Update the Thunderbird version first
2. Test in Thunderbird via `about:debugging`
3. Copy the updated files to `app/src/renderer/public/`
4. Rebuild and test the Electron app

### Apple Mail Full Disk Access
CLI scans require **Full Disk Access** for the host application (Terminal/Cursor/VSCode), not inboxpie. Run `inboxpie privacy-settings` to open System Preferences, then enable the detected app. The Electron app reads only IMAP and needs no Full Disk Access.

---

## Testing Strategy

### CLI
- Unit tests in `CLI/tests/` cover models, parsers, and aggregations
- Run all: `pytest`
- Run one file: `pytest tests/test_scan.py`
- Run one test: `pytest tests/test_scan.py::test_envelope_index_parser`

### Thunderbird & Electron
- No automated tests; UI verified manually via `about:debugging` (Thunderbird) or `npm run dev` (Electron)
- Test checklist in `THUNDERBIRD/RELEASE_CHECKLIST.md`

---

## Dependencies & Constraints

| Component | Language | Key Deps | Notes |
|-----------|----------|----------|-------|
| CLI | Python 3.10+ | `typer`, `rich`, `jinja2` | No external network calls |
| Thunderbird | JavaScript | WebExtension API, `d3.js` (inline) | Requires Thunderbird 115+ |
| Electron | TypeScript/Node 20+ | `electron`, `electron-vite`, `electron-builder` | Requires macOS |

---

## Known Limitations & Future Work

- **Analytics duplication:** `CLI/aggregations.py` logic is duplicated in `dashboard.js`. Should extract shared aggregation as a shared module.
- **Electron mail sources:** IMAP only. Local mailboxes (Apple Mail, Thunderbird) were removed; on first launch the app deletes its stored copy of any such account (the mail itself is untouched).

---

## Release Process

### CLI
```bash
cd CLI
./build-publish.sh  # Builds wheel, publishes to PyPI, taps Homebrew
```

### Thunderbird
```bash
zip -r app@inboxpie.com.xpi manifest.json background.js dashboard/ icons/
# Follow THUNDERBIRD/RELEASE_CHECKLIST.md
```

### Electron (macOS + Windows)
```bash
npm run dist       # all: Mac arm64 + x64 (dmg, zip), Windows x64 + arm64 (nsis installers) → release/
npm run dist:mac   # Mac only
npm run dist:win   # Windows only (cross-built from the Mac; electron-builder fetches its own wine/NSIS)
```
Not code-signed. `scripts/after-pack.cjs` ad-hoc signs the Mac app (without it a downloaded copy shows "damaged");
`scripts/fetch-native.mjs` adds LanceDB's Windows packages before packing; `scripts/sharp-stub` replaces `sharp`
(transformers.js imports it, InboxPie never processes images). LanceDB has no Intel-Mac build, so Deep search is off on
Intel Macs (`LANCE_SUPPORTED` in `db/lance-store.ts`). The Windows builds have not been run on Windows yet.
