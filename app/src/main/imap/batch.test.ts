import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-imap-batch-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("../db/inboxpie-db").InboxPieDB;
let fetch: typeof import("./fetch");
let sync: typeof import("./sync");

/** A server holding `count` messages with UIDs 1..count, served newest-last. */
function fakeClient(count: number) {
  return {
    async mailboxOpen() { return { uidValidity: 1, exists: count, path: "INBOX" }; },
    async search(query: { uid: string }) {
      const from = Number(query.uid.split(":")[0]);
      const out: number[] = [];
      for (let uid = from; uid <= count; uid++) out.push(uid);
      return out.reverse(); // out of order on purpose — the scan must sort them
    },
    async *fetch(range: string) {
      for (const uid of range.split(",").map(Number)) {
        yield { uid, size: 1, flags: new Set<string>(), envelope: { subject: `m${uid}`, messageId: `<m${uid}@x>` } };
      }
    },
  };
}

const scan = (account: string, count: number, onBatch?: any) =>
  fetch.scanFolder(fakeClient(count) as never, {
    accountId: account, accountName: "a", folder: "INBOX", folderType: "inbox", onBatch,
  });

beforeAll(async () => {
  db = (await import("../db/inboxpie-db")).inboxPieDb;
  fetch = await import("./fetch");
  sync = await import("./sync");
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("scanFolder in chunks", () => {
  it("hands over each 2,000-message chunk with a rising watermark, and keeps nothing in memory", async () => {
    const seen: Array<{ n: number; maxUid: number }> = [];
    const result = await scan("im_batch_ok", 4500, (records: unknown[], p: { maxUid: number }) => seen.push({ n: records.length, maxUid: p.maxUid }));

    expect(seen).toEqual([{ n: 2000, maxUid: 2000 }, { n: 2000, maxUid: 4000 }, { n: 500, maxUid: 4500 }]);
    expect(result.records).toHaveLength(0);
    expect(result.fetched).toBe(4500);
  });

  it("stops at a failing chunk, so only the chunks before it were handed over", async () => {
    let calls = 0;
    await expect(scan("im_batch_fail", 4500, () => { if (++calls === 2) throw new Error("disk full"); })).rejects.toThrow("disk full");
    expect(calls).toBe(2);
  });
});

describe("storeBatchThenCommit", () => {
  it("moves the watermark after the mail is stored", () => {
    const order: string[] = [];
    sync.storeBatchThenCommit([1, 2], { accountId: "im_order", folder: "INBOX", uidValidity: 1, maxUid: 2 }, () => order.push("store"));
    expect(order).toEqual(["store"]);
    expect(db.getImapSyncState("im_order", "INBOX")!.lastUid).toBe(2);
  });

  it("never moves the watermark when storing fails", () => {
    expect(() =>
      sync.storeBatchThenCommit([1], { accountId: "im_nostore", folder: "INBOX", uidValidity: 1, maxUid: 9 }, () => { throw new Error("db locked"); }),
    ).toThrow("db locked");
    expect(db.getImapSyncState("im_nostore", "INBOX")).toBeNull();
  });
});
