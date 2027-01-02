/**
 * Cleanup insights across one account's received mail — the add-on's Timeline / Size insight cards, account-wide, for
 * the `/cleanup` agent. Each group carries its mail ids so it can be selected for review. Counted in code.
 */

import type { MailFact } from "../db/inboxpie-db";

const DAY_MS = 86_400_000;

/** Whole days since `time` — the one definition of "N days old" the insights and the selections share. */
export const ageInDays = (time: number, now = Date.now()) => Math.floor((now - time) / DAY_MS);

export interface InsightGroup { key: string; label: string; count: number; unread: number; size: number; ids: string[] }

const group = (mail: MailFact[], keyOf: (m: MailFact) => string, labelOf: (m: MailFact) => string): InsightGroup[] => {
  const by = new Map<string, InsightGroup>();
  for (const m of mail) {
    const k = keyOf(m);
    const g = by.get(k) ?? { key: k, label: labelOf(m), count: 0, unread: 0, size: 0, ids: [] };
    g.count++; if (!m.read) g.unread++; g.size += m.size; g.ids.push(m.id);
    by.set(k, g);
  }
  return [...by.values()];
};

export const AGE_BUCKETS = [
  { key: "0-30", label: "0–30 days", min: 0, max: 30 },
  { key: "31-90", label: "31–90 days", min: 31, max: 90 },
  { key: "91-365", label: "91–365 days", min: 91, max: 365 },
  { key: "1y-plus", label: "1 year+", min: 366, max: Infinity },
] as const;

export function computeInsights(mail: MailFact[], now = Date.now(), limit = 10) {
  const unread = mail.filter((m) => !m.read);
  const label = (m: MailFact) => m.senderName && m.senderName.toLowerCase() !== m.senderEmail ? `${m.senderName} <${m.senderEmail}>` : m.senderEmail;
  const senders = group(mail, (m) => m.senderEmail, label);
  const neverOpened = senders.filter((g) => g.count >= 5 && g.unread === g.count).sort((a, b) => b.count - a.count);
  const unreadListMail = group(mail.filter((m) => m.listMail), (m) => m.senderEmail, label)
    .filter((g) => g.count >= 3 && g.unread / g.count >= 0.8).sort((a, b) => b.count - a.count);
  const total = (gs: InsightGroup[]) => ({ senders: gs.length, emails: gs.reduce((n, g) => n + g.count, 0), size: gs.reduce((n, g) => n + g.size, 0) });
  return {
    totals: { emails: mail.length, unread: unread.length, size: mail.reduce((n, m) => n + m.size, 0), senders: senders.length },
    /** Senders with the most unread mail. */
    topUnreadSenders: group(unread, (m) => m.senderEmail, label).sort((a, b) => b.count - a.count).slice(0, limit),
    /** Senders with 5+ emails, none of them opened. */
    neverOpened: neverOpened.slice(0, limit),
    /** All of them, not just the top `limit` — the size of the whole group. */
    neverOpenedTotal: total(neverOpened),
    /** Unread mail by how old it is. */
    unreadByAge: AGE_BUCKETS.map((b) => {
      const ids = unread.filter((m) => { const d = ageInDays(m.time, now); return d >= b.min && d <= b.max; });
      return { key: b.key, label: b.label, count: ids.length, unread: ids.length, size: ids.reduce((n, m) => n + m.size, 0), ids: ids.map((m) => m.id) };
    }).filter((b) => b.count > 0),
    /** Mailing-list mail (List-Unsubscribe / List-Id) that mostly goes unread, by sender. */
    unreadListMail: unreadListMail.slice(0, limit),
    unreadListMailTotal: total(unreadListMail),
    /** Senders taking the most space. */
    largestSenders: [...senders].sort((a, b) => b.size - a.size).slice(0, limit),
    /** Domains by volume. */
    noisyDomains: group(mail, (m) => m.domain, (m) => m.domain).sort((a, b) => (b.unread + b.count * 0.2) - (a.unread + a.count * 0.2)).slice(0, limit),
  };
}
