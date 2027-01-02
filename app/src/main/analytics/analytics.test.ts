import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-analytics-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

import { addressedTo, computeDailyPie, computeTrends, dayStart, matchesPriority } from "./dailypie";
import { computeRecurring } from "./subscriptions";
import { computeInsights } from "./insights";
import type { MailFact } from "../db/inboxpie-db";

const NOW = new Date(2026, 11, 25, 15, 0).getTime();   // 25 Dec 2026, 15:00 local
const DAY = 86_400_000;
let n = 0;
const fact = (sender: string, hoursAgo: number, over: Partial<MailFact> = {}): MailFact => ({
  id: `m${++n}`, senderEmail: sender, senderName: sender.split("@")[0]!, domain: sender.split("@")[1]!, subject: "s",
  time: NOW - hoursAgo * 3_600_000, read: false, size: 1000, listMail: null, addressed: null, ...over,
});

afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("DailyPie (ported from the add-on)", () => {
  it("splits the day into priority, first-time senders and all others — one row per sender", () => {
    const day = [fact("boss@work.com", 1), fact("new@shop.com", 2), fact("news@site.com", 3), fact("news@site.com", 4, { read: true }), fact("old@x.com", 30)];
    const oldBoss = fact("boss@work.com", 72);   // still unread from days ago
    const firstSeen = { "boss@work.com": NOW - 400 * DAY, "new@shop.com": NOW - 2 * 3_600_000, "news@site.com": NOW - 90 * DAY, "old@x.com": NOW - 90 * DAY };
    const p = computeDailyPie(day, [oldBoss], firstSeen, { prioritySenders: ["@work.com"] }, NOW, 0);
    expect(p.stats).toEqual({ total: 4, unread: 3, newSenders: 1, priority: 2, others: 2 });   // yesterday's old@x.com is not today
    expect(p.priority.map((m) => m.senderEmail)).toEqual(["boss@work.com", "boss@work.com"]);
    expect(p.otherGroups).toEqual([{ senderEmail: "news@site.com", senderName: "news", count: 2, unread: 1, ids: expect.any(Array) }]);
    expect(p.byDomain[0]).toMatchObject({ domain: "site.com", count: 2 });
  });

  it("matches priority entries exactly, or by whole domain", () => {
    expect(matchesPriority("A@Work.com", ["a@work.com"])).toBe(true);
    expect(matchesPriority("b@work.com", ["@work.com"])).toBe(true);
    expect(matchesPriority("b@notwork.com", ["@work.com"])).toBe(false);
  });

  it("reads how a message reached the user from its headers", () => {
    const me = new Set(["me@x.com"]);
    expect(addressedTo({ from: "Me <me@x.com>", to: ["a@y.com"] }, me)).toBe("self");
    expect(addressedTo({ from: "a@y.com", to: ["Me <ME@x.com>"] }, me)).toBe("to");
    expect(addressedTo({ from: "a@y.com", to: ["b@y.com"], cc: ["me@x.com"] }, me)).toBe("cc");
    expect(addressedTo({ from: "list@y.com", to: ["list@y.com"] }, me)).toBe("other");
  });

  it("compares a period with the one before it, counting days at local midnight", () => {
    const mail = [fact("a@x.com", 1), fact("a@x.com", 26), fact("b@x.com", 24 * 8)];
    const t = computeTrends(mail, 7, "period", { "a@x.com": NOW - 30 * DAY, "b@x.com": NOW - 30 * DAY }, NOW);
    expect(t.current.total).toBe(2);
    expect(t.previous.total).toBe(1);
    expect(t.currentPerDay.reduce((a, b) => a + b, 0)).toBe(2);
    expect(t.days[0]).toBe(dayStart(NOW, 6));
    expect(t.topSenders[0]).toEqual({ email: "a@x.com", current: 2, previous: 0 });
  });
});

describe("recurring senders and cleanup insights", () => {
  const weekly = Array.from({ length: 6 }, (_, i) => fact("news@site.com", i * 24 * 7, { listMail: true, read: i === 0 }));
  const never = Array.from({ length: 5 }, (_, i) => fact("promo@spam.com", i * 24 * 40 + 1));
  const mail = [...weekly, ...never, fact("friend@x.com", 2, { read: true })];

  it("finds recurring senders with their cadence and how much of their mail was read", () => {
    const r = computeRecurring(mail);
    const news = r.find((x) => x.sender === "news@site.com")!;
    expect(news).toMatchObject({ frequency: "Weekly", count: 6, unread: 5, readPct: 17, isNewsletter: true });
    expect(news.ids).toHaveLength(6);
  });

  it("names never-opened senders, unread by age and unread list mail — each with its mail ids", () => {
    const i = computeInsights(mail, NOW);
    expect(i.totals).toMatchObject({ emails: 12, unread: 10 });
    expect(i.neverOpened.map((g) => [g.key, g.count])).toEqual([["promo@spam.com", 5]]);
    expect(i.unreadListMail.map((g) => g.key)).toEqual(["news@site.com"]);
    expect(i.unreadByAge.reduce((s, b) => s + b.count, 0)).toBe(10);
    expect(i.unreadByAge.every((b) => b.ids.length === b.count)).toBe(true);
  });
});

