

<p align="center">
  <img src="website/public/logo.png" width="96" alt="InboxPie logo">
</p>

<h1 align="center">InboxPie</h1>

<p align="center">
  <b>See more. Ask more. From your inbox.</b><br>
  Open-source email analytics and intelligence: visualize, analyze, ask and act on your mail, privately on your own computer.
</p>

<p align="center">
  <a href="https://inboxpie.com/#download"><img src="https://img.shields.io/badge/Download-Mac%20%7C%20Windows-6366f1?style=for-the-badge" alt="Download for Mac and Windows"></a>
  <a href="https://addons.thunderbird.net/en-US/thunderbird/addon/inboxpie/"><img src="https://img.shields.io/badge/Thunderbird-add--on-0a84ff?style=for-the-badge&logo=thunderbird&logoColor=white" alt="Thunderbird add-on"></a>
  <a href="https://inboxpie.com/docs"><img src="https://img.shields.io/badge/Docs-inboxpie.com-334155?style=for-the-badge" alt="Documentation"></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-GPL--3.0--or--later-059669" alt="GPL-3.0-or-later license">
  <img src="https://img.shields.io/github/stars/AKSarav/InboxPie?color=d97706" alt="GitHub stars">
  <img src="https://img.shields.io/badge/desktop%20app-0.1.0%20beta-6366f1" alt="Desktop app 0.1.0 beta">
  <img src="https://img.shields.io/badge/telemetry-none-0f172a" alt="No telemetry">
</p>

<p align="center">
  <b>✓ Free</b> &nbsp;·&nbsp; <b>&lt;&gt; Open source</b> &nbsp;·&nbsp; <b>🔒 Local: your mail stays on your computer</b><br>
  Works with Gmail · Outlook · iCloud · Yahoo · Fastmail · any IMAP mail
</p>

<p align="center">
  <img src="website/public/screens/pieview.png" width="900" alt="PieView: your mail by year, month and sender">
</p>

| Daily overview | Who sends you mail |
|---|---|
| <img src="website/public/screens/dailypie.png" alt="DailyPie: today's and yesterday's mail"> | <img src="website/public/screens/by-sender.png" alt="By sender view"> |
| **Your mail, by when it arrived** | **Galaxy: your mail as a star map** |
| <img src="website/public/screens/browse.png" alt="Browse view grouped by when"> | <img src="website/public/screens/galaxy.png" alt="Galaxy view"> |

<sub>Screenshots use made-up mail.</sub>

### Ask your inbox

Ask questions in plain language, like *"How much did I spend on my credit card each month?"* or *"What did David say about the project two weeks ago?"*. InboxPie answers with charts, tables and summaries, and lists the **source emails** so you can check. Use a local model (Ollama, where nothing leaves your computer) or your own key for OpenAI, Anthropic, Google or any OpenAI-compatible API.

## Choose your path

