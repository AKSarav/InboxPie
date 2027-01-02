# Updating InboxPie

The user guide is at **[inboxpie.com/docs/updating](https://inboxpie.com/docs/updating)** (source: `website/src/docs/updating.md`).

---

## For the InboxPie team: publishing an update

1. Raise `"version"` in `package.json` (e.g. `0.2.0-beta`), then run `npm run dist`. `release/` gets
   `InboxPie-<version>-mac-arm64.dmg`, `-mac-x64.dmg` (plus `.zip`s) and `-win-x64.exe`, `-win-arm64.exe`.
2. Create a GitHub Release in `AKSarav/InboxPie` tagged `app-v<version>` (the add-on's releases share the repo, so the
   `app-` prefix keeps them apart) and upload those files **and `release/SHA256SUMS.txt`** (written by `npm run dist`;
   `npm run checksums` redoes it). Paste its lines into the release notes too.
3. In `website/`, set `APP_VERSION` in `src/App.tsx` (the download buttons) and update `public/updates.json`:

   ```json
   {
     "version": "0.2.0-beta",
     "notes": "Faster sync. Fixes for follow-up questions.",
     "url": "https://github.com/AKSarav/InboxPie/releases/tag/app-v0.2.0-beta",
     "downloads": {
       "mac-arm64": "https://github.com/AKSarav/InboxPie/releases/download/app-v0.2.0-beta/InboxPie-0.2.0-beta-mac-arm64.dmg",
       "mac-x64":   "https://github.com/AKSarav/InboxPie/releases/download/app-v0.2.0-beta/InboxPie-0.2.0-beta-mac-x64.dmg",
       "win-x64":   "https://github.com/AKSarav/InboxPie/releases/download/app-v0.2.0-beta/InboxPie-0.2.0-beta-win-x64.exe",
       "win-arm64": "https://github.com/AKSarav/InboxPie/releases/download/app-v0.2.0-beta/InboxPie-0.2.0-beta-win-arm64.exe"
     },
     "guide": "https://inboxpie.com/docs/updating"
   }
   ```

   Each app opens its own file from `downloads` (falling back to `url`). Download links must start with
   `https://github.com/AKSarav/InboxPie/releases/` and the guide with `https://inboxpie.com/`, or the app ignores
   them. `notes` (up to 600 characters) and `guide` are optional. The app compares `version` with its own, part by
   part (a `-beta` tail is ignored).
4. Deploy the website. Apps that are open see the box within a day; others about 10 seconds after their next launch.