describe("selecting mail for review", () => {
  let db: import("../db/inboxpie-db").InboxPieDB;
  let A: typeof import("./index");
  beforeAll(async () => {
    db = (await import("../db/inboxpie-db")).inboxPieDb;
    A = await import("./index");
    for (const mb of ["im_a", "im_b"]) {
      db.upsertMailbox(mb, `${mb}@x.com`, undefined, "imap");
      const f = db.upsertFolder(mb, "INBOX");
      const t = db.upsertFolder(mb, "Trash");
      db.insertMails([
        { id: `${mb}-1`, mailboxId: mb, folderId: f, sender: "promo@spam.com", domain: "spam.com", size: 1, subject: "s", date: "2025-01-01T00:00:00Z", read: false, folderType: "inbox" },
        { id: `${mb}-2`, mailboxId: mb, folderId: f, sender: "promo@spam.com", domain: "spam.com", size: 1, subject: "s", date: "2026-12-01T00:00:00Z", read: true, folderType: "inbox" },
        { id: `${mb}-3`, mailboxId: mb, folderId: t, sender: "promo@spam.com", domain: "spam.com", size: 1, subject: "s", date: "2025-01-01T00:00:00Z", read: false, folderType: "trash" },
      ] as any);
    }
  });

  it("resolves criteria in code, within one account, never touching Trash — and selects nothing for no criteria", () => {
    expect(A.selectMail("im_a", { senders: ["PROMO@spam.com"], unread: true }).ids).toEqual(["im_a-1"]);
    expect(A.selectMail("im_a", { domains: ["spam.com"] }).ids.sort()).toEqual(["im_a-1", "im_a-2"]);
    expect(A.selectMail("im_a", { domains: ["spam.com"], olderThanDays: 365 }, NOW).ids).toEqual(["im_a-1"]);
    expect(A.selectMail("im_a", {}).ids).toEqual([]);
  });

  it("selects exactly what the insights count as older than a year — the report and Review agree", async () => {
    const { computeInsights } = await import("./insights");
    const day = 86_400_000;
    // 365.5 days old: not "1 year+" in the insight, so not "older than 365 days" in the selection either
    db.insertMails([
      { id: "im_a-edge", mailboxId: "im_a", folderId: db.upsertFolder("im_a", "INBOX"), sender: "x@y.com", domain: "y.com", size: 1, subject: "s", date: new Date(NOW - 365.5 * day).toISOString(), read: false, folderType: "inbox" },
    ] as any);
    const facts = db.getMailFacts("im_a");
    const bucket = computeInsights(facts, NOW).unreadByAge.find((b) => b.key === "1y-plus")!;
    const picked = A.selectMail("im_a", { unread: true, olderThanDays: 365 }, NOW);
    expect(picked.ids.sort()).toEqual([...bucket.ids].sort());
    expect(picked.ids).not.toContain("im_a-edge");
    expect(picked.stats).toMatchObject({ emails: picked.ids.length, unread: picked.ids.length });
  });

  it("whole-group criteria pick exactly the never-opened insight — one opened email in 201 is not \"never opened\"", async () => {
    const { computeInsights } = await import("./insights");
    const f = db.upsertFolder("im_b", "INBOX");
    db.insertMails(Array.from({ length: 201 }, (_, i) => ({ id: `im_b-r${i}`, mailboxId: "im_b", folderId: f, sender: "rare@x.com", domain: "x.com", size: 1, subject: "s",
      date: new Date(NOW - i * DAY).toISOString(), read: i === 0, folderType: "inbox" })) as any);
    const insight = computeInsights(db.getMailFacts("im_b"), NOW).neverOpenedTotal;
    const picked = A.selectMail("im_b", { senderMaxReadPct: 0, senderMinEmails: 5 }, NOW);
    expect(picked.stats.emails).toBe(insight.emails);
    expect(picked.ids).not.toContain("im_b-r1");
  });

  it("keeps priority senders and the DailyPie list per account", () => {
    A.savePrioritySenders("im_a", ["Boss@Work.com", "@work.com", "not an address"]);
    expect(A.getPrioritySenders("im_a")).toEqual(["boss@work.com", "@work.com"]);
    expect(A.getPrioritySenders("im_b")).toEqual([]);
  });
});

describe("timeline and size for the agents", () => {
  it("counts per year/month and per size bucket from the same received mail", async () => {
    const A = await import("./index");
    const years = A.timeline("im_a", "year");
    const total = A.sizeBreakdown("im_a").buckets.reduce((n, b) => n + b.emails, 0);
    expect(years.reduce((n, r) => n + r.emails, 0)).toBe(total);
    expect(A.timeline("im_a", "month", 2026, 2026).every((r) => r.period.startsWith("2026-"))).toBe(true);
  });
});
