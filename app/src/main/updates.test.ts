import { describe, it, expect } from "vitest";
import { isNewer, parseUpdate, checkForUpdate, RELEASES_PREFIX } from "./updates";

const R = RELEASES_PREFIX;   // https://github.com/AKSarav/InboxPie/releases/

describe("update check", () => {
  it("compares versions part by part, not as text", () => {
    expect(isNewer("0.10.0", "0.9.3")).toBe(true);
    expect(isNewer("v0.2.0", "0.1.0")).toBe(true);
    expect(isNewer("0.1.0", "0.1.0")).toBe(false);
    expect(isNewer("0.1.0-beta", "0.1.1")).toBe(false);
  });

  it("offers only a newer version with an https download link", () => {
    const ok = { version: "0.2.0", notes: "Faster sync", url: `${R}download/app-v0.2.0/InboxPie-0.2.0-mac-arm64.dmg`, guide: "https://inboxpie.com/docs/updating" };
    expect(parseUpdate(ok, "0.1.0")).toEqual(ok);
    expect(parseUpdate(ok, "0.2.0")).toBeNull();
    expect(parseUpdate({ ...ok, url: "file:///Applications/evil.app" }, "0.1.0")).toBeNull();
    expect(parseUpdate({ ...ok, guide: "javascript:alert(1)" }, "0.1.0")).toMatchObject({ guide: "" });
    expect(parseUpdate("not json", "0.1.0")).toBeNull();
  });

  it("offers this computer's own file, else the general link", () => {
    const j = { version: "0.2.0", url: `${R}tag/app-v0.2.0`,
      downloads: { "mac-arm64": `${R}download/app-v0.2.0/InboxPie-mac-arm64.dmg`, "win-x64": `${R}download/app-v0.2.0/InboxPie-win-x64.exe` } };
    expect(parseUpdate(j, "0.1.0", "win-x64")!.url).toBe(`${R}download/app-v0.2.0/InboxPie-win-x64.exe`);
    expect(parseUpdate(j, "0.1.0", "mac-x64")!.url).toBe(`${R}tag/app-v0.2.0`);
  });

  it("ignores links outside our GitHub releases and inboxpie.com, even if the website is tampered with", () => {
    const base = { version: "0.2.0", guide: "https://inboxpie.com/docs/updating" };
    for (const bad of [
      "https://evil.example/InboxPie-0.2.0.dmg",                          // another site
      "https://github.com/someone-else/InboxPie/releases/download/x.dmg", // a look-alike repo
      "https://github.com.evil.example/AKSarav/InboxPie/releases/x.dmg",  // a look-alike host
      `${R}../../someone-else/repo/releases/x.dmg`,                       // climbs out of our path
      "http://github.com/AKSarav/InboxPie/releases/x.dmg",                // not https
    ]) expect(parseUpdate({ ...base, url: bad }, "0.1.0")).toBeNull();
    // a bad file for this computer falls back to the general release link, never to the bad file
    expect(parseUpdate({ ...base, url: `${R}tag/app-v0.2.0`, downloads: { "mac-arm64": "https://evil.example/x.dmg" } }, "0.1.0", "mac-arm64")!.url)
      .toBe(`${R}tag/app-v0.2.0`);
    expect(parseUpdate({ ...base, url: `${R}tag/app-v0.2.0`, guide: "https://evil.example/updating" }, "0.1.0")).toMatchObject({ guide: "" });
  });

  it("stays quiet when the site can't be reached", async () => {
    expect(await checkForUpdate("0.1.0", (async () => { throw new Error("offline"); }) as any)).toBeNull();
    expect(await checkForUpdate("0.1.0", (async () => ({ ok: true, json: async () => ({ version: "0.3.0", url: `${R}tag/app-v0.3.0` }) })) as any))
      .toMatchObject({ version: "0.3.0" });
  });
});
