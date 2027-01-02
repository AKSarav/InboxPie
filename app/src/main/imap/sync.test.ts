import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first
// so these tests never touch the developer's real database, matching the pattern in
// src/main/db/mail-tags.test.ts.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-imap-sync-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let sync: typeof import("./sync");
let db: import("../db/inboxpie-db").InboxPieDB;

const ACCOUNT = "im_test123456";
const FOLDER = "INBOX";

/** Store one mail for an account, so a watermark has something behind it. */
function seedMail(accountId: string, id: string, uid = 100, uidValidity = 1001): void {
  db.upsertMailbox(accountId, `${accountId}@example.com`, undefined, "imap");
  const folderId = db.upsertFolder(accountId, FOLDER);
  db.insertMails([
    {
      id, subject: "hello", domain: "b.com", sender: "a@b.com", mailboxId: accountId, folderId,
      size: 10, date: "2025-01-01", provider: "imap",
      identifier_id: JSON.stringify({ accountId, folder: FOLDER, uidValidity, uid }),
    },
  ]);
}

beforeAll(async () => {
  sync = await import("./sync");
  db = (await import("../db/inboxpie-db")).inboxPieDb;
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  db.clearImapSyncState(ACCOUNT, FOLDER);
  seedMail(ACCOUNT, `${ACCOUNT}-seed`);
});

describe("reconcileAfterOpen", () => {
  it("returns 0 — a full scan — for a folder with neither a watermark nor any mail", () => {
    // Nothing was ever fetched for this account, so there is nothing to resume from.
    const fresh = "im_never_synced";
    expect(sync.reconcileAfterOpen(fresh, FOLDER, 1001)).toBe(0);
  });

  it("resumes from the stored watermark when UIDVALIDITY is unchanged", () => {
    sync.commitFolderSync(ACCOUNT, FOLDER, 1001, 500);
    expect(sync.reconcileAfterOpen(ACCOUNT, FOLDER, 1001)).toBe(500);
  });

  it("forces a full re-scan when UIDVALIDITY changed, and drops the stale watermark", () => {
    sync.commitFolderSync(ACCOUNT, FOLDER, 1001, 500);
    expect(sync.reconcileAfterOpen(ACCOUNT, FOLDER, 2002)).toBe(0);

    // The stale watermark must actually be gone, not just bypassed once — a later
    // commit under the new validity should not see the old value leak back in.
    const state = db.getImapSyncState(ACCOUNT, FOLDER);
    expect(state).toBeNull();
  });

  it("keeps watermarks for different folders independent", () => {
    sync.commitFolderSync(ACCOUNT, "INBOX", 1001, 100);
    sync.commitFolderSync(ACCOUNT, "Archive", 1001, 999);
    expect(sync.reconcileAfterOpen(ACCOUNT, "INBOX", 1001)).toBe(100);
    expect(sync.reconcileAfterOpen(ACCOUNT, "Archive", 1001)).toBe(999);
    db.clearImapSyncState(ACCOUNT, "Archive");
  });

  it("keeps watermarks for different accounts independent", () => {
    seedMail("im_other", "im_other-seed");
    sync.commitFolderSync("im_other", FOLDER, 1001, 42);
    sync.commitFolderSync(ACCOUNT, FOLDER, 1001, 999);
    expect(sync.reconcileAfterOpen("im_other", FOLDER, 1001)).toBe(42);
    expect(sync.reconcileAfterOpen(ACCOUNT, FOLDER, 1001)).toBe(999);
    db.clearImapSyncState("im_other", FOLDER);
  });

  it("drops a watermark for an account that holds no mail at all", () => {
    // The mail behind the watermark is gone (a reset that forgot the watermark, a
    // database restored from an older copy). Resuming would skip the folder and the
    // account would stay empty forever.
    const empty = "im_empty_account";
    db.clearImapSyncState(empty, FOLDER);
    sync.commitFolderSync(empty, FOLDER, 1001, 500);
    expect(db.getImapSyncState(empty, FOLDER)!.lastUid).toBe(500);

    expect(sync.reconcileAfterOpen(empty, FOLDER, 1001)).toBe(0);
    expect(db.getImapSyncState(empty, FOLDER)).toBeNull();
  });

  it("resumes from the position the stored mail implies when the watermark is gone", () => {
    // The watermark row was lost (a schema migration cleared it, or the database was
    // restored from a backup) but the mail is all there. The scan must not start at
    // UID 1 and re-download the whole mailbox — the locators still say where we got
    // to.
    const account = "im_no_watermark";
    db.clearImapSyncState(account, FOLDER);
    seedMail(account, `${account}-m1`, 900);
    seedMail(account, `${account}-m2`, 1200);

    expect(db.getImapSyncState(account, FOLDER)).toBeNull();
    expect(sync.reconcileAfterOpen(account, FOLDER, 1001)).toBe(1200);
  });

  it("ignores the implied position when its UIDVALIDITY generation is stale", () => {
    const account = "im_stale_generation";
    db.clearImapSyncState(account, FOLDER);
    seedMail(account, `${account}-m1`, 900, 555);

    // The server's folder is a different generation now — every UID it hands out is
    // unrelated to the ones we stored, so a full rescan is the only correct answer.
    expect(sync.reconcileAfterOpen(account, FOLDER, 1001)).toBe(0);
  });
});

describe("commitFolderSync", () => {
  it("is idempotent — committing the same state twice changes nothing", () => {
    sync.commitFolderSync(ACCOUNT, FOLDER, 1001, 500);
    sync.commitFolderSync(ACCOUNT, FOLDER, 1001, 500);
    expect(sync.reconcileAfterOpen(ACCOUNT, FOLDER, 1001)).toBe(500);
  });

  it("only moves the watermark forward when the caller tells it to — a partial scan must not commit", () => {
    sync.commitFolderSync(ACCOUNT, FOLDER, 1001, 500);
    // Simulating "the caller never called commit for a cancelled/partial scan":
    // the watermark must still read the last successfully committed value.
    expect(sync.reconcileAfterOpen(ACCOUNT, FOLDER, 1001)).toBe(500);
  });
});
