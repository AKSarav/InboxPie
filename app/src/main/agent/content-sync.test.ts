import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-content-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

type DB = import("../db/inboxpie-db").InboxPieDB;
let db: DB;
let syncAllContent: typeof import("./content-sync").syncAllContent;
const MB = "im_c";
const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();
const noSleep = async () => {};

beforeAll(async () => {
  db = (await import("../db/inboxpie-db")).inboxPieDb;
  syncAllContent = (await import("./content-sync")).syncAllContent;
  db.upsertMailbox(MB, "c@x.com", undefined, "imap");
  const inbox = db.upsertFolder(MB, "INBOX");
  const trash = db.upsertFolder(MB, "Trash");
  db.insertMails([
    ...Array.from({ length: 5 }, (_, i) => ({ id: `m${i}`, mailboxId: MB, folderId: inbox, sender: "a@x.com", domain: "x.com", size: 1, subject: "s", date: day(i), read: false, folderType: "inbox", identifier_id: `loc${i}` })),
    { id: "bin", mailboxId: MB, folderId: trash, sender: "a@x.com", domain: "x.com", size: 1, subject: "s", date: day(9), read: false, folderType: "trash", identifier_id: "locbin" },
  ] as any);
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

/** A fake reader that saves what it reads, like fetchContentForEmails does. */
const reader = (fail: Set<string>, seen: string[][]) => async (ids: string[]) => {
  seen.push(ids);
  const out = ids.map((id) => fail.has(id) ? { mailId: id, body_text: null, error: "Fetch failed: gone" } : { mailId: id, body_text: `body of ${id}` });
  db.saveBodyTexts(out.filter((r) => r.body_text).map((r) => ({ id: r.mailId, body_text: r.body_text! })));
  return out;
};

describe("content download for all mail", () => {
  it("reads every missing body newest first, skips Trash, and doesn't retry one that failed", async () => {
    const seen: string[][] = [];
    const r = await syncAllContent(MB, () => false, { fetch: reader(new Set(["m2"]), seen) as any, sleep: noSleep });
    expect(r).toEqual({ stored: 4, failed: 1 });
    expect(seen[0]).toEqual(["m4", "m3", "m2", "m1", "m0"]);
    expect(seen.flat()).not.toContain("bin");
    expect(db.getContentStats(MB)).toMatchObject({ total: 5, stored: 4, failed: 1 });

    const again: string[][] = [];
    expect(await syncAllContent(MB, () => false, { fetch: reader(new Set(), again) as any, sleep: noSleep })).toEqual({ stored: 0, failed: 0 });
    expect(again).toEqual([]);                                        // nothing left, the failed one is not re-read
  });

  it("a chunk where nothing could be read (offline) is retried later, not written off", async () => {
    const f = db.upsertFolder(MB, "INBOX");
    db.insertMails([{ id: "late", mailboxId: MB, folderId: f, sender: "a@x.com", domain: "x.com", size: 1, subject: "s", date: day(20), read: false, folderType: "inbox", identifier_id: "loclate" }] as any);
    const r = await syncAllContent(MB, () => false, { fetch: reader(new Set(["late"]), []) as any, sleep: noSleep });
    expect(r.stopped).toBe("Fetch failed: gone");
    expect(db.getMailsMissingBody(MB)).toEqual(["late"]);             // still waiting, not marked failed
    expect((await syncAllContent(MB, () => false, { fetch: reader(new Set(), []) as any, sleep: noSleep })).stored).toBe(1);
  });

  it("puts Deep search mail first, and waits while AgentChat is busy", async () => {
    const f = db.upsertFolder(MB, "INBOX");
    db.insertMails([
      { id: "old-pick", mailboxId: MB, folderId: f, sender: "pick@x.com", domain: "x.com", size: 1, subject: "s", date: day(-100), read: false, folderType: "inbox", identifier_id: "lp" },
      { id: "newest", mailboxId: MB, folderId: f, sender: "a@x.com", domain: "x.com", size: 1, subject: "s", date: day(30), read: false, folderType: "inbox", identifier_id: "ln" },
    ] as any);
    db.addInclusionSender(MB, "pick@x.com");
    expect(db.getMailsMissingBody(MB)).toEqual(["old-pick", "newest"]);
    let busy = 2;
    const seen: string[][] = [];
    await syncAllContent(MB, () => false, { fetch: reader(new Set(), seen) as any, sleep: noSleep, isChatBusy: () => busy-- > 0 });
    expect(busy).toBeLessThan(0);                                     // it asked until the chat was done
    expect(seen.flat()).toEqual(["old-pick", "newest"]);
  });
});

describe("what to read first, and what not to read at all", () => {
  it("reads ordinary mail before mailing lists, and skips a sender that floods the account unless the user picked it", async () => {
    const N = "im_n";
    db.upsertMailbox(N, "n@x.com", undefined, "imap");
    const f = db.upsertFolder(N, "INBOX");
    const ago = (h: number) => new Date(Date.now() - h * 3600e3).toISOString();
    const mail = (id: string, sender: string, h: number, listMail: boolean) =>
      ({ id, mailboxId: N, folderId: f, sender, domain: sender.split("@")[1], size: 1, subject: "s", date: ago(h), read: false, folderType: "inbox", identifier_id: "l-" + id, listMail });
    db.insertMails([
      mail("person-old", "priya@work.example", 48, false),
      mail("person-new", "sam@work.example", 1, false),
      mail("group", "team@lists.example", 2, true),                              // a mailing list, but a quiet one: read last
      ...Array.from({ length: 101 }, (_, i) => mail(`bot${i}`, "alerts@ci.example", 3 + i, true)),   // floods the account
    ] as any);
    db.addInclusionMails(N, ["bot7"]);                                            // the user added this one: it's read first
    expect(db.getMailsMissingBody(N, 500)).toEqual(["bot7", "person-new", "person-old", "group"]);
    expect(db.getContentStats(N)).toMatchObject({ total: 104, stored: 0, skipped: 100 });
  });
});
