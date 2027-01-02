/**
 * "Is there a newer InboxPie?" — a plain GET of inboxpie.com/updates.json, shortly after launch and then daily
 * (pref `update_check`, default on). Nothing is sent but the request itself: no account, no id, no usage. The app
 * never downloads or installs anything; the page shows a popup and the user downloads the new version themselves
 * (builds are not code-signed, so macOS would not let the app replace itself).
 *
 * updates.json: { "version": "0.2.0", "notes": "What's new…", "url": "https://…/releases/tag/v0.2.0",
 *                 "downloads": { "mac-arm64": "https://…dmg", "mac-x64": "…", "win-x64": "…exe", "win-arm64": "…" },
 *                 "guide": "https://inboxpie.com/docs/updating" }
 * The file for this computer (downloads["<os>-<arch>"]) is offered, else `url`. notes, downloads and guide are optional.
 * Download links must be under RELEASES_PREFIX and the guide under https://inboxpie.com/, or they are ignored.
 */
export const UPDATES_URL = "https://inboxpie.com/updates.json";

export interface UpdateInfo { version: string; notes: string; url: string; guide: string }

/** True when `latest` is a higher dotted version than `current` ("0.10.0" > "0.9.3"; a "v" prefix or "-beta" tail is ignored). */
export function isNewer(latest: string, current: string): boolean {
  const parts = (v: string) => v.replace(/^v/i, "").split("-")[0]!.split(".").map((n) => parseInt(n, 10) || 0);
  const a = parts(latest), b = parts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

// Links from updates.json are opened in the user's browser. Only our own places are accepted, so someone who gets
// into the website can't make every installed copy offer their file: downloads from our GitHub releases, the
// guide from inboxpie.com. The URL is parsed first, so "/../" or a look-alike host can't sneak past the prefix.
export const RELEASES_PREFIX = "https://github.com/AKSarav/InboxPie/releases/";
const SITE_PREFIX = "https://inboxpie.com/";
const linkUnder = (prefix: string) => (u: unknown) => {
  try { const href = new URL(String(u)).href; return href.startsWith(prefix) ? href : ""; } catch { return ""; }
};
const releaseLink = linkUnder(RELEASES_PREFIX), siteLink = linkUnder(SITE_PREFIX);

/** This computer's key in updates.json `downloads`: "mac-arm64", "mac-x64", "win-x64", "win-arm64". */
export const PLATFORM_KEY = `${process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : process.platform}-${process.arch}`;

/** The update to offer, or null when there is none, the file is malformed, or the site can't be reached. */
export function parseUpdate(json: unknown, current: string, platformKey = PLATFORM_KEY): UpdateInfo | null {
  const j = (json ?? {}) as Record<string, unknown>;
  const version = typeof j.version === "string" ? j.version.trim() : "";
  const downloads = (j.downloads && typeof j.downloads === "object" ? j.downloads : {}) as Record<string, unknown>;
  const url = releaseLink(downloads[platformKey]) || releaseLink(j.url);
  if (!version || !url || !isNewer(version, current)) return null;
  return { version, url, notes: typeof j.notes === "string" ? j.notes.slice(0, 600) : "", guide: siteLink(j.guide) };
}

export async function checkForUpdate(current: string, fetchImpl: typeof fetch = fetch): Promise<UpdateInfo | null> {
  try {
    const res = await fetchImpl(UPDATES_URL, { signal: AbortSignal.timeout(8000), cache: "no-store" });
    return res.ok ? parseUpdate(await res.json(), current) : null;
  } catch {
    return null;   // offline, site down, bad JSON: try again tomorrow
  }
}
