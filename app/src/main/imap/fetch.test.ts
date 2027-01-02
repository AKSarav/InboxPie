import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first so
// these tests never touch the developer's real database.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-imap-fetch-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("../db/inboxpie-db").InboxPieDB;
let fetch: typeof import("./fetch");

/**
 * A stand-in for an IMAP connection: the server holds `exists` messages, the highest
 * one being `maxUid`, and UIDs are handed out from 1 upwards.
 */
function fakeClient(exists: number, maxUid: number) {
  const searches: string[] = [];
  return {
    searches,
    async mailboxOpen() {
      return { uidValidity: 1, exists, path: "INBOX" };
    },
    async search(query: { uid: string }) {
      searches.push(query.uid);
      const range = query.uid.split(":");
      const from = Number(range[0]);
      const out: number[] = [];
      for (let uid = from; uid <= maxUid; uid++) out.push(uid);
      return out;
    },
    async *fetch(range: string) {
      for (const uid of range.split(",").map(Number)) {
        yield {
          uid,
          size: 100,
          flags: new Set<string>(),
          envelope: { subject: `mail ${uid}`, messageId: `<m${uid}@example.com>` },
        };
      }
    },
  };
}

/** Store `count` mails for an account, so the local copy can back (or fail to back) a watermark. */
function seedMail(accountId: string, count: number): void {
  db.upsertMailbox(accountId, `${accountId}@example.com`, undefined, "imap");
  const folderId = db.upsertFolder(accountId, "INBOX");
  db.insertMails(
    Array.from({ length: count }, (_, i) => ({
      id: `${accountId}-m${i}`, subject: "s", domain: "b.com", sender: "a@b.com",
      mailboxId: accountId, folderId, size: 10, date: "2025-01-01",
    })),
  );
}

