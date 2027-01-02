import { describe, it, expect } from "vitest";
import { isNewer, parseUpdate, checkForUpdate } from "./updates";

describe("update check", () => {
  it("compares versions part by part, not as text", () => {
    expect(isNewer("0.10.0", "0.9.3")).toBe(true);
    expect(isNewer("v0.2.0", "0.1.0")).toBe(true);
    expect(isNewer("0.1.0", "0.1.0")).toBe(false);
    expect(isNewer("0.1.0-beta", "0.1.1")).toBe(false);
  });

  it("offers only a newer version with an https download link", () => {
    const ok = { version: "0.2.0", notes: "Faster sync", url: "https://github.com/x/releases/InboxPie.dmg", guide: "https://inboxpie.com/update" };
    expect(parseUpdate(ok, "0.1.0")).toEqual(ok);
    expect(parseUpdate(ok, "0.2.0")).toBeNull();
    expect(parseUpdate({ ...ok, url: "file:///Applications/evil.app" }, "0.1.0")).toBeNull();
    expect(parseUpdate({ ...ok, guide: "javascript:alert(1)" }, "0.1.0")).toMatchObject({ guide: "" });
    expect(parseUpdate("not json", "0.1.0")).toBeNull();
  });

  it("offers this computer's own file, else the general link", () => {
    const j = { version: "0.2.0", url: "https://github.com/x/releases/tag/v0.2.0",
      downloads: { "mac-arm64": "https://x/InboxPie-mac-arm64.dmg", "win-x64": "https://x/InboxPie-win-x64.exe" } };
    expect(parseUpdate(j, "0.1.0", "win-x64")!.url).toBe("https://x/InboxPie-win-x64.exe");
    expect(parseUpdate(j, "0.1.0", "mac-x64")!.url).toBe("https://github.com/x/releases/tag/v0.2.0");
  });

  it("stays quiet when the site can't be reached", async () => {
    expect(await checkForUpdate("0.1.0", (async () => { throw new Error("offline"); }) as any)).toBeNull();
    expect(await checkForUpdate("0.1.0", (async () => ({ ok: true, json: async () => ({ version: "0.3.0", url: "https://a.b/c.dmg" }) })) as any))
      .toMatchObject({ version: "0.3.0" });
  });
});
