import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// enrichment.ts resolves ~/.inboxpie at import time — point HOME at a throwaway dir first.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-enrich-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let enrichment: typeof import("./enrichment");

const msg = (sender: string, domain: string) => ({ id: sender, senderEmail: sender, domain, date: "2025-01-01", read: false, size: 10 });

beforeAll(async () => {
  // A database written before the stats were per account (no mailbox_id) — it must be replaced, not trusted.
  fs.mkdirSync(path.join(tmpHome, ".inboxpie"), { recursive: true });
  const old = new DatabaseSync(path.join(tmpHome, ".inboxpie", "enrichment.db"));
  old.exec("CREATE TABLE sender_stats (sender TEXT PRIMARY KEY, domain TEXT NOT NULL); INSERT INTO sender_stats VALUES ('legacy@x.com','x.com');");
  old.close();
  enrichment = await import("./enrichment");
});

afterAll(() => {
  enrichment.enrichmentDb.close();
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("enrichment stats are per account", () => {
  it("drops a legacy mixed table instead of serving it", () => {
    expect(enrichment.enrichmentDb.searchSenders("im_a", "")).toEqual([]);
  });

  it("rebuilding one account leaves every other account's stats alone", () => {
    const db = enrichment.enrichmentDb;
    db.populate("im_a", [msg("one@a.com", "a.com"), msg("two@a.com", "a.com")]);
    db.populate("im_b", [msg("only@b.com", "b.com")]);

    expect(db.searchSenders("im_a", "").map((s) => s.sender).sort()).toEqual(["one@a.com", "two@a.com"]);
    expect(db.searchSenders("im_b", "").map((s) => s.sender)).toEqual(["only@b.com"]);
    expect(db.topDomains("im_a").map((d) => d.domain)).toEqual(["a.com"]);

    db.populate("im_a", [msg("new@a.com", "a.com")]);                       // a rescan of A replaces A's rows only
    expect(db.searchSenders("im_a", "").map((s) => s.sender)).toEqual(["new@a.com"]);
    expect(db.searchSenders("im_b", "").map((s) => s.sender)).toEqual(["only@b.com"]);
  });
});
