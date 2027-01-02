import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first so
// these tests never touch the developer's real database.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-imap-status-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;

const ACCOUNT = {
  id: "im_abc123",
  email: "user@example.com",
  host: "imap.example.com",
  port: 993,
  secure: true,
};

const account = () => db.getImapAccount(ACCOUNT.id);

beforeAll(async () => {
  db = (await import("./inboxpie-db")).inboxPieDb;
  db.upsertImapAccount(ACCOUNT);
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("IMAP connection status", () => {
  it("starts as unknown, with no sync and no error", () => {
    const a = account()!;
    expect(a.syncStatus).toBe("unknown");
    expect(a.lastSyncedAt).toBeNull();
    expect(a.lastError).toBeNull();
  });

  it("records a failure with the reason, so the UI can say what went wrong", () => {
    db.setImapAccountStatus(ACCOUNT.id, "auth_required", "user@example.com rejected the saved password.");
    const a = account()!;
    expect(a.syncStatus).toBe("auth_required");
    expect(a.lastError).toBe("user@example.com rejected the saved password.");
    expect(a.statusCheckedAt).not.toBeNull();
  });

  it("a successful contact clears the previous failure", () => {
    db.setImapAccountStatus(ACCOUNT.id, "ok");
    const a = account()!;
    expect(a.syncStatus).toBe("ok");
    expect(a.lastError).toBeNull();
  });

  it("a completed sync stamps the sync time and leaves the account reachable", () => {
    db.touchImapAccountSynced(ACCOUNT.id);
    const a = account()!;
    expect(a.lastSyncedAt).not.toBeNull();
    expect(a.syncStatus).toBe("ok");
    expect(a.lastError).toBeNull();
  });

  it("ignores a status write for an account that does not exist", () => {
    expect(() => db.setImapAccountStatus("im_missing", "ok")).not.toThrow();
    expect(db.getImapAccount("im_missing")).toBeNull();
  });
});

describe("resetting an account", () => {
  it("keeps the IMAP credential, but drops the data and the 'last synced' stamp", () => {
    db.upsertImapAccount({ ...ACCOUNT, id: "im_reset", email: "reset@example.com" });
    db.upsertMailbox("im_reset", "reset@example.com", undefined, "imap");
    const folderId = db.upsertFolder("im_reset", "INBOX");
    db.insertMails([
      { id: "m_reset", subject: "hello", domain: "b.com", sender: "a@b.com", mailboxId: "im_reset", folderId, size: 10, date: "2025-01-01" },
    ]);
    db.setImapAccountStatus("im_reset", "ok");
    db.touchImapAccountSynced("im_reset");
    expect(db.getImapAccount("im_reset")!.lastSyncedAt).not.toBeNull();

    db.resetAccountData("im_reset");

    // The scanned data is gone…
    expect(db.getMailbox("im_reset")).toBeNull();
    expect(db.getMailCount("im_reset")).toBe(0);
    // …but the account is still connected, so the user can pick it and scan it again
    // without re-entering the credential.
    expect(db.getImapAccount("im_reset")).not.toBeNull();
    // A "last synced" stamp describing mail that no longer exists would be a lie.
    expect(db.getImapAccount("im_reset")!.lastSyncedAt).toBeNull();
    // The connection itself is unaffected — the credential still works.
    expect(db.getImapAccount("im_reset")!.syncStatus).toBe("ok");
  });
});
