import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Groups and personas are one set PER ACCOUNT. inboxpie-db resolves ~/.inboxpie at import time.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-setup-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;
const raw = () => (db as any).get();
const A = "im_a";
const B = "im_b";
const DEFAULTS = [{ name: "Shopping", icon: "🛒", keywords: ["order"] }, { name: "Travel", icon: "✈️", keywords: ["flight"] }];
const names = (mb: string) => db.getCategories(mb).map((c) => c.name).sort();

/** Put the setup tables back in their old, shared shape with some rows — what an upgrading install looks like. */
function makeLegacy() {
  for (const t of ["categories", "agents", "categories_legacy", "agents_legacy"]) raw().exec(`DROP TABLE IF EXISTS ${t}`);
  raw().exec(`
    CREATE TABLE categories (name TEXT PRIMARY KEY, keywords TEXT NOT NULL DEFAULT '[]', phrases TEXT NOT NULL DEFAULT '[]',
      senders TEXT NOT NULL DEFAULT '[]', domains TEXT NOT NULL DEFAULT '[]', icon TEXT NOT NULL DEFAULT 'x', builtin INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE agents (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      icon TEXT NOT NULL DEFAULT 'x', instructions TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO categories(name, keywords, builtin) VALUES ('Work', '["standup"]', 0), ('Finance', '["bank"]', 1);
    INSERT INTO agents(id, slug, name, instructions) VALUES ('ag1', 'tax', 'Tax Helper', 'Help with tax');
  `);
}

beforeAll(async () => {
  db = (await import("./inboxpie-db")).inboxPieDb;
  db.upsertMailbox(A, "a@example.com", undefined, "imap");
  db.upsertMailbox(B, "b@example.com", undefined, "imap");
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("upgrading from one shared set to one set per account", () => {
  it("copies the shared set into every existing account, backs up first, and is a no-op the second time", () => {
    makeLegacy();
    db.setPreference("categories_seeded", "1");
    db.setPreference("index_consent_given", "yes");

    (db as any).migrateSetupToPerAccount();

    for (const mb of [A, B]) {
      expect(names(mb)).toEqual(["Finance", "Work"]);
      expect(db.getAgents(mb).map((a) => a.slug)).toEqual(["tax"]);       // the same id in two accounts is fine: (account, id) is the key
      expect(db.getPreference(`categories_seeded:${mb}`)).toBe("1");
      expect(db.getPreference(`index_consent_given:${mb}`)).toBe("yes");
    }
    expect(raw().prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_legacy'").all()).toEqual([]);
    expect(fs.existsSync(path.join(tmpHome, ".inboxpie", "inboxpie.db.pre-tenancy"))).toBe(true);

    (db as any).migrateSetupToPerAccount();
    expect(names(A)).toEqual(["Finance", "Work"]);                          // nothing duplicated
  });

  it("with no account yet, keeps the shared set for the first account to take over", () => {
    raw().exec("DELETE FROM mailboxes");
    raw().exec("DELETE FROM preferences WHERE key LIKE 'categories_seeded%'");     // the first test's flags
    makeLegacy();
    (db as any).migrateSetupToPerAccount();
    expect(raw().prepare("SELECT COUNT(*) AS n FROM categories_legacy").get().n).toBe(2);

    db.upsertMailbox(A, "a@example.com", undefined, "imap");
    db.seedDefaultCategories(A, DEFAULTS);
    expect(names(A)).toEqual(["Finance", "Work"]);                          // their own set, not the stock defaults
    expect(raw().prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_legacy'").all()).toEqual([]);
    db.upsertMailbox(B, "b@example.com", undefined, "imap");
  });
});

describe("each account keeps its own setup", () => {
  it("a new account is seeded with the stock Groups once; deleting one stays deleted", () => {
    raw().exec("DELETE FROM categories");
    raw().exec("DELETE FROM preferences WHERE key LIKE 'categories_seeded%'");
    db.seedDefaultCategories(B, DEFAULTS);
    expect(names(B)).toEqual(["Shopping", "Travel"]);
    db.deleteCategory(B, "Travel");
    db.seedDefaultCategories(B, DEFAULTS);
    expect(names(B)).toEqual(["Shopping"]);
  });

  it("Groups and personas never cross accounts", () => {
    db.upsertCategory(A, "OnlyA", ["x"]);
    db.upsertAgent(A, { id: "p1", slug: "p", name: "P", description: "", icon: "i", instructions: "i" });

    expect(names(B)).not.toContain("OnlyA");
    expect(db.getAgents(B).some((a) => a.id === "p1")).toBe(false);

    db.deleteCategory(B, "OnlyA");                                          // the wrong account deletes nothing
    db.deleteAgent(B, "p1");
    expect(names(A)).toContain("OnlyA");
    expect(db.getAgents(A).some((a) => a.id === "p1")).toBe(true);
  });

  it("removing an account removes its setup, and only its own", () => {
    db.deleteImapAccount(A);
    expect(db.getCategories(A)).toEqual([]);
    expect(db.getAgents(A)).toEqual([]);
    expect(db.getPreference(`categories_seeded:${A}`)).toBeNull();
    expect(names(B)).toEqual(["Shopping"]);
  });
});
