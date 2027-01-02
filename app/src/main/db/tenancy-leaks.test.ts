import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Two accounts that look alike (same folder name) must never see or change each other's data.
// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-tenancy-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;
const A = "im_a";
const B = "im_b";
const folderOf: Record<string, number> = {};

const raw = () => (db as any).get();

function seed(mailboxId: string, folderName: string, ids: string[]) {
  db.upsertMailbox(mailboxId, `${mailboxId}@example.com`, undefined, "imap");
  const folderId = db.upsertFolder(mailboxId, folderName);
  folderOf[mailboxId] = folderId;
  db.insertMails(ids.map((id) => ({
    id, subject: "s", domain: "b.com", sender: "a@b.com", mailboxId, folderId, size: 1, date: "2025-01-01",
    folderType: "inbox", read: false,
  })));
}

beforeAll(async () => {
  db = (await import("./inboxpie-db")).inboxPieDb;
  seed(A, "INBOX", ["a1", "a2"]);
  seed(B, "INBOX", ["b1", "b2", "b3"]);
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("deleteFolders", () => {
  it("deletes only this account's folder — another account's same-named folder and mail survive", () => {
    const removed = db.deleteFolders(A, [folderOf[A]!]);
    expect(removed).toEqual({ mails: 2, folders: 1 });
    expect(db.getMailCount(A)).toBe(0);
    expect(db.getMailCount(B)).toBe(3);
    expect(db.getFolderNamesForMailbox(B)).toEqual(["INBOX"]);
  });

  it("refuses a folder id that belongs to another account", () => {
    expect(db.deleteFolders(A, [folderOf[B]!])).toEqual({ mails: 0, folders: 0 });
    expect(db.getMailCount(B)).toBe(3);
  });

  it("getFolderNames resolves only the account's own folders", () => {
    expect(db.getFolderNames(A, [folderOf[B]!])).toEqual({});
    expect(db.getFolderNames(B, [folderOf[B]!])).toEqual({ [String(folderOf[B])]: "INBOX" });
  });
});

describe("mail ids from the page", () => {
  it("filterMailIdsToMailbox cuts an id list down to the account's own mail", () => {
    seed(A, "INBOX", ["a1", "a2"]);                 // the deleteFolders tests above removed account A's mail
    expect(db.filterMailIdsToMailbox(A, ["a1", "b1", "ghost", "a2"])).toEqual(["a1", "a2"]);
  });
});

describe("rescanning a message that sits in two folders", () => {
  it("does not let the second folder's copy overwrite the first folder's display fields", () => {
    db.upsertMailbox("im_c", "c@example.com", undefined, "imap");
    const inbox = db.upsertFolder("im_c", "INBOX");
    const all = db.upsertFolder("im_c", "[Gmail]/All Mail");
    const base = { id: "c1", subject: "s", domain: "b.com", sender: "a@b.com", mailboxId: "im_c", size: 1, date: "2025-01-01" };
    db.insertMails([{ ...base, folderId: inbox, folderType: "inbox", read: false }]);
    db.insertMails([{ ...base, folderId: all, folderType: "all", read: true }]);   // the All Mail copy of the same message

    const row = raw().prepare("SELECT folder_id, folder_type, is_read FROM mails WHERE id = 'c1'").get();
    expect(row.folder_id).toBe(inbox);
    expect(row.folder_type).toBe("inbox");
    expect(row.is_read).toBe(0);

    db.insertMails([{ ...base, folderId: inbox, folderType: "inbox", read: true }]);  // the SAME folder's copy still refreshes
    expect(raw().prepare("SELECT is_read FROM mails WHERE id = 'c1'").get().is_read).toBe(1);
  });
});

describe("forgetGarbledBodies", () => {
  it("clears bodies with mojibake and keeps clean ones", () => {
    db.saveBodyTexts([
      { id: "b1", body_text: "It â€™s a deal" },
      { id: "b2", body_text: "Caf Ã© au lait" },
      { id: "b3", body_text: "Plain text, and AÇÃO is fine" },
    ]);
    expect(db.forgetGarbledBodies()).toBe(2);
    expect(db.getMailBodyText(B, "b1")).toBeNull();
    expect(db.getMailBodyText(B, "b2")).toBeNull();
    expect(db.getMailBodyText(B, "b3")).toBe("Plain text, and AÇÃO is fine");
  });
});
