# Contributing to InboxPie

Thanks for helping! Bug reports, docs fixes and code are all welcome.

## Reporting a bug

[Open an issue](https://github.com/AKSarav/InboxPie/issues/new/choose) and pick **Bug report**. Say which product (desktop app, Thunderbird add-on or CLI), your system, the version, and the steps. Please **don't paste real emails, addresses or screenshots of your inbox**; describe them instead.

## Working on the code

Each product lives in its own folder and builds on its own:

| Folder | Product | Setup | Tests |
|---|---|---|---|
| `app/` | Desktop app (Electron, TypeScript) | `cd app && npm install && npm run dev` | `npm run typecheck && npm test && npm run test:renderer` |
| `THUNDERBIRD/` | Thunderbird add-on | load `manifest.json` in `about:debugging` | see [THUNDERBIRD/CONTRIBUTING.md](THUNDERBIRD/CONTRIBUTING.md) |
| `CLI/` | Apple Mail CLI (Python) | `cd CLI && pip install -e ".[dev]"` | `pytest` |
| `website/` | inboxpie.com and the user docs | `cd website && npm install && npm run dev` | `npm run build` |

Desktop app notes:

- `npm run test:renderer` needs Google Chrome; it drives the UI headlessly with stubbed data.
- Architecture: [app/APP_ARCH.md](app/APP_ARCH.md) and [app/docs/](app/docs/).
- The user docs are markdown in `website/src/docs/`. If you change how something works, update its page.

## Pull requests

- Keep a PR to one change, and include a test for new logic.
- Run the product's tests before opening it.
- Use made-up data in tests and screenshots, never your own mail.

By contributing you agree your work is released under the [GNU General Public License v3.0 or later](LICENSE). The InboxPie name and logo are covered by [TRADEMARKS.md](TRADEMARKS.md).
