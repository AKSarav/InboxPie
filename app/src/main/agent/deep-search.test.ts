import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Both stores resolve ~/.inboxpie at import time — a throwaway HOME, so a run never touches the real mail or vectors.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-deep-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

vi.mock("electron", () => ({ app: { isPackaged: true }, safeStorage: {} }));
vi.mock("./embeddings", async () => ({ ...(await import("./extract/fake-embeddings")).fakeEmbeddings, isEmbeddingReady: () => true }));
let rerankerReady = false;
vi.mock("./reranker", () => ({
  isRerankerReady: () => rerankerReady,
  // A stand-in for a model that understands meaning: "trip" is relevant to flights, as is any shared word
  rerank: async (q: string, docs: string[]) => docs.map((d) => q.toLowerCase().split(/\s+/).flatMap((w) => w === "trip" ? ["flight"] : [w])
    .some((w) => w.length > 2 && d.toLowerCase().includes(w)) ? 0.9 : 0.01),
}));
// No mail server in tests: body search at the source finds nothing, and nothing needs fetching.
vi.mock("./content-fetcher", () => ({ searchBodiesAtSource: async () => [], fetchContentForEmails: async () => [] }));

type DB = import("../db/inboxpie-db").InboxPieDB;
let db: DB;
let DS: typeof import("./deep-search");
let lance: typeof import("../db/lance-store").lanceStore;
const MB = "im_deep";
const OTHER = "im_other";
const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();

beforeAll(async () => {
  db = (await import("../db/inboxpie-db")).inboxPieDb;
  DS = await import("./deep-search");
  lance = (await import("../db/lance-store")).lanceStore;
  for (const mb of [MB, OTHER]) {
    db.upsertMailbox(mb, `${mb}@x.com`, undefined, "imap");
    const f = db.upsertFolder(mb, "INBOX");
    db.insertMails([
      { id: `${mb}-trip`, mailboxId: mb, folderId: f, sender: "bookings@airline.com", domain: "airline.com", size: 1, subject: "Your itinerary PNR 4KQ", date: day(1), read: false, folderType: "inbox", identifier_id: "x1" },
      { id: `${mb}-hotel`, mailboxId: mb, folderId: f, sender: "bookings@airline.com", domain: "airline.com", size: 1, subject: "Hotel voucher", date: day(2), read: false, folderType: "inbox", identifier_id: "x2" },
      { id: `${mb}-news`, mailboxId: mb, folderId: f, sender: "news@paper.com", domain: "paper.com", size: 1, subject: "Morning brief", date: day(3), read: false, folderType: "inbox", identifier_id: "x3" },
    ] as any);
  }
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("Deep search indexing", () => {
  it("indexes only the account's picked mail — from metadata first, then again with the body once it arrives", async () => {
    db.addInclusionSender(MB, "bookings@airline.com");
    expect(await DS.indexDeepSearch(MB, () => false)).toBe(2);
    expect(db.getDeepSearchStats(MB)).toEqual({ marked: 2, indexed: 2, withBody: 0 });
    expect(db.getDeepSearchStats(OTHER).indexed).toBe(0);             // another account's identical mail is untouched

    db.saveBodyTexts([{ id: `${MB}-trip`, body_text: "Flight to Goa on 12 March, seat 14C" }]);
    expect(await DS.indexDeepSearch(MB, () => false)).toBe(1);      // only the one whose body arrived
    expect(db.getDeepSearchStats(MB)).toEqual({ marked: 2, indexed: 2, withBody: 1 });
    expect(await lance.indexedIds(MB)).toEqual(new Set([`${MB}-trip`, `${MB}-hotel`]));   // re-embedded, not duplicated
  });

  it("a sender rule picks up mail that arrived later; removing the rule drops its vectors", async () => {
    db.insertMails([{ id: `${MB}-new`, mailboxId: MB, folderId: db.upsertFolder(MB, "INBOX"), sender: "bookings@airline.com", domain: "airline.com", size: 1, subject: "Boarding pass", date: day(4), read: false, folderType: "inbox", identifier_id: "x4" }] as any);
    await DS.indexDeepSearch(MB, () => false);
    expect(db.getDeepSearchStats(MB).indexed).toBe(3);

    db.removeInclusionSender(MB, "bookings@airline.com");
    await DS.indexDeepSearch(MB, () => false);
    expect(db.getDeepSearchStats(MB)).toEqual({ marked: 0, indexed: 0, withBody: 0 });
    expect((await lance.indexedIds(MB)).size).toBe(0);
    db.addInclusionSender(MB, "bookings@airline.com");
    await DS.indexDeepSearch(MB, () => false);
  });
});

describe("semantic_search with Deep search", () => {
  const search = async (query: string) => {
    const { makeAllMailSearch } = await import("./all-mail-tools");
    const found: Array<{ id: string; relevance: string }> = [];
    const t: any = makeAllMailSearch({ mailboxId: MB, ids: new Set(), key: "k" }, (h) => found.push(...h));
    return { out: JSON.parse(await t.invoke({ query })), found };
  };

  it("adds picked mail found by meaning, tagged, with what was searched — never mail outside Deep search", async () => {
    rerankerReady = true;
    const { out, found } = await search("trip");                    // no email has this word anywhere — only meaning finds the flight
    expect(found).toEqual([{ id: `${MB}-trip`, relevance: "found by meaning" }]);
    expect(out.results[0].relevance).toBe("found by meaning");
    expect(out.note).toContain("Also searched by meaning in the 3 emails the user added to Deep search");
    expect(found.some((h) => h.id.startsWith(OTHER) || h.id === `${MB}-news`)).toBe(false);
  });

  it("an email found by words and by meaning says so", async () => {
    const { found } = await search("itinerary");
    expect(found.find((h) => h.id === `${MB}-trip`)?.relevance).toBe("words + meaning");
  });

  it("with Deep search off, search is exactly word search", async () => {
    db.setPreference("vector_index_enabled", "no");
    const { out, found } = await search("itinerary");
    expect(found).toEqual([{ id: `${MB}-trip`, relevance: "matched words" }]);
    expect(out.note).not.toContain("Deep search");
    expect(await DS.meaningMatches(MB, "trip")).toBeNull();
    db.setPreference("vector_index_enabled", "yes");
  });
});