| | [**Desktop App**](app/) · *new, beta* | [**Thunderbird Extension**](THUNDERBIRD/) | [**CLI**](CLI/) |
|---|---|---|---|
| **For** | Anyone with Gmail, Outlook, iCloud, Yahoo, Fastmail or any IMAP mail, on Mac or Windows | Thunderbird users who want a dashboard inside their mail client | macOS users with Apple Mail who want reports from the terminal |
| **You get** | PieView, senders, domains, size, Timeline, DailyPie, Trends, Browse, review-then-clean-up, and **AgentChat**: ask questions and get charts, tables and summaries with source emails | PieView, Timeline, sender/domain/size views, and bulk cleanup with review | Terminal, CSV, JSON and HTML reports from a local scan |
| **AI** | Local (Ollama) or your own key (OpenAI, Anthropic, Google, OpenAI-compatible) | — | — |
| **Version** | 0.1.0 Beta | 1.0.6 | 1.0.3 |
| **Get it** | [Download](https://inboxpie.com/#download) (Mac, Windows preview) | [Thunderbird Add-ons](https://addons.thunderbird.net/en-US/thunderbird/addon/inboxpie/) | `brew install inboxpie` |

Each product has its own version number and ships on its own schedule.

→ Docs: [Desktop app](https://inboxpie.com/docs) · [THUNDERBIRD/README.md](THUNDERBIRD/README.md) · [CLI/README.md](CLI/README.md)


## Shared principles

| Principle | What it means |
|---|---|
| **Local-first** | Your mail is read and stored on your own computer |
| **Review before action** | Nothing is moved or deleted until you have seen exactly what will change |
| **Minimal data out** | The add-on and CLI read metadata only. The desktop app keeps your emails' text on your computer for search; a cloud AI model you configure sees at most 300 characters per email it needs; with a local model nothing leaves |
| **Open source** | Inspect the code, verify the privacy claims yourself |

Privacy details: [Desktop app](https://inboxpie.com/docs/privacy) · [THUNDERBIRD/PRIVACY.md](THUNDERBIRD/PRIVACY.md) · [CLI/PRIVACY.md](CLI/PRIVACY.md)


## Quick start

**Desktop app** — [download](https://inboxpie.com/#download) for Mac or Windows, add your mail account, and explore. See [Getting started](https://inboxpie.com/docs/getting-started). To build from source: `cd app && npm install && npm run dev` ([app/README.md](app/README.md)).

> **Official downloads come only from [inboxpie.com](https://inboxpie.com/#download) and this repo's [Releases](https://github.com/AKSarav/InboxPie/releases).** Each desktop release includes `SHA256SUMS.txt`, so you can [check that your installer is genuine](https://inboxpie.com/docs/getting-started/).

**Thunderbird** — install the `.xpi`, open the toolbar dashboard, scan, explore, review, then move.

```bash
# Install from Releases, then in Thunderbird:
# Tools → Add-ons and Themes → ⚙️ → Install Add-on From File
```

**CLI (Apple Mail)** — install, scan, generate reports.

```bash
# Homebrew (recommended on macOS)
brew tap AKSarav/crafts
brew install inboxpie

# Or from source
cd CLI && python3 -m venv .venv && source .venv/bin/activate && pip install -e .

inboxpie scan --source apple-mail --output all --report-dir ./reports
```



## Feature matrix

| Feature | Desktop App | Thunderbird | CLI (Apple Mail) |
|---|---|---|---|
| **Mail sources** | Gmail, Outlook, iCloud, Yahoo, Fastmail, any IMAP | Accounts in Thunderbird | Apple Mail |
| **Runs on** | Mac, Windows (preview) | Wherever Thunderbird runs | macOS |
| PieView (year → month → domain sunburst) | ✓ | ✓ | ✓ (HTML report) |
| By Sender (year / month drill-down) | ✓ | ✓ | ✓ (HTML report) |
| By Domain | ✓ | ✓ | ✓ (HTML report) |
| By Size | ✓ | ✓ | ✓ (HTML report) |
| Timeline (zoom, month focus, insight cards) | ✓ | ✓ | ✓ (HTML report) |
| Select messages for review | ✓ | ✓ | ✓ (HTML report) |
| Review selected (search, sort, export CSV) | ✓ | ✓ | ✓ (read-only) |
| Read a message | ✓ (built-in reader) | ✓ (opens in Thunderbird) | — |
| Move to Trash / Move to Folder | ✓ | ✓ | — |
| Privacy Mode (mask emails on screen) | ✓ | ✓ | ✓ |
| Folder selection (scan or filter) | ✓ | ✓ | ✓ |
| Multi-account mailboxes | ✓ | ✓ | ✓ |
| DailyPie and Trends | ✓ | ✓ (add-on 1.0.6) | — |
| Browse (grouped by when it arrived) | ✓ | — | — |
| Galaxy (your mail as a star map) | ✓ | — | — |
| New-mail check and background sync | ✓ | ✓ (Thunderbird) | — |
| **AgentChat**: ask questions, get charts, tables, summaries with source emails | ✓ | — | — |
| AI agents: finance, orders, travel, jobs, today, cleanup, unsubscribe | ✓ | — | — |
| Search inside email text | ✓ | — | — |
| Deep search (find by meaning, on-device) | ✓ | — | — |
| Local AI (Ollama) or your own key (OpenAI, Anthropic, Google, OpenAI-compatible) | ✓ | — | — |
| Terminal / JSON / CSV scan exports | — | — | ✓ |
| Scan modes (Envelope Index + `.emlx` fallback) | — | — | ✓ |

Setup and usage details: [Desktop app docs](https://inboxpie.com/docs) · [THUNDERBIRD/README.md](THUNDERBIRD/README.md) · [CLI/README.md](CLI/README.md)



## Contributing

Contributions welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Found a bug? [Open an issue](https://github.com/AKSarav/InboxPie/issues/new/choose).



## License

GPL-3.0-or-later — see [LICENSE](LICENSE). You can use, study, change and share InboxPie freely; if you distribute a changed version, you must publish its source under the same license.

Releases before this change (Thunderbird add-on up to 1.0.6, CLI up to 1.0.3) were published under the MIT License, and stay under it.

The InboxPie name and logo are not covered by the license — see [TRADEMARKS.md](TRADEMARKS.md).



## Author

Created by [AKSarav](https://www.linkedin.com/in/aksarav/)

If InboxPie helps you, consider starring the repo or [sponsoring on GitHub](https://github.com/sponsors/AKSarav).
