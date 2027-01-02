/**
 * DailyPie and Trends — ported from the Thunderbird add-on (THUNDERBIRD/dashboard/dailypie-core.js), as pure
 * functions over MailFact rows. A day's mail splits three ways, with no guessing: priority senders, first-time
 * senders and everything else. Every number here is counted in code; the DailyPie page and the agents' `daily_digest`
 * tool both read it.
 *
 * Differences from the add-on: "first seen" comes from the account's whole stored history (getFirstSeen) instead of
 * a store the add-on keeps, and messages carry `time` in ms instead of a date string.
 */

import type { MailFact } from "../db/inboxpie-db";

/** Local midnight `daysAgo` days before `now` (negative = future). DST-safe. */
export function dayStart(now: number, daysAgo: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime();
}

function shiftMonth(ms: number, months: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth() + months, d.getDate()).getTime();
}

/** Entries are "name@x.com" (exact) or "@x.com" (a whole domain). */
export function matchesPriority(email: string, prioritySenders: string[]): boolean {
  const e = email.toLowerCase();
  return prioritySenders.some((p) => { const q = p.trim().toLowerCase(); return q.startsWith("@") ? e.endsWith(q) : e === q; });
}

/** "Name <a@b.com>" or "a@b.com" → "a@b.com" (lower-cased). */
export function addressOf(s: unknown): string {
  const str = String(s ?? "");
  const m = str.match(/<([^>]+)>/);
  return (m ? m[1]! : str).trim().toLowerCase();
}

/**
 * How a message reached the user, read straight from its headers: "self" (they sent it), "to" (they are in To),
 * "cc" (only in Cc) or "other" (a list, Bcc, or an alias that isn't known).
 */
export function addressedTo(
  header: { from?: unknown; to?: unknown[]; cc?: unknown[] }, myAddresses: ReadonlySet<string>,
): "self" | "to" | "cc" | "other" {
  const mine = (list?: unknown[]) => (list ?? []).some((a) => myAddresses.has(addressOf(a)));
  if (myAddresses.has(addressOf(header.from))) return "self";
  if (mine(header.to)) return "to";
  if (mine(header.cc)) return "cc";
  return "other";
}

export interface DailyPie {
  day: { from: number; to: number };
  stats: { total: number; unread: number; newSenders: number; priority: number; others: number };
  /** All of the day's mail, newest first. */
  today: MailFact[];
  /** Priority senders' mail: this day's, plus anything of theirs still unread from before. */
  priority: MailFact[];
  newSenders: MailFact[];
  /** Everything else of the day, one row per sender. */
  otherGroups: Array<{ senderEmail: string; senderName: string; count: number; unread: number; ids: string[] }>;
  /** Day mail by domain → sender, for the pie of the day. */
  byDomain: Array<{ domain: string; count: number; senders: Array<{ senderEmail: string; count: number }> }>;
}

/**
 * One day (0 = today, 1 = yesterday). `dayMail` is that day's received mail, `priorityUnread` the priority senders'
 * mail from before it that is still unread, `firstSeen` when each sender first mailed.
 */
