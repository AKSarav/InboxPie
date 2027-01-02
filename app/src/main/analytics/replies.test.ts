import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-replies-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

const A = "im_rep";
const day = (n: number) => new Date(Date.UTC(2026, 10, 1 + n, 10)).toISOString();
let R: typeof import("./replies");

beforeAll(async () => {
  const { inboxPieDb: db } = await import("../db/inboxpie-db");
  R = await import("./replies");
  db.upsertMailbox(A, "me@x.com", undefined, "imap");
  const inbox = db.upsertFolder(A, "INBOX"), sent = db.upsertFolder(A, "Sent");
  const got = (mid: string, subject: string, sender: string, d: number, inReplyTo = "") =>
    ({ id: `${A}:${mid}`, mailboxId: A, folderId: inbox, sender, domain: sender.split("@")[1], size: 1, subject, date: day(d), folderType: "inbox", inReplyTo });
  const mine = (mid: string, subject: string, d: number, inReplyTo = "") =>
    ({ id: `${A}:${mid}`, mailboxId: A, folderId: sent, sender: "me@x.com", domain: "x.com", size: 1, subject, date: day(d), folderType: "sent", inReplyTo });
  db.insertMails([
    got("northwind-1", "Interview availability", "hr@northwind.com", 0),
    mine("me-1", "Re: Interview availability", 1, "northwind-1"),            // "Let me confirm the timing" — replied last
    got("globex-1", "Your Globex interview process", "jobs@globex.example", 2),  // never answered
    got("contoso-1", "Contoso video interview", "hr@contoso.me", 3),
    mine("me-2", "Re: Contoso video interview", 4, "contoso-1"),
    got("contoso-2", "Re: Contoso video interview", "hr@contoso.me", 5, "me-2"),  // they wrote again
    got("fabrikam-1", "Interview slot", "hr@fabrikam.com", 6),
    mine("me-3", "RE: interview  slot", 7),                                 // no In-Reply-To: matched by subject
    got("old-1", "Interview feedback", "hr@old.com", 8),
    mine("me-4", "Re: Interview feedback", 100),                            // same subject, 92 days later: not a reply
  ] as any);
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("reply status — who owes the next move", () => {
  it("reads each conversation's last message: theirs is the user's move, the user's is 'replied last'", () => {
    const ids = ["northwind-1", "globex-1", "contoso-1", "contoso-2", "fabrikam-1", "old-1"].map((m) => `${A}:${m}`);
    const by = Object.fromEntries(R.conversationStatus(A, ids).map((c) => [c.id.split(":")[1], c]));
    expect(by["northwind-1"]).toMatchObject({ status: "you_replied_last", myLast: { id: `${A}:me-1` } });
    expect(by["globex-1"]).toMatchObject({ status: "not_replied", myLast: null });
    expect(by["contoso-1"]).toMatchObject({ status: "they_wrote_again" });
    expect(by["contoso-2"]).toBeUndefined();                              // same conversation: one row
    expect(by["fabrikam-1"]).toMatchObject({ status: "you_replied_last", myLast: { id: `${A}:me-3` } });
    expect(by["old-1"]).toMatchObject({ status: "not_replied" });
  });

  it("reads only what the user wrote in a reply, never the quoted original", () => {
    expect(R.replyText("Let me confirm the timing and get back.\n\nOn Mon, 3 Nov 2026 at 10:00, HR <hr@northwind.com> wrote:\n> Are you free Thursday?"))
      .toBe("Let me confirm the timing and get back.");
    expect(R.replyText("Thursday 3 pm works.\n-----Original Message-----\nFrom: hr")).toBe("Thursday 3 pm works.");
    expect(R.replyText("x".repeat(500)).length).toBe(300);
  });

  it("strips reply prefixes before matching subjects", () => {
    expect(R.baseSubject("RE: Fwd: Re:  Interview   slot")).toBe("interview slot");
  });
});
