import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-index-scope-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;

function seed(mailboxId: string, mails: number) {
  db.upsertMailbox(mailboxId, `${mailboxId}@example.com`, undefined, "imap");
  const folderId = db.upsertFolder(mailboxId, "INBOX");
  db.insertMails(Array.from({ length: mails }, (_, i) => ({
    id: `${mailboxId}-m${i}`, subject: "s", domain: "b.com", sender: "a@b.com",
    mailboxId, folderId, size: 1, date: "2025-01-01",
  })));
}

beforeAll(async () => {
  db = (await import("./inboxpie-db")).inboxPieDb;
  seed("im_a", 3);
  seed("im_b", 5);
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("folder stats are per account", () => {
  it("getFolderStats(account) lists only that account's folders and counts", () => {
    const a = db.getFolderStats("im_a");
    expect(a.map((f) => f.mailboxId)).toEqual(["im_a"]);
    expect(a[0]!.mailCount).toBe(3);
    // Without an account it is still every account — the folder picker needs that.
    expect(db.getFolderStats().map((f) => f.mailboxId).sort()).toEqual(["im_a", "im_b"]);
  });
});
