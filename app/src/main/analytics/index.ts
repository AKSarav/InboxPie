/**
 * Analytics for one account, from SQLite: what the DailyPie and Contacts pages show and what the agents' analytics
 * tools return. Always scoped to one mailbox; every number is counted here, never by a model.
 */

import { inboxPieDb, type MailFact } from "../db/inboxpie-db";
import { computeDailyPie, computeTrends, dayStart, matchesPriority, trendRanges } from "./dailypie";
import { computeRecurring } from "./subscriptions";
import { computeInsights, ageInDays } from "./insights";

export interface DailyListItem { id: string; text: string; mailId?: string; sender?: string; done: boolean; addedAt: number; doneAt?: number }

const PRIORITY_KEY = "dailypie_priority";
const LIST_KEY = "dailypie_list";

export const getPrioritySenders = (mailboxId: string): string[] => inboxPieDb.getAccountJson<string[]>(mailboxId, PRIORITY_KEY, []);
export const savePrioritySenders = (mailboxId: string, list: string[]): void =>
  inboxPieDb.setAccountJson(mailboxId, PRIORITY_KEY, [...new Set(list.map((s) => String(s).trim().toLowerCase()).filter((s) => /^[^\s@]*@[^\s@]+\.[^\s@]+$/.test(s)))].slice(0, 200));
export const getDailyList = (mailboxId: string): DailyListItem[] => inboxPieDb.getAccountJson<DailyListItem[]>(mailboxId, LIST_KEY, []);
export const saveDailyList = (mailboxId: string, items: DailyListItem[]): void =>
  inboxPieDb.setAccountJson(mailboxId, LIST_KEY, items.slice(0, 500).map((i) => ({
    id: String(i.id), text: String(i.text ?? "").slice(0, 300), mailId: i.mailId ? String(i.mailId) : undefined,
    sender: i.sender ? String(i.sender).slice(0, 200) : undefined, done: !!i.done, addedAt: Number(i.addedAt) || Date.now(),
    doneAt: i.done ? Number(i.doneAt) || Date.now() : undefined,
  })));

export function dailyPie(mailboxId: string, daysAgo = 0, now = Date.now()) {
  const prioritySenders = getPrioritySenders(mailboxId);
  const from = dayStart(now, daysAgo), to = dayStart(now, daysAgo - 1);
  const dayMail = inboxPieDb.getMailFacts(mailboxId, { fromMs: from, toMs: to });
  // Priority senders' older mail that is still unread — exact addresses only in SQL; "@domain" entries are matched below.
  const exact = prioritySenders.filter((p) => !p.startsWith("@"));
  const domains = prioritySenders.filter((p) => p.startsWith("@"));
  const older = [
    ...inboxPieDb.getMailFacts(mailboxId, { toMs: from, senders: exact }),
    ...(domains.length ? inboxPieDb.getMailFacts(mailboxId, { toMs: from }).filter((m) => matchesPriority(m.senderEmail, domains)) : []),
  ].filter((m) => !m.read);
  return { ...computeDailyPie(dayMail, older, inboxPieDb.getFirstSeen(mailboxId), { prioritySenders }, now, daysAgo), prioritySenders };
}

export function trends(mailboxId: string, days: number, compare: "period" | "month" = "period", now = Date.now()) {
  const d = Math.max(1, Math.min(Math.round(days) || 7, 90));
  const { fetchFrom } = trendRanges(d, compare, now);
  return computeTrends(inboxPieDb.getMailFacts(mailboxId, { fromMs: fetchFrom }), d, compare, inboxPieDb.getFirstSeen(mailboxId), now);
}

export const recurringSenders = (mailboxId: string) => computeRecurring(inboxPieDb.getMailFacts(mailboxId));
export const insights = (mailboxId: string, now = Date.now()) => computeInsights(inboxPieDb.getMailFacts(mailboxId), now);

