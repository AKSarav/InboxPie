import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-activity-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;
beforeAll(async () => {
  db = (await import("./inboxpie-db")).inboxPieDb;
  db.upsertMailbox("im_a", "a@example.com", undefined, "imap");
  db.upsertMailbox("im_b", "b@example.com", undefined, "imap");
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("activity", () => {
  it("merges actions, scans and past index runs for one account, newest first, and never another account's", () => {
    const folder = db.upsertFolder("im_a", "INBOX");
    const scan = db.startScanAudit("im_a", folder);
    db.completeScanAudit(scan, 42);
    // Index runs are no longer made, but the history of past ones still shows.
    (db as any).get().prepare("INSERT INTO index_audit(mailbox_id, folders, status) VALUES('im_a', 'INBOX', 'success')").run();
    db.logAction("im_a", { action: "trash", summary: "Moved 3 of 5 emails to Trash", count: 3, status: "partial", error: "uid 9 gone" });
    db.logAction("im_b", { action: "vb-add", summary: "not mine" });

    const rows = db.getActivity("im_a");
    expect(rows.map((r) => r.kind).sort()).toEqual(["action", "index", "scan"]);
    expect(rows.find((r) => r.kind === "scan")).toMatchObject({ summary: "INBOX", count: 42, status: "success" });
    expect(rows.find((r) => r.kind === "action")).toMatchObject({ action: "trash", status: "partial", error: "uid 9 gone" });
    expect(rows.some((r) => r.summary === "not mine")).toBe(false);
  });

  it("names each row's account, merges accounts on request, and shows the emails a move touched where they are now", () => {
    const trash = db.upsertFolder("im_a", "Trash");
    db.insertMails([{ id: "im_a:m1", mailboxId: "im_a", folderId: trash, sender: "x@y.com", domain: "y.com", size: 1, subject: "Old promo", date: "2026-01-01" }] as any);
    db.logAction("im_a", { action: "trash", summary: "Moved 2 of 2 emails to Trash", count: 2, mailIds: ["im_a:m1", "im_a:gone"] });
    const row = db.getActivity("im_a").find((r) => r.summary === "Moved 2 of 2 emails to Trash")!;
    expect(row).toMatchObject({ account: "a@example.com", mailbox_id: "im_a", email_count: 2 });
    expect(db.getActionMails(row.action_id!, ["im_a"])).toMatchObject([{ id: "im_a:m1", subject: "Old promo", folder: "Trash" }]);
    expect(db.getActionMails(row.action_id!, ["im_b"])).toEqual([]);           // only for accounts that are asked for
    expect(new Set(db.getActivity(["im_a", "im_b"]).map((r) => r.account))).toEqual(new Set(["a@example.com", "b@example.com"]));
  });

  it("is cleared with the account's data", () => {
    db.resetAccountData("im_a");
    expect(db.getActivity("im_a")).toEqual([]);
    expect(db.getActivity("im_b")).toHaveLength(1);
  });
});

describe("account stats", () => {
  it("counts each account's emails, unread, size and folders — never mixing accounts", () => {
    const f = db.upsertFolder("im_b", "INBOX");
    db.upsertFolder("im_b", "Archive");
    db.insertMails([
      { id: "s1", mailboxId: "im_b", folderId: f, sender: "a@x.com", domain: "x.com", size: 1000, subject: "s", date: "2026-01-01", read: true },
      { id: "s2", mailboxId: "im_b", folderId: f, sender: "a@x.com", domain: "x.com", size: 500, subject: "s", date: "2026-01-02", read: false },
    ] as any);
    const st = db.getAccountStats();
    expect(st["im_b"]).toEqual({ emails: 2, unread: 1, size: 1500, folders: 2 });
    expect(st["im_a"]?.emails ?? 0).toBe(0);
  });
});
