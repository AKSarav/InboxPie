/**
 * Finds one field ("country", "payment amount", "company") for a pool of mails — read by a model, never by pattern:
 *
 *   cache (mail_fields)  →  bodies not stored yet are fetched from the mail source (and kept)
 *   →  each mail's snippet: the subject and the lines with the value's words (`hints`, "Grand Total") or the field's
 *   →  a model reads those snippets, 40 mails per call, and records the value per mail  →  cache
 *
 * What the model gets per mail: ≤ 300 characters, never the whole mail. Counting happens in code afterwards. There are
 * no extraction rules: a pattern that "matches" can match the wrong thing (a LinkedIn rule found "at Signeasy" in 112
 * job alerts), and that failure does not show.
 */

import { span } from "../../tracing";
import { tool } from "@langchain/core/tools";
import { HumanMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { RunnableConfig } from "@langchain/core/runnables";
import { z } from "zod";

import { inboxPieDb } from "../../db/inboxpie-db";
import { devLogPrompt } from "../dev-telemetry";
import { wellFormed } from "../llm-json";
import { snippetFor, snippetTerms, boilerplateLines, SNIPPET_CHARS, MAX_BODY_CHARS } from "./snippet";
import { fetchContentForEmails } from "../content-fetcher";

const SNIPPET_BATCH = 40;
/** Mails the reader may read for one field in one question; the rest are reported as not read. */
const MAX_SNIPPET_MAILS = 600;
const SNIPPET_PARALLEL = 3;
const MAX_VALUE_CHARS = 120;

export interface ExtractCtx {
  mailboxId: string;
  question: string;
  llm: BaseChatModel;
  config?: RunnableConfig;
  progress?: (detail: string) => void;
  /** Words likely on the value's line, from the search loop or the planner. */
  hints?: string[];
}

export interface FieldResult {
  /** mail id → value, only for mails that have one. */
  values: Map<string, string>;
  /** Mails that were not read: no text at all, over the per-question limit, or the model call failed. */
  unread: number;
  /** Values that came from the cache. */
  cached: number;
  /** Values the model read this time. */
  byModel: number;
}

/** "Countries", "user locations" → "country", "user location": one cache key per field however it is phrased. */
export function normField(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, " ").trim()
    .replace(/(\w)ies\b/g, "$1y")
    .replace(/(\w{3,}[^s\W])s\b/g, "$1");
}

export const cleanValue = (v: string) => v.replace(/\s+/g, " ").trim().replace(/[.,;:]+$/, "").slice(0, MAX_VALUE_CHARS);
/** A model's way of saying "no value" — never a value, never cached. */
export const isNoValue = (v: string) => /^(not (stated|available|found|mentioned|specified|given)|n\/?a|none|null|unknown|nil|-+)$/i.test(v.trim());

const recordValue = tool(async () => "ok", {
  name: "record_value",
  description: "Record the field's value for ONE email. Skip emails that do not state it.",
  schema: z.object({ mail_id: z.string(), value: z.string() }),
});

const bind = (llm: BaseChatModel, t: unknown) => (llm.bindTools ? llm.bindTools([t as never]) : llm);
const toolArgs = <T>(res: { tool_calls?: Array<{ name: string; args: unknown }> }, name: string): T[] =>
  (res.tool_calls ?? []).filter((c) => c.name === name).map((c) => c.args as T);

async function readSnippets(ctx: ExtractCtx, field: string, snippets: Map<string, string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const ids = [...snippets.keys()];
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += SNIPPET_BATCH) batches.push(ids.slice(i, i + SNIPPET_BATCH));
  for (let i = 0; i < batches.length; i += SNIPPET_PARALLEL) {
    await Promise.all(batches.slice(i, i + SNIPPET_PARALLEL).map(async (batch) => {
      const emails = batch.map((id) => ({ mail_id: id, snippet: snippets.get(id)! }));
      const prompt = `\
Extract the value of "${field}" (the user asked: "${ctx.question}") from each email snippet below.
For every email whose snippet states it, call record_value once with its mail_id and the value, spelled the
same way for the same real-world thing (e.g. a country in full: "India", not "IN"). Skip emails that do not
state it; never guess. Do not reply with prose.

Emails:
${JSON.stringify(emails, null, 2)}`;
      devLogPrompt(`snippets for "${field}"`, prompt);
      const res = await bind(ctx.llm, recordValue).invoke([new HumanMessage(wellFormed(prompt))], ctx.config);
      const inBatch = new Set(batch);
      for (const a of toolArgs<{ mail_id: string; value: string }>(res, "record_value")) {
        const v = cleanValue(String(a.value ?? ""));
        if (v && !isNoValue(v) && inBatch.has(a.mail_id)) found.set(a.mail_id, v);
      }
    }));
  }
  return found;
}