beforeAll(async () => {
  db = (await import("../db/inboxpie-db")).inboxPieDb;
  fetch = await import("./fetch");
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("scanFolder's watermark check", () => {
  it("fetches only what is new when the local copy backs the watermark", async () => {
    const account = "im_fetch_ok";
    // The server holds 3 messages, we have all 3 stored, the watermark says "up to 3".
    seedMail(account, 3);
    db.saveImapSyncState(account, "INBOX", 1, 3);

    const client = fakeClient(3, 3);
    const result = await fetch.scanFolder(client as never, {
      accountId: account, accountName: "a@example.com", folder: "INBOX", folderType: "inbox",
    });

    expect(result.records).toHaveLength(0);
    expect(client.searches).toEqual(["4:*"]);
    expect(db.getImapSyncState(account, "INBOX")!.lastUid).toBe(3);
  });

  it("drops a watermark the local copy cannot back and refetches the whole folder", async () => {
    const account = "im_fetch_broken";
    // The server holds 100 messages; we hold ONE. The watermark claims everything up to
    // UID 100 is stored — it is not. This is the state an account lands in when the mail
    // was deleted (a reset) but the watermark was not: the scan would ask for UIDs after
    // 100, get nothing, and the account would stay at one mail forever.
    seedMail(account, 1);
    db.saveImapSyncState(account, "INBOX", 1, 100);

    const client = fakeClient(100, 100);
    const result = await fetch.scanFolder(client as never, {
      accountId: account, accountName: "a@example.com", folder: "INBOX", folderType: "inbox",
    });

    // The whole folder was fetched, not just the tail.
    expect(result.records).toHaveLength(100);
    expect(client.searches).toEqual(["101:*", "1:*"]);
    // And the stale watermark is gone, so the next scan starts from what we really have.
    expect(db.getImapSyncState(account, "INBOX")).toBeNull();
  });

  it("keeps the watermark when mail deleted on the server leaves us with more, not fewer", async () => {
    const account = "im_fetch_deleted";
    // The server holds 2 messages (the user deleted 3 of the 5 we had), we have 5.
    seedMail(account, 5);
    db.saveImapSyncState(account, "INBOX", 1, 5);

    const client = fakeClient(2, 5);
    const result = await fetch.scanFolder(client as never, {
      accountId: account, accountName: "a@example.com", folder: "INBOX", folderType: "inbox",
    });

    // No refetch — the watermark still holds, we just have more than the server does.
    expect(client.searches).toEqual(["6:*"]);
    expect(result.records).toHaveLength(0);
  });

  it("keeps the watermark when same-folder duplicates make us hold a little less than the server", async () => {
    const account = "im_fetch_dupes";
    // The server holds 110 messages, but 10 are copies of another message in the same folder
    // (same Message-ID), so only 100 rows exist locally. That is not lost mail.
    seedMail(account, 100);
    db.saveImapSyncState(account, "INBOX", 1, 100);

    const client = fakeClient(110, 100);
    const result = await fetch.scanFolder(client as never, {
      accountId: account, accountName: "a@example.com", folder: "INBOX", folderType: "inbox",
    });

    expect(client.searches).toEqual(["101:*"]);
    expect(result.records).toHaveLength(0);
    expect(db.getImapSyncState(account, "INBOX")!.lastUid).toBe(100);
  });

  it("does not re-fetch the newest mail when nothing is new (N:* always includes the last message)", async () => {
    const account = "im_fetch_quirk";
    seedMail(account, 5);
    db.saveImapSyncState(account, "INBOX", 1, 5);

    const client = fakeClient(5, 5) as any;
    const search = client.search;
    client.search = async (q: { uid: string }) => (await search(q)).concat(q.uid.startsWith("6:") ? [5] : []);
    const result = await fetch.scanFolder(client as never, {
      accountId: account, accountName: "a@example.com", folder: "INBOX", folderType: "inbox",
    });

    expect(result.records).toHaveLength(0);
  });

  it("does not refetch when the folder is one of several that share the same mail", async () => {
    const account = "im_fetch_labels";
    // Gmail labels every copy of a message, so the same mail sits in INBOX and in
    // "[Gmail]/All Mail". The local rows are deduplicated by message id, so the second
    // folder has no rows of its own — that must NOT look like lost mail.
    seedMail(account, 3000);
    db.saveImapSyncState(account, "[Gmail]/All Mail", 1, 3000);

    const client = fakeClient(3000, 3000);
    const result = await fetch.scanFolder(client as never, {
      accountId: account, accountName: "a@example.com", folder: "[Gmail]/All Mail", folderType: "all",
    });

    expect(client.searches).toEqual(["3001:*"]);
    expect(result.records).toHaveLength(0);
    expect(db.getImapSyncState(account, "[Gmail]/All Mail")!.lastUid).toBe(3000);
  });
});

describe("backfillListHeaders", () => {
  it("records the mailing-list flag of stored mail that predates it, by locator", async () => {
    const acct = "im_listbf";
    db.upsertMailbox(acct, "l@example.com", undefined, "imap");
    const folderId = db.upsertFolder(acct, "INBOX");
    const loc = (uid: number) => JSON.stringify({ accountId: acct, folder: "INBOX", uidValidity: 1, uid });
    db.insertMails([1, 2].map((uid) => ({
      id: `${acct}-${uid}`, subject: "s", domain: "b.com", sender: "a@b.com", mailboxId: acct, folderId,
      size: 10, date: "2025-01-01", provider: "imap", identifier_id: loc(uid),
    })));
    const client = {
      async search() { return [1, 2, 3]; },
      async *fetch(range: string) {
        for (const uid of range.split(",").map(Number)) {
          yield { uid, headers: Buffer.from(uid === 1 ? "List-Id: <news.example.com>\r\n\r\n" : "\r\n") };
        }
      },
    };
    expect(await fetch.backfillListHeaders(client as any, acct, "INBOX", 1)).toBe(2);
    const flags = db.getMailRecords([{ accountId: acct, path: "INBOX" }]).map((r) => [r.id, r.listMail]).sort();
    expect(flags).toEqual([[`${acct}-1`, true], [`${acct}-2`, false]]);
    expect(await fetch.backfillListHeaders(client as any, acct, "INBOX", 1)).toBe(0);   // nothing left unknown
  });
});

describe("Sent to: me / CC'd / other", () => {
  it("is read from the envelope against the account's own address", async () => {
    const { addressedFromEnvelope } = await import("./normalize");
    const me = new Set(["me@x.com"]);
    expect(addressedFromEnvelope({ from: [{ address: "a@y.com" }], to: [{ address: "ME@x.com" }] }, me)).toBe("to");
    expect(addressedFromEnvelope({ from: [{ address: "a@y.com" }], to: [{ address: "b@y.com" }], cc: [{ address: "me@x.com" }] }, me)).toBe("cc");
    expect(addressedFromEnvelope({ from: [{ address: "list@y.com" }], to: [{ address: "list@y.com" }] }, me)).toBe("other");
    expect(addressedFromEnvelope({ from: [{ address: "a@y.com" }] }, new Set())).toBeUndefined();   // own address unknown
  });

  it("is backfilled for stored mail that predates it, then never asked again", async () => {
    const acct = "im_addrbf";
    db.upsertMailbox(acct, "me@x.com", undefined, "imap");
    const folderId = db.upsertFolder(acct, "INBOX");
    const loc = (uid: number) => JSON.stringify({ accountId: acct, folder: "INBOX", uidValidity: 1, uid });
    db.insertMails([1, 2].map((uid) => ({
      id: `${acct}-${uid}`, subject: "s", domain: "y.com", sender: "a@y.com", mailboxId: acct, folderId,
      size: 10, date: "2025-01-01", provider: "imap", identifier_id: loc(uid),
    })));
    const client = {
      async search() { return [1, 2]; },
      async *fetch(range: string) {
        for (const uid of range.split(",").map(Number)) {
          yield { uid, envelope: { from: [{ address: "a@y.com" }], to: [{ address: uid === 1 ? "me@x.com" : "team@y.com" }] } };
        }
      },
    };
    expect(await fetch.backfillEnvelopeFacts(client as any, acct, "INBOX", 1, new Set(["me@x.com"]))).toBe(2);
    const got = db.getMailRecords([{ accountId: acct, path: "INBOX" }]).map((r) => [r.id, r.addressed]).sort();
    expect(got).toEqual([[`${acct}-1`, "to"], [`${acct}-2`, "other"]]);
    expect(await fetch.backfillEnvelopeFacts(client as any, acct, "INBOX", 1, new Set(["me@x.com"]))).toBe(0);
  });
});

describe("which folders a sync reads", () => {
  it("all of the mail — Sent and Archive included — but not Trash, Spam, Drafts, Gmail's Starred/Important, or removed folders", async () => {
    const { foldersToSync } = await import("./fetch");
    const f = (path: string, folderType: string, specialUse: string | null = null) => ({ path, folderType, specialUse });
    const folders = [f("INBOX", "inbox"), f("Sent", "sent"), f("Archive", "archives"), f("Trash", "trash"), f("Spam", "junk"),
      f("Drafts", "drafts"), f("[Gmail]/All Mail", "all"), f("[Gmail]/Starred", "custom", "\\Flagged"), f("[Gmail]/Important", "custom", "\\Important"),
      f("Receipts", "custom"), f("Old stuff", "custom")];
    expect(foldersToSync(folders, new Set(["Old stuff"])).map((x) => x.path)).toEqual(["INBOX", "Sent", "Archive", "[Gmail]/All Mail", "Receipts"]);
  });
});
