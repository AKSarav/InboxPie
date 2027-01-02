/**
 * Narrowing the recalled pool to what the question counts.
 *
 * Recall is deliberately exhaustive (DEEP_AGGREGATE_MAX_RESULTS): hybrid search ranks EVERY email that passes
 * the year/scope filters and cuts none off, and no score can be used to cut it — RRF scores are rank-only, and
 * the cross-encoder / vector distances were measured as uncalibrated on this corpus (see constants.ts). The
 * ranking is right (the emails the question is about come first) but the pool is "everything, best first".
 *
 * Counting that pool as-is counts everything on the topic: a question about job applications also counted job alerts,
 * digests and bank alerts. This step narrows it by KIND of email (sender + subject pattern): the model reads one line
 * per kind — never a body — and keeps the kinds whose emails are records of what is counted. Tested against a
 * per-email matcher on real mail: as accurate or better, one call instead of several, ~1–2k characters instead of 23–72k.
 * Any failure means "don't trust the narrowing", and the caller counts the whole pool.
 */

import { z } from "zod";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { RunnableConfig } from "@langchain/core/runnables";
import { inboxPieDb } from "../../db/inboxpie-db";
import { askStructured } from "../llm-json";
import { templateKey } from "../extract/template";

/** Kinds of email per matching call — a line is ~50 tokens, so a call stays well under 8k tokens. */
export const MATCH_BATCH_SIZE = 150;
/**
 * Above this the pool is not checked (the whole pool is counted). The check costs one line per KIND of email, not per
 * email, so pools far larger than a single page of mail stay cheap.
 */
export const MAX_POOL_TO_MATCH = 20000;

export interface MatchResult {
  /** Mail ids that may belong to the question's subject, in their original (rank) order. */
  kept: string[];
  /** Pool size before matching. */
  total: number;
  /** Model calls made. */
  calls: number;
}

const clip = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);

export function buildMatchPrompt(question: string, task: string, lines: string[], jsonOutput = false): string {
  return `\
You are the MATCHER in an email-analytics pipeline. A search returned a broad set of emails, grouped below by kind
(same sender, same subject pattern). Pick the kinds whose emails will be counted, so the count is not polluted.

QUESTION: "${question}"
WHAT WILL BE COUNTED: ${task}

Each numbered line is one kind: "sender | example subjects | number of emails | dates".
Keep a kind when each of its emails is a RECORD of what the question counts — the confirmation, transaction, alert or
message the question is about. Drop kinds that are only on the same topic: recommendations, digests, newsletters,
marketing, reminders to act — unless the question is about those. Drop kinds clearly about something else. When a kind
could go either way, keep it.

${lines.join("\n")}

Return the numbers of the kinds to KEEP.${jsonOutput ? `
Return ONLY one JSON object — no markdown, no commentary: {"keep":[1,2,3]}` : ""}`;
}

const matchSchema = z.object({ keep: z.array(z.number().int()).describe("numbers of the kinds to keep") });

/**
 * Narrow `mailIds` to the kinds of email the question counts. One line per kind (templateKey: sender domain + subject
 * skeleton), never a body. Throws when matching can't be trusted (the model failed, or it kept nothing at all) — the
 * caller then counts the whole pool.
 */
export async function keepRelevantMails(
  llm: BaseChatModel,
  args: { question: string; task: string; mailIds: string[]; maxKinds?: number },
  config?: RunnableConfig,
): Promise<MatchResult> {
  const { question, task, mailIds } = args;
  const headers = inboxPieDb.getMailHeaders(mailIds);
  const known = new Set(headers.map((h) => h.id));
  // Mails with no header on record can't be judged — keep them rather than silently dropping data.
  const unknown = mailIds.filter((id) => !known.has(id));

  const kinds = new Map<string, Array<{ id: string; sender: string; subject: string; date: string }>>();
  for (const h of headers) {
    const k = templateKey(h.sender, h.subject);
    (kinds.get(k) ?? kinds.set(k, []).get(k)!).push(h);
  }
  // shortcut: past maxKinds the smallest kinds (often one-off personal mail) are dropped unjudged; raise it if the eval misses them.
  const list = [...kinds.values()].sort((a, b) => b.length - a.length).slice(0, args.maxKinds ?? Infinity);
  const listed = new Set(list.flat().map((m) => m.id));

  const kept = new Set<string>(unknown);
  let calls = 0;
  for (let i = 0; i < list.length; i += MATCH_BATCH_SIZE) {
    const batch = list.slice(i, i + MATCH_BATCH_SIZE);
    const lines = batch.map((mails, k) => {
      const subjects = [...new Set(mails.map((m) => clip(m.subject, 90)))].slice(0, 2).map((x) => `"${x}"`).join(", ");
      const dates = mails.map((m) => m.date.slice(0, 10)).sort();
      const span = dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} – ${dates[dates.length - 1]}`;
      return `${k + 1}. ${clip(mails[0]!.sender, 50)} | ${subjects} | ${mails.length} email${mails.length === 1 ? "" : "s"} | ${span}`;
    });
    const raw = await askStructured(
      llm, "matchPool", matchSchema,
      buildMatchPrompt(question, task, lines), buildMatchPrompt(question, task, lines, true), config,
    );
    calls++;
    const keep = (raw as any)?.keep;
    if (!Array.isArray(keep)) throw new Error("the matching reply had no 'keep' list");
    for (const n of keep) for (const m of batch[Number(n) - 1] ?? []) kept.add(m.id);
  }

  if (listed.size > 0 && kept.size === unknown.length) {
    throw new Error("the matching step kept none of the emails");
  }
  return { kept: mailIds.filter((id) => kept.has(id)), total: mailIds.length, calls };
}
