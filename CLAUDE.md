# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**InboxPie** is a privacy-first email inbox analysis tool with three independent products in
this repository:

1. **CLI** (Python) — Command-line scanner for Apple Mail metadata (Envelope Index + `.emlx` fallback), generates HTML/CSV/JSON/terminal reports
2. **Thunderbird Extension** (JavaScript/WebExtension) — Interactive dashboard inside Thunderbird; shows PieView, sender/domain/size/timeline views, selection + bulk move/trash
3. **Desktop app** (`app/`, Electron + TypeScript, Mac and Windows) — IMAP only; the Thunderbird dashboard plus AgentChat
   (questions over your mail with a local or cloud model) and Deep search. **See [app/CLAUDE.md](app/CLAUDE.md)** for its
   setup, architecture and rules.

The CLI and the add-on read **metadata only** (sender, subject, date, folder, read status, size) — never message bodies.
The desktop app also stores email text locally for search, and sends at most 300 characters per email to a cloud AI
model the user configured. No telemetry anywhere.

`website/` is inboxpie.com (Vite + React), including the user docs at `/docs` (`website/src/docs/*.md`) and the
app's update feed (`website/public/updates.json`).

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

---

## Key Design Patterns

### Import Compatibility (Shared Analytics)
The analytics module (`CLI/src/inboxpie_cli/analytics/aggregations.py`) is shared logic that the Thunderbird extension's `dashboard.js` duplicates in JavaScript (see Known Limitations).

---

## Critical Files & Responsibilities

| File | Purpose |
|------|---------|
| `CLI/src/inboxpie_cli/models.py` | `MessageRecord` dataclass — canonical message schema shared by both products |
| `CLI/src/inboxpie_cli/analytics/aggregations.py` | Domain/sender/size/time pivots — duplicated in `dashboard.js` (should be deduplicated) |
| `THUNDERBIRD/background.js` | Mail API handlers for Thunderbird |
| `THUNDERBIRD/dashboard/dashboard.js` | Interactive UI (d3.js, charts, search, export) |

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

### Apple Mail Full Disk Access
CLI scans require **Full Disk Access** for the host application (Terminal/Cursor/VSCode), not inboxpie. Run `inboxpie privacy-settings` to open System Preferences, then enable the detected app.

---

## Testing Strategy

### CLI
- Unit tests in `CLI/tests/` cover models, parsers, and aggregations
- Run all: `pytest`
- Run one file: `pytest tests/test_scan.py`
- Run one test: `pytest tests/test_scan.py::test_envelope_index_parser`

### Thunderbird
- No automated tests; UI verified manually via `about:debugging`
- Test checklist in `THUNDERBIRD/RELEASE_CHECKLIST.md`

---

## Dependencies & Constraints

| Component | Language | Key Deps | Notes |
|-----------|----------|----------|-------|
| CLI | Python 3.10+ | `typer`, `rich`, `jinja2` | No external network calls |
| Thunderbird | JavaScript | WebExtension API, `d3.js` (inline) | Requires Thunderbird 115+ |

---

## Known Limitations & Future Work

- **Analytics duplication:** `CLI/aggregations.py` logic is duplicated in `dashboard.js`. Should extract shared aggregation as a shared module.
- **Provider abstraction:** Only Apple Mail is implemented. IMAP / O365 providers are planned.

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
