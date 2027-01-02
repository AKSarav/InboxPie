import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first so
// these tests never touch the developer's real database, matching mail-tags.test.ts.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-resume-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;

beforeAll(async () => {
  const mod = await import("./inboxpie-db");
  db = mod.inboxPieDb;
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("getMailbox / getMailboxes", () => {
  it("getMailbox finds one mailbox by id, among several", () => {
    db.upsertMailbox("am_one", "Apple Mail account", undefined, "apple-mail");
    db.upsertMailbox("im_two", "gmail@example.com", undefined, "imap");

    expect(db.getMailbox("im_two")).toEqual({
      id: "im_two", name: "gmail@example.com", sourceDbPath: null, mailProvider: "imap",
    });
    expect(db.getMailbox("am_one")?.mailProvider).toBe("apple-mail");
  });

  it("getMailbox returns null for an unknown id", () => {
    expect(db.getMailbox("im_does_not_exist")).toBeNull();
  });
});

describe("getFolderNamesForMailbox", () => {
  it("returns the folder names scanned for one mailbox, not another's", () => {
    db.upsertMailbox("im_resume_a", "a@example.com", undefined, "imap");
    db.upsertMailbox("im_resume_b", "b@example.com", undefined, "imap");
    db.upsertFolder("im_resume_a", "INBOX");
    db.upsertFolder("im_resume_a", "Sent");
    db.upsertFolder("im_resume_b", "INBOX");

    const namesA = db.getFolderNamesForMailbox("im_resume_a").sort();
    const namesB = db.getFolderNamesForMailbox("im_resume_b");

    expect(namesA).toEqual(["INBOX", "Sent"]);
    expect(namesB).toEqual(["INBOX"]);
  });

  it("is empty for a mailbox that was never scanned", () => {
    db.upsertMailbox("im_resume_empty", "empty@example.com", undefined, "imap");
    expect(db.getFolderNamesForMailbox("im_resume_empty")).toEqual([]);
  });
});
