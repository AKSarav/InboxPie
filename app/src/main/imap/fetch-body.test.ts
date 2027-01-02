import { describe, it, expect } from "vitest";

import { fetchBody, pickTextParts } from "./fetch";
import { encodeLocator } from "./identity";

const locator = (uidValidity = 7) => encodeLocator({ accountId: "im_x", folder: "INBOX", uidValidity, uid: 42 });

// A newsletter with a text part, an HTML part and a 20 MB PDF.
const STRUCTURE = {
  type: "multipart/mixed",
  childNodes: [
    {
      type: "multipart/alternative", part: "1",
      childNodes: [
        { type: "text/plain", part: "1.1", encoding: "quoted-printable", parameters: { charset: "utf-8" } },
        { type: "text/html", part: "1.2", encoding: "quoted-printable", parameters: { charset: "utf-8" } },
      ],
    },
    { type: "application/pdf", part: "2", encoding: "base64", disposition: "attachment", size: 20_000_000 },
  ],
};

/**
 * Behaves like imapflow where it matters here: a fetch only returns what its query asks for, and an
 * empty part name (`bodyParts: [""]`) asks for nothing. Records every part that was requested.
 */
function fakeClient(structure: unknown, uidValidity = 7) {
  const requested: string[] = [];
  const parts: Record<string, string> = { "1.1": "caf=C3=A9 plain", "1.2": "<p>html</p>", "2": "PDF-BYTES", "1": "single part" };
  return {
    requested,
    async mailboxOpen() { return { uidValidity }; },
    async fetchOne(_uid: string, query: { bodyStructure?: boolean; bodyParts?: Array<{ key: string }> }) {
      if (query.bodyStructure) return { uid: 42, bodyStructure: structure };
      const map = new Map<string, Buffer>();
      for (const p of query.bodyParts ?? []) {
        if (!p.key) continue;
        requested.push(p.key);
        map.set(p.key, Buffer.from(parts[p.key] ?? ""));
      }
      return { uid: 42, bodyParts: map };
    },
  } as any;
}

describe("fetchBody", () => {
  it("reads the text and never asks for the attachment", async () => {
    const client = fakeClient(STRUCTURE);
    expect(await fetchBody(client, locator())).toBe("café plain");
    expect(client.requested.sort()).toEqual(["1.1", "1.2"]);   // not "2" — the PDF stays on the server
  });

  it("falls back to the HTML part when there is no plain text", async () => {
    const html = { type: "multipart/alternative", childNodes: [{ type: "text/html", part: "1.2", encoding: "7bit" }] };
    expect(await fetchBody(fakeClient(html), locator())).toBe("html");
  });

  it("reads a message that is not multipart as part 1", async () => {
    const client = fakeClient({ type: "text/plain", encoding: "7bit" });
    expect(await fetchBody(client, locator())).toBe("single part");
    expect(client.requested).toEqual(["1"]);
  });

  it("returns nothing, without fetching a body, for a message with no text part", async () => {
    const client = fakeClient({ type: "image/png", part: "1", encoding: "base64" });
    expect(await fetchBody(client, locator())).toBe("");
    expect(client.requested).toEqual([]);
  });

  it("refuses a message whose folder was renumbered on the server", async () => {
    await expect(fetchBody(fakeClient(STRUCTURE, 8), locator(7))).rejects.toThrow(/reorganised/);
  });
});

describe("pickTextParts", () => {
  it("skips a text file that is an attachment", () => {
    const tree = { type: "multipart/mixed", childNodes: [
      { type: "text/plain", part: "1" },
      { type: "text/plain", part: "2", disposition: "attachment" },
    ] };
    expect(pickTextParts(tree as any).plain?.part).toBe("1");
    expect(pickTextParts({ type: "multipart/mixed", childNodes: [{ type: "text/plain", part: "2", disposition: "attachment" }] } as any).plain).toBeUndefined();
  });
});
