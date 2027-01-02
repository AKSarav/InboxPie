/**
 * Analytics as agent tools — what the slash-command agents (/cleanup, /today, /unsubscribe) work with. Each tool
 * returns compact JSON counted in code (src/main/analytics), for the active account only; the model picks tools and
 * writes the words, and every number it states is checked against these outputs (number-check.ts).
 *
 * `select_for_review` never acts on mail: it resolves criteria to emails in code and hands them to the answer, which
 * shows "Review N emails" — the user moves or deletes from the Review dialog.
 */

import { tool } from "@langchain/core/tools";
import { z } from "zod";
import * as analytics from "../analytics";
import { conversationStatus, replyText } from "../analytics/replies";
import { inboxPieDb } from "../db/inboxpie-db";
import { fetchContentForEmails } from "./content-fetcher";
import { searchTermsOf } from "./all-mail-tools";
import type { AgentScope } from "./scope";

const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : 0);
const mb = (bytes: number) => Math.round(bytes / 1048576);
const day = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : "");
const json = (v: unknown) => JSON.stringify(v);
/** Exact share read (not the rounded readPct), so the totals here match what select_for_review's sender_max_read_pct picks. */
const readShare = (x: { count: number; unread: number }) => ((x.count - x.unread) / x.count) * 100;

/** One group an agent put up for review, with its numbers counted in code. `needsCare` = the user should check it themselves. */
export interface ReviewSelection { ids: string[]; label: string; needsCare: boolean; stats: analytics.GroupStats }