export function computeDailyPie(
  dayMail: MailFact[], priorityUnread: MailFact[], firstSeen: Record<string, number>,
  prefs: { prioritySenders?: string[] } = {}, now = Date.now(), daysAgo = 0,
): DailyPie {
  const prioritySenders = prefs.prioritySenders ?? [];
  const from = dayStart(now, daysAgo), to = dayStart(now, daysAgo - 1);
  const today = dayMail.filter((m) => m.time >= from && m.time < to).sort((a, b) => b.time - a.time);
  const isPriority = (m: MailFact) => matchesPriority(m.senderEmail, prioritySenders);
  const isNew = (m: MailFact) => { const t = firstSeen[m.senderEmail] ?? m.time; return t >= from && t < to; };

  const priority = [...today.filter(isPriority), ...priorityUnread.filter((m) => isPriority(m) && !m.read && m.time < from)];
  const newSenders = today.filter((m) => isNew(m) && !isPriority(m));
  const others = today.filter((m) => !isNew(m) && !isPriority(m));

  const groups = new Map<string, DailyPie["otherGroups"][number]>();
  for (const m of others) {
    const g = groups.get(m.senderEmail) ?? { senderEmail: m.senderEmail, senderName: m.senderName, count: 0, unread: 0, ids: [] };
    g.count++; if (!m.read) g.unread++; g.ids.push(m.id);
    groups.set(m.senderEmail, g);
  }
  const domains = new Map<string, Map<string, number>>();
  for (const m of today) {
    const d = domains.get(m.domain) ?? new Map<string, number>();
    d.set(m.senderEmail, (d.get(m.senderEmail) ?? 0) + 1);
    domains.set(m.domain, d);
  }

  return {
    day: { from, to },
    stats: {
      total: today.length,
      unread: today.filter((m) => !m.read).length,
      newSenders: new Set(newSenders.map((m) => m.senderEmail)).size,
      priority: priority.length,
      others: others.length,
    },
    today,
    priority: priority.sort((a, b) => b.time - a.time),
    newSenders,
    otherGroups: [...groups.values()].sort((a, b) => b.count - a.count),
    byDomain: [...domains].map(([domain, senders]) => ({
      domain,
      count: [...senders.values()].reduce((n, c) => n + c, 0),
      senders: [...senders].map(([senderEmail, count]) => ({ senderEmail, count })).sort((a, b) => b.count - a.count),
    })).sort((a, b) => b.count - a.count),
  };
}

/**
 * Trends: the last `days` days (including today) against the period right before them ("period") or the same dates
 * a month earlier ("month"). `fetchFrom` is where to load mail from so both ranges are covered.
 */
export function trendRanges(days: number, compare: "period" | "month", now = Date.now()) {
  const curFrom = dayStart(now, days - 1), curTo = dayStart(now, -1);
  const prev: [number, number] = compare === "month"
    ? [shiftMonth(curFrom, -1), shiftMonth(curTo, -1)]
    : [dayStart(now, 2 * days - 1), curFrom];
  return { cur: [curFrom, curTo] as [number, number], prev, fetchFrom: Math.min(curFrom, prev[0]) };
}

export function computeTrends(
  mail: MailFact[], days: number, compare: "period" | "month", firstSeen: Record<string, number>, now = Date.now(),
) {
  const { cur, prev } = trendRanges(days, compare, now);
  const inRange = ([from, to]: [number, number]) => mail.filter((m) => m.time >= from && m.time < to);
  const summarize = (list: MailFact[], [from]: [number, number]) => ({
    total: list.length,
    unread: list.filter((m) => !m.read).length,
    senders: new Set(list.map((m) => m.senderEmail)).size,
    newSenders: new Set(list.filter((m) => (firstSeen[m.senderEmail] ?? m.time) >= from).map((m) => m.senderEmail)).size,
  });
  const perDay = (list: MailFact[], from: number) => Array.from({ length: days }, (_, i) => {
    const a = dayStart(from, -i), b = dayStart(from, -i - 1);
    return list.filter((m) => m.time >= a && m.time < b).length;
  });
  const curList = inRange(cur), prevList = inRange(prev);
  const countBy = (list: MailFact[]) => list.reduce<Record<string, number>>((o, m) => ((o[m.senderEmail] = (o[m.senderEmail] ?? 0) + 1), o), {});
  const curBy = countBy(curList), prevBy = countBy(prevList);
  return {
    /** [from, to) of each period, for "20 Dec – 26 Dec vs 13 Dec – 19 Dec" under the chart. */
    ranges: { current: cur, previous: prev },
    current: summarize(curList, cur),
    previous: summarize(prevList, prev),
    days: Array.from({ length: days }, (_, i) => dayStart(cur[0], -i)),
    currentPerDay: perDay(curList, cur[0]),
    previousPerDay: perDay(prevList, prev[0]),
    topSenders: Object.entries(curBy).sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([email, n]) => ({ email, current: n, previous: prevBy[email] ?? 0 })),
  };
}
