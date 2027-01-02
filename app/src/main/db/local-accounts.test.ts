import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Throwaway HOME so the real ~/.inboxpie is never touched.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-local-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;
beforeAll(async () => { db = (await import("./inboxpie-db")).inboxPieDb; });
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("removing the Apple Mail and Thunderbird accounts", () => {
  it("drops InboxPie's copy of every local account, keeps IMAP accounts, and is a no-op the second time", () => {
    for (const [id, provider] of [["am_1", "apple-mail"], ["tb_1", "thunderbird"], ["im_1", "imap"]] as const) {
      db.upsertMailbox(id, `${id}@example.com`, undefined, provider);
      const f = db.upsertFolder(id, "INBOX");
      db.insertMails([{ id: `${id}-m`, mailboxId: id, folderId: f, sender: "a@x.com", domain: "x.com", size: 1, subject: "s", date: "2026-01-01" }] as any);
    }
    db.setPreference("active_mail_provider", "apple-mail");

    expect(db.removeLocalMailboxes()).toBe(2);
    expect(db.getMailboxes().map((m) => m.id)).toEqual(["im_1"]);
    expect(db.getMailboxMailIds("am_1")).toEqual([]);
    expect(db.getMailboxMailIds("im_1")).toEqual(["im_1-m"]);
    expect(db.getPreference("active_mail_provider", null)).toBe("imap");
    expect(db.removeLocalMailboxes()).toBe(0);
  });
});