/** `lastFound`: the emails the agent's searches found so far (reply_status works on them when given no query). */
export function makeAnalyticsTools(scope: AgentScope, onSelect: (s: ReviewSelection) => void,
  opts: { lastFound?: () => string[]; onFound?: (hits: Array<{ id: string; relevance: string }>) => void } = {}) {
  const mailbox = scope.mailboxId;

  const cleanupCandidates = tool(async () => {
    const i = analytics.insights(mailbox);
    const rows = (gs: Array<{ key: string; label: string; count: number; unread: number; size: number }>) =>
      gs.map((g) => ({ sender: g.key, label: g.label, emails: g.count, unread: g.unread, size_mb: mb(g.size) }));
    const whole = (t: { senders: number; emails: number; size: number }) => ({ senders: t.senders, emails: t.emails, size_mb: mb(t.size) });
    return json({
      totals: { emails: i.totals.emails, unread: i.totals.unread, unread_pct: pct(i.totals.unread, i.totals.emails), size_mb: mb(i.totals.size), senders: i.totals.senders },
      // the lists below are the top 10; these are the whole groups, selectable in one select_for_review call
      never_opened_all: { ...whole(i.neverOpenedTotal), select_with: { sender_max_read_pct: 0, sender_min_emails: 5 } },
      unread_list_mail_all: { ...whole(i.unreadListMailTotal), select_with: { list_mail: true, sender_max_read_pct: 20, sender_min_emails: 3 } },
      never_opened_senders: rows(i.neverOpened),
      top_unread_senders: rows(i.topUnreadSenders),
      unread_by_age: i.unreadByAge.map((b) => ({ age: b.label, emails: b.count, size_mb: mb(b.size) })),
      unread_list_mail: rows(i.unreadListMail),
      largest_senders: rows(i.largestSenders),
      noisy_domains: i.noisyDomains.map((g) => ({ domain: g.key, emails: g.count, unread: g.unread, size_mb: mb(g.size) })),
    });
  }, {
    name: "cleanup_candidates",
    description: "Where the clutter is in this account: senders whose mail is never opened, senders with the most unread, unread mail by age, mailing lists that go unread, the largest senders and noisy domains. Counted in code.",
    schema: z.object({}),
  });

  const recurringSenders = tool(async ({ limit, max_read_pct }) => {
    const all = analytics.recurringSenders(mailbox);
    const band = (xs: typeof all) => ({ senders: xs.length, emails: xs.reduce((n, x) => n + x.count, 0), size_mb: mb(xs.reduce((n, x) => n + x.size, 0)) });
    const byFreq = new Map<string, typeof all>();
    for (const x of all) (byFreq.get(x.frequency) ?? byFreq.set(x.frequency, []).get(x.frequency)!).push(x);
    const r = all.filter((x) => max_read_pct == null || readShare(x) <= max_read_pct).slice(0, Math.max(1, Math.min(limit ?? 25, 60)));
    return json({
      // whole-account totals (the Subscriptions page's numbers); the list below is only the top senders
      summary: {
        ...band(all), newsletters: all.filter((x) => x.isNewsletter).length,
        by_frequency: [...byFreq].map(([frequency, xs]) => ({ frequency, ...band(xs), read_pct: pct(xs.reduce((n, x) => n + x.count - x.unread, 0), xs.reduce((n, x) => n + x.count, 0)) })),
        read_under_10pct: band(all.filter((x) => readShare(x) <= 10)),
        newsletters_read_under_10pct: band(all.filter((x) => x.isNewsletter && readShare(x) <= 10)),
      },
      recurring_senders: r.map((x) => ({
      sender: x.sender, name: x.name, frequency: x.frequency, every_days: x.intervalDays, emails: x.count, unread: x.unread,
      read_pct: x.readPct, newsletter: x.isNewsletter, last: day(x.lastTime), size_mb: mb(x.size),
    })) });
  }, {
    name: "recurring_senders",
    description: "Senders that email on a regular rhythm (daily, weekly, monthly…): whole-account totals by frequency and read rate, plus the top senders with how many emails, how much was read (read_pct) and whether it is mailing-list mail. Best first by volume.",
    schema: z.object({
      limit: z.number().optional().describe("How many senders to list, default 25"),
      max_read_pct: z.number().optional().describe("List only senders whose mail is read at most this %"),
    }),
  });

  const dailyDigest = tool(async ({ day: which, trend_days }) => {
    const p = analytics.dailyPie(mailbox, which === "yesterday" ? 1 : 0);
    const brief = (m: { senderEmail: string; senderName: string; subject: string; time: number; read: boolean }) =>
      ({ sender: m.senderEmail, name: m.senderName, subject: m.subject.slice(0, 120), time: new Date(m.time).toISOString().slice(0, 16), unread: !m.read });
    const t = trend_days ? analytics.trends(mailbox, trend_days) : null;
    return json({
      day: which === "yesterday" ? "yesterday" : "today",
      stats: p.stats,
      priority_senders_configured: p.prioritySenders.length,
      priority: p.priority.slice(0, 15).map(brief),
      new_senders: p.newSenders.slice(0, 15).map(brief),
      others_by_sender: p.otherGroups.slice(0, 15).map((g) => ({ sender: g.senderEmail, name: g.senderName, emails: g.count, unread: g.unread })),
      ...(t ? { trend: { days: trend_days, current: t.current, previous: t.previous, top_senders: t.topSenders } } : {}),
    });
  }, {
    name: "daily_digest",
    description: "Today's (or yesterday's) mail, split into priority senders, first-time senders and everyone else (grouped by sender), with counts; optionally a trend against the period before.",
    schema: z.object({
      day: z.enum(["today", "yesterday"]).optional(),
      trend_days: z.number().optional().describe("Also compare the last N days (7, 14, 30) with the N days before"),
    }),
  });

  const taken = new Set<string>();   // mail already in an earlier group of this answer — groups never overlap
  const selectForReview = tool(async (c) => {
    // A "Check yourself" group is a short list of named senders — a broad rule there (e.g. "rarely read") swallows
    // newsletters, and since earlier groups take their mail first, it leaves the clean-up groups nearly empty.
    if (c.needs_care && !c.senders?.length && !c.domains?.length) {
      return json({ selected: 0, error: "needs_care_needs_names",
        message: "A needs_care group must name its senders or domains (the banks, tax, bills and personal senders you saw in the tool results). Nothing was selected — call again with senders or domains, and keep broad rules for the clean-up groups." });
    }
    const priority = analytics.getPrioritySenders(mailbox);
    const named = new Set((c.senders ?? []).map((x) => x.trim().toLowerCase()));
    const { ids, bySender, stats } = analytics.selectMail(mailbox, {
      senders: c.senders, domains: c.domains, unread: c.unread, listMail: c.list_mail, olderThanDays: c.older_than_days,
      yearFrom: c.year_from, yearTo: c.year_to,
      senderMaxReadPct: c.sender_max_read_pct, senderMinEmails: c.sender_min_emails, frequency: c.frequency, newsletter: c.newsletter,
      recurringOnly: c.recurring_only, addressed: c.addressed, minSize: c.min_size_mb ? c.min_size_mb * 1048576 : undefined,
      // DailyPie priority senders are the user's "important" list: never swept into a clean-up group unless named
      excludeSenders: [...(c.exclude_senders ?? []), ...(c.needs_care ? [] : priority.filter((p) => !p.startsWith("@") && !named.has(p)))],
      excludeDomains: [...(c.exclude_domains ?? []), ...(c.needs_care ? [] : priority.filter((p) => p.startsWith("@")).map((p) => p.slice(1)))],
      excludeIds: taken,
    });
    if (!ids.length) return json({ selected: 0, message: "No emails match these criteria (or they are all in an earlier group) — nothing was selected." });
    for (const id of ids) taken.add(id);
    onSelect({ ids, label: String(c.label ?? "").slice(0, 80) || "Selected by the agent", needsCare: !!c.needs_care, stats });
    return json({ selected: ids.length, unread: stats.unread, size_mb: mb(stats.size), senders: stats.senders, by_sender: bySender,
      note: "Selected for review only. The user reviews and confirms any move or delete. The answer shows these groups as a report with their numbers — don't repeat every number in prose." });
  }, {
    name: "select_for_review",
    description: "Put the emails matching these criteria up for the user's review as one named group (nothing is moved or deleted). Call it once per group you recommend; the answer shows each group as a card with its numbers and a Review button. " +
      "Prefer whole groups over listing senders: the sender_* / frequency / newsletter criteria pick every matching sender in the account in one call (e.g. all newsletters read under 10%). " +
      "The user's priority senders (DailyPie) are always left out unless named in senders. A group leaves out mail already in an earlier group, so make the needs_care groups first (bank, tax, bills, receipts, personal) — they are shown apart and left out of \"Review all\" — then the broad groups. Combine criteria to narrow.",
    schema: z.object({
      label: z.string().describe("Short name for the group, e.g. 'Never-opened promotions'"),
      needs_care: z.boolean().optional().describe("true for groups that may hold financial, legal, medical or personal mail — such a group must list its senders or domains by name"),
      senders: z.array(z.string()).optional().describe("Exact sender addresses"),
      domains: z.array(z.string()).optional().describe("Sender domains, e.g. 'livemint.com'"),
      unread: z.boolean().optional(),
      list_mail: z.boolean().optional().describe("Only mailing-list mail (true) or only non-list mail (false)"),
      older_than_days: z.number().optional(),
      year_from: z.number().optional(),
      year_to: z.number().optional(),
      sender_max_read_pct: z.number().optional().describe("Only senders whose mail you've read at most this % of (0 = never opened), over their whole history"),
      sender_min_emails: z.number().optional().describe("Only senders with at least this many emails"),
      recurring_only: z.boolean().optional().describe("Only senders on a regular rhythm (as in recurring_senders)"),
      frequency: z.array(z.enum(["Daily", "Every few days", "Weekly", "Bi-weekly", "Monthly", "Quarterly"])).optional().describe("Only recurring senders with these cadences"),
      newsletter: z.boolean().optional().describe("Only recurring senders that are (true) or aren't (false) newsletters"),
      addressed: z.array(z.enum(["self", "to", "cc", "other"])).optional().describe("How the mail reached the user: 'to' = addressed to them, 'cc', 'other' = lists/BCC. Not known yet for some older mail, which this filter leaves out. Newsletters are usually 'to', so it does not separate personal from bulk mail"),
      min_size_mb: z.number().optional().describe("Only emails at least this big (MB) — the Size view's buckets"),
      exclude_senders: z.array(z.string()).optional().describe("Leave out these sender addresses"),
      exclude_domains: z.array(z.string()).optional().describe("Leave out these sender domains"),
    }),
  });

  const STATUS_TEXT: Record<string, string> = {
    not_replied: "You haven't replied",
    they_wrote_again: "They wrote again after your reply — your move",
    you_replied_last: "You replied last",
  };
  const replyStatus = tool(async ({ query, keyword, year_from, year_to }) => {
    const dates = { yearFrom: year_from, yearTo: year_to };
    const terms = query || keyword ? searchTermsOf(query ?? "", keyword) : [];
    const ids = terms.length
      ? [...new Set([...inboxPieDb.searchMailsMeta(mailbox, terms, { ...dates, limit: 400 }), ...inboxPieDb.searchStoredBodies(mailbox, terms, dates)])]
      : (opts.lastFound?.() ?? []);
    if (!ids.length) return json({ conversations: [], message: terms.length ? "No emails match those words." : "Search for the emails first (semantic_search), or give a query." });
    const conv = conversationStatus(mailbox, ids).slice(0, 30);
    // Only the user's LAST reply is read, and only what they wrote above the quote — ≤300 characters each.
    const mine = conv.filter((c) => c.status === "you_replied_last" && c.myLast).map((c) => c.myLast!.id);
    const have = inboxPieDb.getStoredBodyPreviews(mine, 1);
    const missing = mine.filter((id) => !have.has(id));
    if (missing.length) await fetchContentForEmails(missing);
    const bodies = inboxPieDb.getStoredBodyPreviews(mine, 4000);
    opts.onFound?.(conv.map((c) => ({ id: c.id, relevance: STATUS_TEXT[c.status]! })));
    return json({
      conversations: conv.map((c) => ({
        from: c.senderName || c.sender, email: c.sender, subject: c.subject.slice(0, 120), received: day(c.time),
        status: STATUS_TEXT[c.status],
        ...(c.status === "you_replied_last" && c.myLast ? { my_last_reply: replyText(bodies.get(c.myLast.id) ?? ""), my_reply_date: day(c.myLast.time) } : {}),
      })),
      note: "One row per conversation, newest activity first. For 'You replied last', read my_last_reply and say which it is: " +
        "DONE (it confirms, declines or answers), HOLDING REPLY — STILL OPEN (it promises a follow-up — 'let me confirm', 'I'll get back to you' — " +
        "and nothing followed), or WAITING ON THEM (it asks them something). An empty my_last_reply means the text couldn't be read — say so.",
    });
  }, {
    name: "reply_status",
    description: "Who owes the next move in each conversation: for the emails matching `query` (or, with no query, the ones your searches found), " +
      "whether the user hasn't replied, replied last (with a ≤300-character snippet of that reply), or they wrote again after the user's reply. " +
      "Use it for questions about replying, following up, pending responses or who is waiting on the user.",
    schema: z.object({
      query: z.string().optional().describe("Words the emails would carry, e.g. 'interview invitation schedule'"),
      keyword: z.string().optional().describe("One exact name or phrase, e.g. a company"),
      year_from: z.number().optional(),
      year_to: z.number().optional(),
    }),
  });

  return [cleanupCandidates, recurringSenders, dailyDigest, selectForReview, replyStatus];
}