/** What an agent may ask to select for review. Every field narrows; nothing set selects nothing. */
export interface SelectCriteria {
  senders?: string[]; domains?: string[]; unread?: boolean; listMail?: boolean; olderThanDays?: number;
  yearFrom?: number; yearTo?: number; addressed?: Array<"self" | "to" | "cc" | "other">; ids?: string[]; minSize?: number;
  /** Sender-level: judged on each sender's whole history, so one call can pick a whole analytics group (e.g. every newsletter read under 10%). */
  senderMaxReadPct?: number; senderMinEmails?: number; frequency?: string[]; newsletter?: boolean; recurringOnly?: boolean;
  excludeSenders?: string[]; excludeDomains?: string[];
  /** Mail already in another group — left out so groups never overlap. */
  excludeIds?: Set<string>;
}

const domainIn = (domain: string, list: string[]) => { const d = domain.toLowerCase(); return list.some((x) => d === x || d.endsWith(`.${x}`)); };
const normDomains = (xs?: string[]) => xs?.map((s) => s.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);

/** Senders passing the sender-level criteria, or null when none are set. Uses the Subscriptions detection for cadence/newsletter.
 * The read % is exact (not rounded), so 0 means never opened — the same as the never-opened insight. */
function sendersMatching(all: MailFact[], c: SelectCriteria): Set<string> | null {
  const recurringSet = c.recurringOnly || c.frequency?.length || c.newsletter != null;
  if (!recurringSet && !c.minSize && c.senderMaxReadPct == null && !c.senderMinEmails) return null;
  const freq = c.frequency?.map((f) => f.toLowerCase());
  const stats = recurringSet
    ? computeRecurring(all).filter((r) => (!freq?.length || freq.includes(r.frequency.toLowerCase())) && (c.newsletter == null || r.isNewsletter === c.newsletter))
      .map((r) => ({ sender: r.sender, count: r.count, readPct: ((r.count - r.unread) / r.count) * 100 }))
    : [...all.reduce((by, m) => { const g = by.get(m.senderEmail) ?? { sender: m.senderEmail, count: 0, read: 0 }; g.count++; if (m.read) g.read++; return by.set(m.senderEmail, g); },
        new Map<string, { sender: string; count: number; read: number }>()).values()].map((g) => ({ sender: g.sender, count: g.count, readPct: (g.read / g.count) * 100 }));
  return new Set(stats.filter((s) => (c.senderMaxReadPct == null || s.readPct <= c.senderMaxReadPct) && (!c.senderMinEmails || s.count >= c.senderMinEmails)).map((s) => s.sender));
}

/** The account's received mail matching `c`, resolved in code — what "Review N emails" opens. */
export function selectMail(mailboxId: string, c: SelectCriteria, now = Date.now()): { ids: string[]; bySender: Array<{ sender: string; count: number }>; stats: GroupStats } {
  const senders = c.senders?.map((s) => s.trim().toLowerCase()).filter(Boolean);
  const domains = normDomains(c.domains);
  const exSenders = new Set(c.excludeSenders?.map((s) => s.trim().toLowerCase()));
  const exDomains = normDomains(c.excludeDomains) ?? [];
  const idSet = c.ids?.length ? new Set(c.ids.map(String)) : undefined;
  if (!senders?.length && !domains?.length && !idSet && c.unread == null && c.listMail == null && !c.olderThanDays && !c.addressed?.length && !c.yearFrom && !c.yearTo
    && c.senderMaxReadPct == null && !c.senderMinEmails && !c.frequency?.length && c.newsletter == null && !c.recurringOnly) {
    return { ids: [], bySender: [], stats: groupStats([]) };
  }
  const all = inboxPieDb.getMailFacts(mailboxId, senders?.length ? { senders } : {});
  const bySenderRule = sendersMatching(all, c);
  const keep = (m: MailFact) =>
    (!senders?.length || senders.includes(m.senderEmail)) &&
    (!domains?.length || domainIn(m.domain, domains)) &&
    (!bySenderRule || bySenderRule.has(m.senderEmail)) &&
    !exSenders.has(m.senderEmail) && !(exDomains.length && domainIn(m.domain, exDomains)) &&
    !c.excludeIds?.has(m.id) &&
    (!idSet || idSet.has(m.id)) &&
    (c.unread == null || m.read === !c.unread) &&
    (!c.minSize || m.size >= c.minSize) &&
    (c.listMail == null || m.listMail === c.listMail) &&
    (!c.olderThanDays || ageInDays(m.time, now) > c.olderThanDays) &&
    (!c.addressed?.length || (m.addressed != null && (c.addressed as string[]).includes(m.addressed))) &&
    (!c.yearFrom || new Date(m.time).getFullYear() >= c.yearFrom) &&
    (!c.yearTo || new Date(m.time).getFullYear() <= c.yearTo);
  const hits = all.filter(keep);
  const count = new Map<string, number>();
  for (const m of hits) count.set(m.senderEmail, (count.get(m.senderEmail) ?? 0) + 1);
  return { ids: hits.map((m) => m.id), bySender: [...count].map(([sender, n]) => ({ sender, count: n })).sort((a, b) => b.count - a.count).slice(0, 10), stats: groupStats(hits) };
}