/** Fetch the bodies not stored yet, then pick each mail's lines by the hint words, else the field and question. */
async function keywordSnippets(ctx: ExtractCtx, rawField: string, ids: string[], subjects: Map<string, string>): Promise<Map<string, string>> {
  const stored = inboxPieDb.getStoredBodyPreviews(ids, 1);
  const missing = ids.filter((id) => !stored.has(id));
  if (missing.length) {
    ctx.progress?.(`Fetching ${missing.length} email bodies from the mail source`);
    await fetchContentForEmails(missing, (done, total) => {
      if (done % 50 === 0 || done === total) ctx.progress?.(`Fetched ${done} of ${total} email bodies`);
    });
  }
  // Words next to the value lead: the ones the search loop saw in these emails ("Grand Total"), else the field and
  // question. The question's other words ("Instamart") hit every greeting and footer, so they don't rank lines once
  // there are value words.
  const hintWords = (ctx.hints ?? []).flatMap((h) => h.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
  const terms = hintWords.length ? [...new Set([...hintWords, ...snippetTerms(rawField)])] : snippetTerms(rawField, ctx.question);
  const bodies = inboxPieDb.getStoredBodyPreviews(ids, MAX_BODY_CHARS);
  const repeated = boilerplateLines([...bodies.values()]);
  const out = new Map<string, string>();
  for (const [id, body] of bodies) out.set(id, snippetFor(body, terms, SNIPPET_CHARS, subjects.get(id), repeated));
  return out;
}

export async function extractField(ctx: ExtractCtx, rawField: string, mailIds: string[]): Promise<FieldResult> {
  const field = normField(rawField);
  const out: FieldResult = { values: new Map(), unread: 0, cached: 0, byModel: 0 };

  // 1. cache
  const cached = inboxPieDb.getMailFields(ctx.mailboxId, mailIds, field);
  for (const [id, v] of cached) if (v && !isNoValue(v)) out.values.set(id, v);
  out.cached = out.values.size;
  let todo = mailIds.filter((id) => !out.values.has(id));
  if (!todo.length) return out;
  if (todo.length > MAX_SNIPPET_MAILS) { out.unread += todo.length - MAX_SNIPPET_MAILS; todo = todo.slice(0, MAX_SNIPPET_MAILS); }

  // 2. each mail's snippet; just the subject when no body could be read
  ctx.progress?.(`Reading ${todo.length} emails for "${field}"`);
  const subjectOf = new Map(inboxPieDb.getMailHeaders(todo).map((h) => [h.id, h.subject]));
  const snippets = await span("keywordSnippets", () => keywordSnippets(ctx, rawField, todo, subjectOf));
  for (const id of todo) if (!snippets.has(id) && subjectOf.get(id)) snippets.set(id, `Subject: ${subjectOf.get(id)}`);
  out.unread += todo.length - snippets.size;   // no body and no subject: nothing to read

  // 3. the model reads them
  try {
    const found = await span("readSnippets", () => readSnippets(ctx, field, snippets), { "mails": snippets.size });
    // Only values are remembered: a miss may just mean the value sat outside the snippet, so a later question looks again.
    const toSave = [...found].map(([mailId, value]) => ({ mailId, field, value, source: "llm" as const }));
    for (const [id, v] of found) out.values.set(id, v);
    out.byModel = found.size;
    inboxPieDb.saveMailFields(ctx.mailboxId, toSave);
  } catch (e) {
    console.warn(`[extract] reading snippets for "${field}" failed: ${(e as Error)?.message}`);
    out.unread += snippets.size;   // reported as "not read", not as "has no value"
  }
  return out;
}
