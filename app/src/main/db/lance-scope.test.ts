import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Both stores resolve ~/.inboxpie at import time — use a throwaway HOME so a test run never
// touches the developer's real mail index.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-scope-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let lance: typeof import("./lance-store").lanceStore;
let db: import("./inboxpie-db").InboxPieDB;
let scopeMod: typeof import("../agent/scope");
let DIM = 0;

const MB = "am_s";
const N = 120;
const ID = (i: number) => (i === 7 ? "o'brien-7" : `t-${i}`);       // one id with a quote: must be escaped
const inScopeIdx = (i: number) => i % 4 === 0;                       // 30 of 120 are in scope
const scopeIds = () => new Set(Array.from({ length: N }, (_, i) => i).filter(inScopeIdx).map(ID));
/** A scope with no `lanceTags`, i.e. the id-list pre-filter. */
const idScope = (ids: ReadonlySet<string> = scopeIds()) => ({ mailboxId: MB, ids });
const vec = (seed: number) => Array.from({ length: DIM }, (_, k) => Math.sin(seed * 12.9898 + k * 78.233));

beforeAll(async () => {
  const emb = await import("../agent/embeddings");
  DIM = emb.EMBEDDING_DIM;
  lance = (await import("./lance-store")).lanceStore;
  db = (await import("./inboxpie-db")).inboxPieDb;
  scopeMod = await import("../agent/scope");

  await lance.upsertBatch(Array.from({ length: N }, (_, i) => ({
    id: ID(i), mailbox_id: MB, vector: vec(i), subject: `alert ${i}`, sender_email: `s${i % 6}@${i % 2 ? "b.com" : "a.com"}`, sender_name: `S${i % 6}`,
    domain: i % 2 ? "b.com" : "a.com", folder: "Inbox", folder_type: "inbox", date_unix: 1_700_000_000 + i,
    year: i % 3 ? 2024 : 2025, is_read: i % 2, size: 100,
    text_indexed: `subject: alert ${i}\n\n${i % 3 === 0 ? "KESTag toll debited " : ""}${i % 5 === 0 ? "mutual fund statement " : ""}body ${i}`,
    tags: [],
  })));
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const allIn = (rows: Array<{ id: string }>, scope: { ids: ReadonlySet<string> }) => rows.every((r) => scope.ids.has(r.id));

describe("LanceStore scoped retrieval never leaks out-of-scope mail", () => {
  it("vector search returns a full top-K inside the scope", async () => {
    const scope = idScope();
    const rows = await lance.search(vec(3), { limit: 20, scope });
    expect(rows.length).toBe(20);                         // pre-filter: not starved by a global top-K
    expect(allIn(rows, scope)).toBe(true);
  });

  it("hybrid (vector + BM25) search honours the scope", async () => {
    const scope = idScope();
    const rows = await lance.search(vec(3), { limit: 50, scope, queryText: "kestag toll" });
    expect(rows.length).toBeGreaterThan(0);
    expect(allIn(rows, scope)).toBe(true);
  });

  it("exhaustive keyword search is complete within the scope and only the scope", async () => {
    const scope = idScope();
    const expected = Array.from({ length: N }, (_, i) => i).filter((i) => inScopeIdx(i) && i % 3 === 0).length;
    const rows = await lance.searchExhaustive("KestTag", { scope });
    expect(allIn(rows, scope)).toBe(true);
    expect(rows.length).toBe(expected);
    const wide = idScope(new Set(Array.from({ length: N }, (_, i) => ID(i))));
    expect((await lance.searchExhaustive("KestTag", { scope: wide })).length).toBeGreaterThan(rows.length);   // a wider scope sees more
  });

  it("substring match honours the scope", async () => {
    const scope = idScope();
    const rows = await lance.searchSubstring("mutual fund", { scope });
    expect(rows.length).toBeGreaterThan(0);
    expect(allIn(rows, scope)).toBe(true);
  });

  it("aggregates (top senders / domains / stats / profile) count only scoped mail", async () => {
    const scope = idScope();
    const senders = await lance.topSenders({ scope, limit: 100 });
    expect(senders.reduce((n, s) => n + s.email_count, 0)).toBe(scope.ids.size);
    const domains = await lance.topDomains({ scope, limit: 100 });
    expect(domains.reduce((n, d) => n + d.email_count, 0)).toBe(scope.ids.size);
    expect((await lance.getStats(scope)).total).toBe(scope.ids.size);
    const profile = await lance.getIndexProfile(30, scope);
    expect(profile.total).toBe(scope.ids.size);
    expect(profile.folders.reduce((n, f) => n + f.count, 0)).toBe(scope.ids.size);
  });

  it("does not poison the unscoped profile cache", async () => {
    await lance.getIndexProfile(30, idScope());
    expect((await lance.getIndexProfile()).total).toBe(N);
  });

  it("handles ids containing quotes", async () => {
    const scope = idScope(new Set([ID(7)]));
    const rows = await lance.search(vec(7), { limit: 5, scope });
    expect(rows.map((r) => r.id)).toEqual([ID(7)]);
  });

  it("an empty scope matches nothing", async () => {
    const none = idScope(new Set<string>());
    expect(await lance.search(vec(1), { limit: 10, scope: none })).toEqual([]);
    expect(await lance.searchExhaustive("alert", { scope: none })).toEqual([]);
    expect(await lance.searchSubstring("alert", { scope: none })).toEqual([]);
    expect((await lance.getStats(none)).total).toBe(0);
  });
});

describe("LanceStore tenancy (mailbox_id)", () => {
  const OTHER = "am_other";
  beforeAll(async () => {
    await lance.upsertBatch(Array.from({ length: 5 }, (_, i) => ({
      id: `other-${i}`, mailbox_id: OTHER, vector: vec(i), subject: `alert other ${i}`, sender_email: "o@c.com", sender_name: "O",
      domain: "c.com", folder: "Inbox", folder_type: "inbox", date_unix: 1_700_000_000, year: 2025, is_read: 0, size: 1,
      text_indexed: `subject: alert other ${i} KESTag`, tags: [],
    })));
  });
  afterAll(async () => { await lance.deleteByIds(OTHER, Array.from({ length: 5 }, (_, i) => `other-${i}`)); });

  it("refuses a query with no scope instead of reading every account", async () => {
    await expect(lance.search(vec(0), { limit: 5 } as any)).rejects.toThrow(/scope/);
    await expect(lance.searchExhaustive("alert", {} as any)).rejects.toThrow(/scope/);
    await expect(lance.topSenders({} as any)).rejects.toThrow(/scope/);
  });

  it("deleteByIds only removes the account's own rows, whatever ids it is given", async () => {
    expect(await lance.deleteByIds(MB, ["other-0", "other-1"])).toBe(0);
    expect((await lance.indexedIds(OTHER)).has("other-0")).toBe(true);
  });

  it("a scope never returns another account's rows, even if its id list names them", async () => {
    const poisoned = { mailboxId: MB, ids: new Set([...scopeIds(), "other-0", "other-1"]) };
    const rows = await lance.search(vec(0), { limit: 200, scope: poisoned, queryText: "alert" });
    expect(rows.some((r) => r.id.startsWith("other-"))).toBe(false);
    expect((await lance.searchSubstring("kestag", { scope: poisoned })).some((r) => r.id.startsWith("other-"))).toBe(false);
    expect((await lance.getStats(poisoned)).total).toBe(scopeIds().size);
  });

  it("per-account reads and deletes are pinned to the mailbox", async () => {
    expect((await lance.indexedIds(OTHER)).size).toBe(5);
    expect((await lance.indexedIds(MB)).has("other-0")).toBe(false);
    expect((await lance.getStats(OTHER)).total).toBe(5);
    expect((await lance.getFolderStats(OTHER)).reduce((n, f) => n + f.count, 0)).toBe(5);
    const mbBefore = (await lance.indexedIds(MB)).size;
    expect(await lance.deleteByFolders(OTHER, ["Inbox"])).toBe(5);
    expect((await lance.indexedIds(MB)).size).toBe(mbBefore);      // same folder name, other account: untouched
  });

  it("deleteByMailbox removes one account's vectors and nothing else", async () => {
    await lance.upsertBatch([{
      id: "other-x", mailbox_id: OTHER, vector: vec(1), subject: "x", sender_email: "o@c.com", sender_name: "O", domain: "c.com",
      folder: "Inbox", folder_type: "inbox", date_unix: 1_700_000_000, year: 2025, is_read: 0, size: 1, text_indexed: "x", tags: [],
    }]);
    const mbBefore = (await lance.indexedIds(MB)).size;
    expect(await lance.deleteByMailbox(OTHER)).toBe(1);
    expect((await lance.indexedIds(OTHER)).size).toBe(0);
    expect((await lance.indexedIds(MB)).size).toBe(mbBefore);
  });
});

describe("LanceStore.deleteByIds", () => {
  it("removes exactly those vectors (including ids with quotes) so re-embedding replaces them", async () => {
    const before = await lance.indexedIds(MB);
    const gone = [ID(7), ID(118), ID(119)];
    expect(gone.every((id) => before.has(id))).toBe(true);
    expect(await lance.deleteByIds(MB, gone)).toBe(3);
    const after = await lance.indexedIds(MB);
    expect(gone.some((id) => after.has(id))).toBe(false);
    expect(after.size).toBe(before.size - 3);
    expect((await lance.search(vec(7), { limit: 200, scope: idScope(new Set(Array.from({ length: N }, (_, i) => ID(i)))) })).some((r) => gone.includes(r.id))).toBe(false);
    expect(await lance.deleteByIds(MB, [])).toBe(0);
  });
});