/** What a report shows for a set of mail — counted here, never by the model. */
export interface GroupStats {
  emails: number; senders: number; unread: number; size: number; oldest: number; newest: number;
  topSenders: Array<{ sender: string; name: string; count: number }>;
}

export function groupStats(mail: MailFact[]): GroupStats {
  const by = new Map<string, { sender: string; name: string; count: number }>();
  for (const m of mail) {
    const g = by.get(m.senderEmail) ?? { sender: m.senderEmail, name: m.senderName && m.senderName.toLowerCase() !== m.senderEmail ? m.senderName : "", count: 0 };
    g.count++; by.set(m.senderEmail, g);
  }
  let oldest = 0, newest = 0;
  for (const m of mail) if (m.time) { if (!oldest || m.time < oldest) oldest = m.time; if (m.time > newest) newest = m.time; }
  return {
    emails: mail.length, senders: by.size, unread: mail.filter((m) => !m.read).length, size: mail.reduce((n, m) => n + m.size, 0), oldest, newest,
    topSenders: [...by.values()].sort((a, b) => b.count - a.count).slice(0, 5),
  };
}

const MB = 1048576;
/** The Size view's buckets (dashboard.js buildSizeBuckets), largest first. */
const SIZE_BUCKETS = [{ label: "> 25 MB", min: 25 * MB }, { label: "10–25 MB", min: 10 * MB }, { label: "5–10 MB", min: 5 * MB }, { label: "1–5 MB", min: MB }, { label: "< 1 MB", min: 0 }];

/** The Size view for the agents: mail per size bucket and the largest single emails. */
export function sizeBreakdown(mailboxId: string, limit = 10) {
  const mail = inboxPieDb.getMailFacts(mailboxId);
  const buckets = SIZE_BUCKETS.map((b) => ({ label: b.label, minSize: b.min, emails: 0, size: 0 }));
  for (const m of mail) { const b = buckets.find((x) => m.size >= x.minSize)!; b.emails++; b.size += m.size; }
  return { buckets: buckets.filter((b) => b.emails), largest: [...mail].sort((a, b) => b.size - a.size).slice(0, limit) };
}

/** The Timeline view for the agents: received mail per year, or per month within the years asked (local time). */
export function timeline(mailboxId: string, by: "year" | "month", yearFrom?: number, yearTo?: number) {
  const rows = new Map<string, { period: string; emails: number; unread: number; size: number }>();
  for (const m of inboxPieDb.getMailFacts(mailboxId)) {
    const d = new Date(m.time), y = d.getFullYear();
    if ((yearFrom && y < yearFrom) || (yearTo && y > yearTo)) continue;
    const period = by === "year" ? String(y) : `${y}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const r = rows.get(period) ?? rows.set(period, { period, emails: 0, unread: 0, size: 0 }).get(period)!;
    r.emails++; if (!m.read) r.unread++; r.size += m.size;
  }
  return [...rows.values()].sort((a, b) => a.period.localeCompare(b.period));
}
