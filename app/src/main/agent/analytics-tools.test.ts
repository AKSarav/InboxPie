import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// reply_status reads bodies through the content fetcher, whose imports touch Electron — not there under vitest
vi.mock("electron", () => ({ app: { isPackaged: true }, safeStorage: {} }));

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-atools-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let tools: Record<string, { invoke: (a: unknown) => Promise<string> }>;
const selected: Array<import("./analytics-tools").ReviewSelection> = [];

beforeAll(async () => {
  const { inboxPieDb: db } = await import("../db/inboxpie-db");
  const { makeAnalyticsTools } = await import("./analytics-tools");
  for (const mb of ["im_t", "im_other"]) {
    db.upsertMailbox(mb, `${mb}@x.com`, undefined, "imap");
    const f = db.upsertFolder(mb, "INBOX");
    db.insertMails(Array.from({ length: 6 }, (_, i) => ({
      id: `${mb}-p${i}`, mailboxId: mb, folderId: f, sender: "promo@spam.com", domain: "spam.com", size: 2_000_000,
      subject: "Sale", date: new Date(Date.UTC(2026, 0, 1 + i * 7)).toISOString(), read: false, folderType: "inbox",
    })) as any);
  }
  const list = makeAnalyticsTools({ mailboxId: "im_t", ids: new Set(), key: "k" }, (s) => selected.push(s));
  tools = Object.fromEntries(list.map((t: any) => [t.name, t]));
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("analytics tools for the agents", () => {
  it("cleanup_candidates reports the clutter with numbers counted in code", async () => {
    const out = JSON.parse(await tools.cleanup_candidates!.invoke({}));
    expect(out.totals).toMatchObject({ emails: 6, unread: 6, unread_pct: 100 });
    expect(out.never_opened_all).toMatchObject({ senders: 1, emails: 6 });
    expect(out.never_opened_senders[0]).toMatchObject({ sender: "promo@spam.com", emails: 6, unread: 6, size_mb: 11 });
  });

  it("recurring_senders finds the weekly sender and how little of it is read", async () => {
    const out = JSON.parse(await tools.recurring_senders!.invoke({}));
    expect(out.summary).toMatchObject({ senders: 1, emails: 6, read_under_10pct: { senders: 1, emails: 6 } });
    expect(out.recurring_senders[0]).toMatchObject({ sender: "promo@spam.com", frequency: "Weekly", emails: 6, read_pct: 0 });
  });

  it("select_for_review selects this account's matching mail only, and moves nothing", async () => {
    const out = JSON.parse(await tools.select_for_review!.invoke({ label: "Promotions", senders: ["promo@spam.com"] }));
    expect(out.selected).toBe(6);
    expect(selected.at(-1)!).toMatchObject({ label: "Promotions", needsCare: false, stats: { emails: 6, senders: 1, unread: 6, size: 12_000_000 } });
    expect(selected.at(-1)!.stats.topSenders[0]).toMatchObject({ sender: "promo@spam.com", count: 6 });
    expect(selected.at(-1)!.ids.every((id) => id.startsWith("im_t-"))).toBe(true);
    const none = JSON.parse(await tools.select_for_review!.invoke({ label: "Nothing", senders: ["nobody@x.com"] }));
    expect(none.selected).toBe(0);
    expect(selected).toHaveLength(1);   // an empty match selects nothing
  });

  it("picks whole analytics groups in one call, and later groups leave out mail already selected", async () => {
    const { makeAnalyticsTools } = await import("./analytics-tools");
    const picked: typeof selected = [];
    const t = Object.fromEntries(makeAnalyticsTools({ mailboxId: "im_t", ids: new Set(), key: "k" }, (s) => picked.push(s)).map((x: any) => [x.name, x]));
    expect(JSON.parse(await t.select_for_review.invoke({ label: "Weekly, never read", frequency: ["Weekly"], sender_max_read_pct: 0 })).selected).toBe(6);
    expect(JSON.parse(await t.select_for_review.invoke({ label: "Never opened", sender_max_read_pct: 0, sender_min_emails: 5 })).selected).toBe(0);
    expect(JSON.parse(await t.select_for_review.invoke({ label: "Daily", frequency: ["Daily"] })).selected).toBe(0);
    expect(picked.map((p) => p.label)).toEqual(["Weekly, never read"]);
  });

  it("refuses a \"check yourself\" group built from a broad rule — it has to name its senders", async () => {
    const { makeAnalyticsTools } = await import("./analytics-tools");
    const picked: typeof selected = [];
    const t = Object.fromEntries(makeAnalyticsTools({ mailboxId: "im_t", ids: new Set(), key: "k" }, (s) => picked.push(s)).map((x: any) => [x.name, x]));
    const broad = JSON.parse(await t.select_for_review.invoke({ label: "Money mail", needs_care: true, sender_max_read_pct: 50 }));
    expect(broad).toMatchObject({ selected: 0, error: "needs_care_needs_names" });
    expect(picked).toHaveLength(0);                                   // nothing taken, so the clean-up groups keep it
    expect(JSON.parse(await t.select_for_review.invoke({ label: "Bills", needs_care: true, senders: ["promo@spam.com"] })).selected).toBe(6);
  });
});

describe("priority senders and size", () => {
  it("never sweeps a DailyPie priority sender into a group unless named, and selects by size", async () => {
    const A = await import("../analytics");
    const { makeAnalyticsTools } = await import("./analytics-tools");
    A.savePrioritySenders("im_t", ["promo@spam.com"]);
    const t: any = Object.fromEntries(makeAnalyticsTools({ mailboxId: "im_t", ids: new Set(), key: "k" }, () => {}).map((x: any) => [x.name, x]));
    expect(JSON.parse(await t.select_for_review.invoke({ label: "Never opened", sender_max_read_pct: 0 })).selected).toBe(0);
    expect(JSON.parse(await t.select_for_review.invoke({ label: "Named", senders: ["promo@spam.com"], min_size_mb: 1 })).selected).toBe(6);
    A.savePrioritySenders("im_t", []);
  });
});

describe("reply_status", () => {
  it("tells the agent who owes the next move, with only the user's own words from their last reply", async () => {
    const { inboxPieDb: db } = await import("../db/inboxpie-db");
    const { makeAnalyticsTools } = await import("./analytics-tools");
    const M = "im_t";
    const inbox = db.upsertFolder(M, "INBOX"), sent = db.upsertFolder(M, "Sent");
    db.insertMails([
      { id: `${M}:inv-1`, mailboxId: M, folderId: inbox, sender: "hr@northwind.com", domain: "northwind.com", size: 1, subject: "Interview availability", date: "2026-11-01T10:00:00Z", folderType: "inbox", inReplyTo: "" },
      { id: `${M}:rep-1`, mailboxId: M, folderId: sent, sender: "me@x.com", domain: "x.com", size: 1, subject: "Re: Interview availability", date: "2026-11-02T10:00:00Z", folderType: "sent", inReplyTo: "inv-1" },
      { id: `${M}:inv-2`, mailboxId: M, folderId: inbox, sender: "jobs@globex.example", domain: "globex.example", size: 1, subject: "Globex interview process", date: "2026-11-03T10:00:00Z", folderType: "inbox", inReplyTo: "" },
    ] as any);
    db.saveBodyTexts([{ id: `${M}:rep-1`, body_text: "Let me confirm the timing.\nOn Sun, HR wrote:\n> Are you free Thursday?" }]);
    const found: string[] = [];
    const t: any = Object.fromEntries(makeAnalyticsTools({ mailboxId: M, ids: new Set(), key: "k" }, () => {}, { onFound: (h) => found.push(...h.map((x) => x.id)) }).map((x: any) => [x.name, x]));
    const out = JSON.parse(await t.reply_status.invoke({ query: "interview" }));
    const by = Object.fromEntries(out.conversations.map((c: any) => [c.email, c]));
    expect(by["hr@northwind.com"]).toMatchObject({ status: "You replied last", my_last_reply: "Let me confirm the timing." });
    expect(by["jobs@globex.example"]).toMatchObject({ status: "You haven't replied" });
    expect(by["me@x.com"]).toBeUndefined();                          // the user's own Sent mail is never a row
    expect(found.sort()).toEqual([`${M}:inv-1`, `${M}:inv-2`]);     // the answer's sources
  });
});
