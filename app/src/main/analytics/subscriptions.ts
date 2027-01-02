/**
 * Recurring senders — the Subscriptions view's detection (renderer `anComputeSubStats`), plus how much of each
 * sender's mail was read. A sender with at least 3 emails whose median gap fits a cadence is recurring; one long gap
 * doesn't change its rhythm. Everything is counted in code.
 */

import type { MailFact } from "../db/inboxpie-db";

const DAY_MS = 86_400_000;

export interface RecurringSender {
  sender: string; name: string; domain: string; count: number; unread: number;
  /** Share of this sender's mail that was opened, 0–100. */
  readPct: number;
  intervalDays: number; frequency: string; isNewsletter: boolean; lastTime: number; size: number; ids: string[];
}

export function cadenceFor(medianDays: number): string | null {
  return medianDays <= 1.5 ? "Daily" : medianDays <= 4 ? "Every few days" : medianDays <= 10 ? "Weekly"
    : medianDays <= 25 ? "Bi-weekly" : medianDays <= 55 ? "Monthly" : medianDays <= 100 ? "Quarterly" : null;
}

export function computeRecurring(mail: MailFact[]): RecurringSender[] {
  const by = new Map<string, MailFact[]>();
  for (const m of mail) if (m.senderEmail && m.time) (by.get(m.senderEmail) ?? by.set(m.senderEmail, []).get(m.senderEmail)!).push(m);
  const out: RecurringSender[] = [];
  for (const [sender, list] of by) {
    if (list.length < 3) continue;
    const times = list.map((m) => m.time).sort((a, b) => a - b);
    const gaps = times.slice(1).map((t, i) => (t - times[i]!) / DAY_MS).sort((a, b) => a - b);
    const mid = gaps.length >> 1;
    const median = gaps.length % 2 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;
    const frequency = cadenceFor(median);
    if (!frequency) continue;
    const known = list.filter((m) => m.listMail != null);
    const unread = list.filter((m) => !m.read).length;
    out.push({
      sender, name: list.find((m) => m.senderName && m.senderName.toLowerCase() !== sender)?.senderName ?? "", domain: list[0]!.domain,
      count: list.length, unread, readPct: Math.round(((list.length - unread) / list.length) * 100),
      intervalDays: Math.round(median * 10) / 10, frequency,
      isNewsletter: known.length > 0 && known.filter((m) => m.listMail).length * 2 > known.length,
      lastTime: times[times.length - 1]!, size: list.reduce((n, m) => n + m.size, 0), ids: list.map((m) => m.id),
    });
  }
  return out.sort((a, b) => b.count - a.count);
}
