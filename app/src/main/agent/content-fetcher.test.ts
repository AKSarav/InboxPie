import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-content-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("../db/inboxpie-db").InboxPieDB;
let fetcher: typeof import("./content-fetcher");
let imap: typeof import("../mail/imap").imapProvider;

const ACCOUNT = "im_content";
const ids = (n: number) => Array.from({ length: n }, (_, i) => `${ACCOUNT}:m${i}`);
const locator = (id: string) => JSON.stringify({ accountId: ACCOUNT, folder: "INBOX", uidValidity: 1, uid: Number(id.split(":m")[1]) + 1 });

beforeAll(async () => {
  db = (await import("../db/inboxpie-db")).inboxPieDb;
  fetcher = await import("./content-fetcher");
  imap = (await import("../mail/imap")).imapProvider;
  db.upsertMailbox(ACCOUNT, "c@example.com", undefined, "imap");
  const folderId = db.upsertFolder(ACCOUNT, "INBOX");
  db.insertMails(ids(120).map((id) => ({
    id, subject: "s", domain: "b.com", sender: "a@b.com", mailboxId: ACCOUNT, folderId, size: 1, date: "2025-01-01",
    provider: "imap", identifier_id: locator(id),
  })));
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("fetchContentForEmails", () => {
  it("reads IMAP bodies through the provider's bulk call (one connection), saves them and reports progress", async () => {
    const bulk = vi.spyOn(imap, "fetchMessageBodies").mockImplementation(async (list, onBody) => {
      for (const id of list) onBody(id, `body of ${id}`);
    });
    const single = vi.spyOn(imap, "fetchMessageBody");
    const progress: number[] = [];

    const results = await fetcher.fetchContentForEmails(ids(120), (done) => progress.push(done));

    expect(bulk).toHaveBeenCalledTimes(1);      // one call for all 120 — not 120 logins
    expect(single).not.toHaveBeenCalled();
    expect(results).toHaveLength(120);
    expect(progress.at(-1)).toBe(120);
    expect(db.getMailBodyText(ACCOUNT, `${ACCOUNT}:m7`)).toBe(`body of ${locator(`${ACCOUNT}:m7`)}`);
    bulk.mockRestore(); single.mockRestore();
  });

  it("keeps what it read when cancelled, and does not read the rest", async () => {
    db["get"]().prepare("UPDATE mails SET body_text = NULL WHERE mailbox_id = ?").run(ACCOUNT);
    let cancelled = false;
    const bulk = vi.spyOn(imap, "fetchMessageBodies").mockImplementation(async (list, onBody, shouldCancel) => {
      for (const id of list) { if (shouldCancel?.()) return; onBody(id, `body of ${id}`); }
    });

    const results = await fetcher.fetchContentForEmails(ids(120), (done) => { if (done === 3) cancelled = true; }, () => cancelled);

    expect(results).toHaveLength(3);
    expect(db.getMailBodyText(ACCOUNT, `${ACCOUNT}:m2`)).toBe(`body of ${locator(`${ACCOUNT}:m2`)}`);   // saved
    expect(db.getMailBodyText(ACCOUNT, `${ACCOUNT}:m3`)).toBeNull();                       // never read
    bulk.mockRestore();
  });

  it("reports a body that could not be read, with the reason", async () => {
    const bulk = vi.spyOn(imap, "fetchMessageBodies").mockImplementation(async (list, onBody) => {
      onBody(list[0]!, null, "folder was reorganised");
    });
    const [r] = await fetcher.fetchContentForEmails([`${ACCOUNT}:m9`]);
    expect(r).toMatchObject({ body_text: null });
    expect(r!.error).toContain("folder was reorganised");
    bulk.mockRestore();
  });
});

describe("getStoredBodyPreviews", () => {
  it("returns only mails that have a body, cut to the length asked", () => {
    const m = db.getStoredBodyPreviews([`${ACCOUNT}:m0`, `${ACCOUNT}:m3`, `${ACCOUNT}:m50`], 6);
    expect(m.get(`${ACCOUNT}:m0`)).toBe("body o");
    expect(m.has(`${ACCOUNT}:m3`)).toBe(false);
  });
});
