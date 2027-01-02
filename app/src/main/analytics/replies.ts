/**
 * Reply status — who owes the next move in each conversation, from headers alone.
 *
 * A received email and the replies to it form a conversation: a reply carries In-Reply-To = the Message-ID it answers,
 * and mail ids are `account:Message-ID` (imap/identity.ts), so a Sent email answering X points at id `account:X`. Mail
 * without that header (some clients drop it) falls back to a Sent email with the same subject ("Re: …") after it.
 *
 * The LAST message decides: theirs → it is the user's move ("not_replied" if the user never wrote in the conversation,
 * "they_wrote_again" if they did); the user's → "you_replied_last", and only those are worth reading — a reply can
 * settle it ("Thursday 3 pm works") or just hold it ("Let me confirm the timing"), which the agent judges from a short
 * snippet of that last reply (analytics-tools.ts reply_status).
 */

import { inboxPieDb, type ReplyLinkRow } from "../db/inboxpie-db";

export type ReplyStatus = "not_replied" | "they_wrote_again" | "you_replied_last";

export interface ConversationStatus {
  /** The received email the question found. */
  id: string;
  sender: string;
  senderName: string;
  subject: string;
  time: number;
  status: ReplyStatus;
  /** The user's last message in the conversation (when they wrote one). */
  myLast: { id: string; time: number } | null;
  /** The newest message in the conversation, whoever wrote it. */
  lastTime: number;
}

const DAY_MS = 86_400_000;
/** A same-subject Sent email counts as the reply only within this long of the original. */
const SUBJECT_MATCH_DAYS = 60;

/** "Re: Fwd: Interview  availability" → "interview availability" — what a reply's subject is matched on. */
export function baseSubject(subject: string): string {
  let s = String(subject ?? "").toLowerCase().trim();
  for (let prev = ""; prev !== s;) { prev = s; s = s.replace(/^\s*(re|fw|fwd|aw|wg|sv|antw)\s*(\[\d+\])?\s*:\s*/i, ""); }
  return s.replace(/\s+/g, " ").trim();
}

/**
 * What the user actually wrote in a reply — the text above the quoted original ("On … wrote:", "-----Original
 * Message-----", "From: …", "> …"), whitespace collapsed, at most `max` characters. This is all the model reads of it.
 */
export function replyText(body: string, max = 300): string {
  const kept: string[] = [];
  for (const line of String(body ?? "").split(/\r?\n/)) {
    const t = line.trim();
    if (/^on .{3,200}wrote:?$/i.test(t) || /^-{2,}\s*original message/i.test(t) || /^from:\s/i.test(t) || /^_{5,}$/.test(t)) break;
    if (t.startsWith(">")) continue;
    if (t) kept.push(t);
  }
  return kept.join(" ").replace(/\s+/g, " ").slice(0, max);
}

const messageIdOf =(mailboxId: string, id: string) => (id.startsWith(`${mailboxId}:`) ? id.slice(mailboxId.length + 1) : "");

/** The status of each conversation that the received emails `ids` start, newest activity first. */
export function conversationStatus(mailboxId: string, ids: string[]): ConversationStatus[] {
  const rows = inboxPieDb.getReplyLinkRows(mailboxId);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const repliesTo = new Map<string, ReplyLinkRow[]>();          // Message-ID → mail answering it
  for (const r of rows) if (r.inReplyTo) (repliesTo.get(r.inReplyTo) ?? repliesTo.set(r.inReplyTo, []).get(r.inReplyTo)!).push(r);
  const sentBySubject = new Map<string, ReplyLinkRow[]>();
  for (const r of rows) if (r.sent && !r.inReplyTo) {
    const k = baseSubject(r.subject);
    if (k) (sentBySubject.get(k) ?? sentBySubject.set(k, []).get(k)!).push(r);
  }

  const out: ConversationStatus[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const start = byId.get(id);
    if (!start || start.sent || seen.has(id)) continue;
    // The conversation: everything reachable through reply links, both ways.
    const thread = new Map<string, ReplyLinkRow>([[start.id, start]]);
    const queue = [start];
    while (queue.length && thread.size < 200) {
      const m = queue.shift()!;
      const up = m.inReplyTo ? byId.get(`${mailboxId}:${m.inReplyTo}`) : undefined;
      const down = repliesTo.get(messageIdOf(mailboxId, m.id)) ?? [];
      for (const n of [...(up ? [up] : []), ...down]) if (!thread.has(n.id)) { thread.set(n.id, n); queue.push(n); }
    }
    // Replies sent without the header: same subject, after the original, within SUBJECT_MATCH_DAYS.
    for (const s of sentBySubject.get(baseSubject(start.subject)) ?? []) {
      if (s.time > start.time && s.time - start.time <= SUBJECT_MATCH_DAYS * DAY_MS) thread.set(s.id, s);
    }
    for (const m of thread.values()) if (!m.sent) seen.add(m.id);   // one row per conversation

    const msgs = [...thread.values()].sort((a, b) => a.time - b.time);
    const last = msgs[msgs.length - 1]!;
    const mine = msgs.filter((m) => m.sent);
    const myLast = mine.length ? mine[mine.length - 1]! : null;
    out.push({
      id: start.id, sender: start.sender, senderName: start.senderName, subject: start.subject, time: start.time,
      status: last.sent ? "you_replied_last" : mine.length ? "they_wrote_again" : "not_replied",
      myLast: myLast ? { id: myLast.id, time: myLast.time } : null,
      lastTime: last.time,
    });
  }
  return out.sort((a, b) => b.lastTime - a.lastTime);
}
