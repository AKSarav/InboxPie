import { describe, it, expect } from "vitest";

import { searchBodiesOnServer } from "./fetch";

/** Behaves like imapflow where it matters: list, open, search (records the query), fetch envelopes. */
function fakeClient(opts: { gmail: boolean; hits: Record<string, number[]>; noMessageId?: number[] }) {
  const searched: Array<{ folder: string; query: any }> = [];
  let open = "";
  const folders = [
    { path: "INBOX", name: "INBOX", flags: new Set<string>(), specialUse: "\\Inbox", delimiter: "/" },
    { path: "Archive", name: "Archive", flags: new Set<string>(), specialUse: undefined, delimiter: "/" },
    ...(opts.gmail ? [{ path: "[Gmail]/All Mail", name: "All Mail", flags: new Set<string>(), specialUse: "\\All", delimiter: "/" }] : []),
  ];
  return {
    searched,
    capabilities: new Map(opts.gmail ? [["X-GM-EXT-1", true]] : []),
    async list() { return folders; },
    async mailboxOpen(path: string) { open = path; return { path, uidValidity: 9 }; },
    async search(query: unknown) { searched.push({ folder: open, query }); return opts.hits[open] ?? []; },
    async *fetch(range: string) {
      for (const uid of range.split(",").map(Number)) {
        yield { uid, envelope: { messageId: opts.noMessageId?.includes(uid) ? undefined : `<m${uid}@x>` } };
      }
    },
  } as any;
}

const far = () => Date.now() + 60_000;

describe("body search on the IMAP server", () => {
  it("Gmail: one X-GM-RAW search over All Mail, with the date range, mapped to app ids by Message-ID", async () => {
    const c = fakeClient({ gmail: true, hits: { "[Gmail]/All Mail": [5, 6] } });
    const ids = await searchBodiesOnServer(c, "im_g", ["INBOX"], ["Northgate", 'toll "plaza'], { yearFrom: 2025, yearTo: 2025, limit: 100, deadline: far() });
    expect(c.searched).toHaveLength(1);
    expect(c.searched[0].folder).toBe("[Gmail]/All Mail");
    expect(c.searched[0].query.gmraw).toBe('("Northgate" OR "toll plaza") after:2025/1/1 before:2026/1/1');   // quotes can't break out
    expect(ids).toEqual(["im_g:m5@x", "im_g:m6@x"]);
  });

  it("other servers: SEARCH BODY in each folder the account syncs, newest matches kept up to the limit", async () => {
    const c = fakeClient({ gmail: false, hits: { INBOX: [1, 2, 3], Archive: [7] }, noMessageId: [3] });
    const ids = await searchBodiesOnServer(c, "im_o", ["INBOX", "Archive", "Gone"], ["kestag", "toll"], { yearFrom: 2026, limit: 2, deadline: far() });
    expect(c.searched.map((s: any) => s.folder)).toEqual(["INBOX"]);          // limit reached: Archive not searched
    expect(c.searched[0].query.or).toEqual([{ body: "kestag" }, { body: "toll" }]);
    expect(c.searched[0].query.since).toEqual(new Date(Date.UTC(2026, 0, 1)));
    expect(ids).toEqual(["im_o:m2@x", "im_o:u9.3"]);                          // the two newest; no Message-ID → UID id
  });

  it("stops at the deadline and returns what it has", async () => {
    const c = fakeClient({ gmail: false, hits: { INBOX: [1] } });
    expect(await searchBodiesOnServer(c, "im_o", ["INBOX"], ["x y"], { limit: 10, deadline: Date.now() - 1 })).toEqual([]);
    expect(c.searched).toHaveLength(0);
  });
});
