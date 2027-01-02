import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first so
// these tests never touch the developer's real database (same pattern as mail-tags.test.ts).
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-imap-watermark-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;

const ACCOUNT = "im_watermark_test";
const FOLDER = "INBOX";

function seedMailbox(id: string, folder: string, mails: number): void {
  db.upsertMailbox(id, `${id}@example.com`, undefined, "imap");
  const folderId = db.upsertFolder(id, folder);
  db.insertMails(
    Array.from({ length: mails }, (_, i) => ({
      id: `${id}-m${i}`,
      subject: `mail ${i}`,
      domain: "b.com",
      sender: "a@b.com",
      mailboxId: id,
      folderId,
      size: 10,
      date: "2025-01-01",
    })),
  );
}

beforeAll(async () => {
  db = (await import("./inboxpie-db")).inboxPieDb;
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  db.clearImapSyncState(ACCOUNT, FOLDER);
});

describe("the IMAP watermark vs. the mail it describes", () => {
  it("a reset drops the watermark with the mail it pointed at", () => {
    seedMailbox(ACCOUNT, FOLDER, 5);
    db.saveImapSyncState(ACCOUNT, FOLDER, 1, 500);
    expect(db.getImapSyncState(ACCOUNT, FOLDER)!.lastUid).toBe(500);

    db.resetAccountData(ACCOUNT);

    // The mail is gone…
    expect(db.getMailCount(ACCOUNT)).toBe(0);
    // …so the watermark ("everything up to UID 500 is stored") must be gone too.
    // Left behind, the next scan asks the server only for UIDs after 500 and the
    // account comes back with one or two mails instead of the whole mailbox.
    expect(db.getImapSyncState(ACCOUNT, FOLDER)).toBeNull();
  });

  it("a reset only touches its own account's watermark", () => {
    const other = "im_watermark_other";
    seedMailbox(ACCOUNT, FOLDER, 2);
    seedMailbox(other, FOLDER, 2);
    db.saveImapSyncState(ACCOUNT, FOLDER, 1, 100);
    db.saveImapSyncState(other, FOLDER, 1, 200);

    db.resetAccountData(ACCOUNT);

    expect(db.getImapSyncState(ACCOUNT, FOLDER)).toBeNull();
    expect(db.getImapSyncState(other, FOLDER)!.lastUid).toBe(200);
    db.clearImapSyncState(other, FOLDER);
  });

  it("deleting a folder drops that folder's watermark", () => {
    seedMailbox(ACCOUNT, FOLDER, 3);
    db.saveImapSyncState(ACCOUNT, FOLDER, 1, 700);

    db.deleteFolders(ACCOUNT, [db.upsertFolder(ACCOUNT, FOLDER)]);

    expect(db.getMailCount(ACCOUNT)).toBe(0);
    expect(db.getImapSyncState(ACCOUNT, FOLDER)).toBeNull();
  });

  it("counts the mail stored for one folder of one account", () => {
    seedMailbox(ACCOUNT, FOLDER, 4);
    db.upsertFolder(ACCOUNT, "Archive");
    expect(db.getFolderMailCount(ACCOUNT, FOLDER)).toBe(4);
    expect(db.getFolderMailCount(ACCOUNT, "Archive")).toBe(0);
    expect(db.getFolderMailCount("im_nope", FOLDER)).toBe(0);
  });
});

describe("backfilling the sync position from the stored mail", () => {
  it("gives an account back the position its mail implies", () => {
    const account = "im_backfill";
    db.upsertImapAccount({ id: account, email: "backfill@example.com", host: "imap.example.com", port: 993, secure: true });
    db.upsertMailbox(account, "backfill@example.com", undefined, "imap");
    const folderId = db.upsertFolder(account, FOLDER);
    db.insertMails([
      { id: "bf-1", subject: "s", domain: "b.com", sender: "a@b.com", mailboxId: account, folderId, size: 10, date: "2025-01-01", provider: "imap", identifier_id: JSON.stringify({ accountId: account, folder: FOLDER, uidValidity: 42, uid: 900 }) },
      { id: "bf-2", subject: "s", domain: "b.com", sender: "a@b.com", mailboxId: account, folderId, size: 10, date: "2025-01-01", provider: "imap", identifier_id: JSON.stringify({ accountId: account, folder: FOLDER, uidValidity: 42, uid: 1200 }) },
    ]);
    expect(db.getImapSyncState(account, FOLDER)).toBeNull();

    const restored = db.backfillImapSyncState();

    expect(restored).toBeGreaterThan(0);
    const state = db.getImapSyncState(account, FOLDER)!;
    expect(state.uidValidity).toBe(42);
    expect(state.lastUid).toBe(1200);
  });

  it("never overwrites a watermark that is already there", () => {
    const account = "im_keep_mine";
    db.upsertImapAccount({ id: account, email: "keep@example.com", host: "imap.example.com", port: 993, secure: true });
    db.upsertMailbox(account, "keep@example.com", undefined, "imap");
    const folderId = db.upsertFolder(account, FOLDER);
    db.insertMails([
      { id: "km-1", subject: "s", domain: "b.com", sender: "a@b.com", mailboxId: account, folderId, size: 10, date: "2025-01-01", provider: "imap", identifier_id: JSON.stringify({ accountId: account, folder: FOLDER, uidValidity: 42, uid: 5000 }) },
    ]);
    // The stored watermark is the stronger claim — the scan that stored the mail wrote it.
    db.saveImapSyncState(account, FOLDER, 42, 4999);

    db.backfillImapSyncState();

    expect(db.getImapSyncState(account, FOLDER)!.lastUid).toBe(4999);
  });
});
