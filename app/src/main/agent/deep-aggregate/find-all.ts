/**
 * Finding the emails a question is about across ALL mail of an account — no embeddings, no index.
 *
 * First a SEARCH LOOP (searchLoop below): the model has search / peek / keep / drop / done tools and a step budget. It
 * searches with several wordings, reads ≤300-char excerpts of a kind to check the value is really there, keeps the
 * kinds whose emails are records of what is counted, and says when the set is complete.
 *
 * If the loop keeps nothing (or the model can't call tools), the FIXED search runs as a safety net:
 *   words → metadata search (subject / sender / domain, SQLite FTS5) + body search (text already on this Mac, and
 *   the IMAP server's own search)
 *   →  the model picks KINDS of email (relevance.ts)
 *   → nothing found (or none of it names the one value asked about)? the model is shown what came back and writes
 *     different words, at most MAX_ROUNDS more times.
 *
 * The model's vocabulary does the job embeddings do elsewhere: it names the brand, the service and the synonyms an
 * email of that kind carries. Bodies are searched, not read, here (peek reads a few excerpts); extractField reads what it needs.
 */

import { span } from "../../tracing";
import { z } from "zod";
import { tool } from "@langchain/core/tools";
import { HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { RunnableConfig } from "@langchain/core/runnables";
import { inboxPieDb } from "../../db/inboxpie-db";
import { askStructured, wellFormed } from "../llm-json";
import { fetchContentForEmails, searchBodiesAtSource } from "../content-fetcher";
import { keepRelevantMails, MAX_POOL_TO_MATCH } from "./relevance";
import { templateKey } from "../extract/template";
import { snippetTerms, snippetFor, boilerplateLines, SNIPPET_CHARS, MAX_BODY_CHARS } from "../extract/snippet";
import type { AgentScope } from "../scope";
import type { AgentStep } from "../nlp-agent";
import type { Plan } from "./prompts";

/** Extra search rounds after the first, when a round finds nothing the question is about. */
export const MAX_ROUNDS = 2;
/** Kinds the matcher judges per round — 150 per call, so at most 4 calls. */
const MAX_KINDS = 600;
/** For a question about ONE named value that only the body states: bodies fetched to look for it. */
const MAX_BODY_SCAN = 2000;

/** The planner's words, else the keyword and the words of its search query / task summary (small models skip fields). */
export function initialTerms(plan: Plan): string[] {
  // Words that describe the computation, not the emails — they'd match half the mailbox.
  const verbs = new Set(["all", "each", "count", "calculate", "find", "sum", "average", "group", "grouped", "spent", "spend", "during", "year", "month", "times", "originating"]);
  const terms = plan.search_terms?.length ? plan.search_terms
    : snippetTerms(plan.search_query || plan.task_summary || "").filter((t) => !verbs.has(t));
  return [...new Set([plan.keyword, ...terms].map((t) => (t ?? "").trim()).filter(Boolean))];
}

const termsSchema = z.object({ terms: z.array(z.string()).describe("new words or short phrases to search for") });

function reviseTermsPrompt(question: string, tried: string[], seen: string[], json = false, keyword = ""): string {
  return `\
You are searching a user's email by SUBJECT, SENDER NAME, SENDER ADDRESS and DOMAIN words (not the body).
QUESTION: "${question}"
Already searched for: ${tried.map((t) => `"${t}"`).join(", ")}
${seen.length ? `That found only emails like these, none of them ${keyword ? `mentioning "${keyword}"` : "what the question is about"}:\n${seen.join("\n")}` : "That found no emails at all."}
${keyword ? `"${keyword}" is probably only in the email body. Name the KIND of email that would carry it — its sender or service and how such notices are titled — not "${keyword}" itself.\n` : ""}
Give 3-8 DIFFERENT words or short phrases that the emails this question is about would carry in their subject, sender or text:
the company or service name, how such a notice is usually titled, synonyms, the sender's likely domain.${json ? `
Return ONLY one JSON object — no markdown: {"terms":["...","..."]}` : ""}`;
}

export interface FindResult {
  mailIds: string[];
  steps: AgentStep[];
  /** Set when nothing was found inside the date filter but the same words find mail at other dates — for the answer. */
  note?: string;
  /** Words printed next to the value in the kept emails, from the loop's peeks — they lead the reading snippets. */
  valueWords?: string[];
}

type SearchOpts = { yearFrom?: number; yearTo?: number; domain?: string; limit: number };

/**
 * Metadata hits (subject, sender, domain), then mails whose BODY has the words: in text InboxPie already read and,
 * unless `atSource` is off, by the IMAP server's own search. A domain filter that removes everything is dropped.
 */
async function poolFor(mailboxId: string, terms: string[], opts: SearchOpts, atSource = true): Promise<{ pool: string[]; bodyOnly: Set<string> }> {
  let pool = inboxPieDb.searchMailsMeta(mailboxId, terms, opts);
  if (!pool.length && opts.domain) pool = inboxPieDb.searchMailsMeta(mailboxId, terms, { ...opts, domain: undefined });
  const dates = { yearFrom: opts.yearFrom, yearTo: opts.yearTo };
  const inMeta = new Set(pool);
  const bodyOnly = new Set([
    ...inboxPieDb.searchStoredBodies(mailboxId, terms, dates),
    ...(atSource ? await searchBodiesAtSource(mailboxId, terms, dates) : []),
  ].filter((id) => !inMeta.has(id)));
  return { pool: [...pool, ...bodyOnly].slice(0, MAX_POOL_TO_MATCH), bodyOnly };
}

export async function findInAllMail(
  llm: BaseChatModel,
  args: { plan: Plan; question: string; scope: AgentScope },
  emit: (s: AgentStep) => void,
  config?: RunnableConfig,
): Promise<FindResult> {
  const steps: AgentStep[] = [];
  const step = (s: AgentStep) => { steps.push(s); emit(s); };
  const opts: SearchOpts = { yearFrom: args.plan.filters.year_from, yearTo: args.plan.filters.year_to, domain: args.plan.filters.domain, limit: MAX_POOL_TO_MATCH };
  const tried: string[] = [];
  const found = await span("findWithin", () => findWithin(llm, args, step, opts, steps, tried, config));
  if (found.mailIds.length || (!opts.yearFrom && !opts.yearTo)) return found;
  return { ...found, note: await otherDatesNote(args.scope.mailboxId, [...tried, ...initialTerms(args.plan)], opts) };
}

/**
 * "Nothing in 2025" is only half an answer when the same words find the mail in 2026: name the largest kinds outside
 * the date filter and their date ranges, so the answer can say where the mail actually is.
 */
async function otherDatesNote(mailboxId: string, words: string[], opts: SearchOpts): Promise<string | undefined> {
  // Local only: this note must not wait on another round of server searches.
  const { pool } = await poolFor(mailboxId, [...new Set(words)], { ...opts, yearFrom: undefined, yearTo: undefined }, false);
  const groups = new Map<string, Array<{ sender: string; subject: string; date: string }>>();
  for (const h of inboxPieDb.getMailHeaders(pool)) {
    const k = templateKey(h.sender, h.subject);
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(h);
  }
  const top = [...groups.values()].sort((a, b) => b.length - a.length).slice(0, 3);
  if (!top.length) return undefined;
  const range = `${opts.yearFrom ?? "…"}–${opts.yearTo ?? "…"}`;
  return `No matching emails were found dated ${range}. Outside that range the same search finds: ` + top.map((m) => {
    const d = m.map((x) => x.date.slice(0, 7)).sort();
    return `${m[0]!.sender} "${m[0]!.subject.slice(0, 60)}" — ${m.length} emails, ${d[0]} to ${d[d.length - 1]}`;
  }).join("; ") + ". Say so, and suggest asking for those dates.";
}

async function findWithin(
  llm: BaseChatModel,
  args: { plan: Plan; question: string; scope: AgentScope },
  step: (s: AgentStep) => void,
  opts: SearchOpts,
  steps: AgentStep[],
  tried: string[],
  config?: RunnableConfig,
): Promise<FindResult> {
  if (llm.bindTools) {
    try {
      const { ids: kept, valueWords } = await span("searchLoop", () => searchLoop(llm, args, step, opts, config, tried));
      if (kept.length) {
        const narrowed = await span("narrowToKeyword", () => narrowToKeyword(args.plan, span("wholeKinds", () => wholeKinds(args.scope.mailboxId, kept, opts)), step));
        if (narrowed.length) return { mailIds: narrowed, steps, valueWords };
      }
      step({ type: "retry", label: "Search loop found nothing", detail: "Trying the fixed search" });
    } catch (e) {
      console.warn(`[find-all] search loop failed (${(e as Error)?.message}) — using the fixed search`);
      step({ type: "retry", label: "Search loop failed", detail: "Trying the fixed search" });
    }
  }
  return span("fixedSearch", () => fixedSearch(llm, args, step, opts, steps, config));
}


async function fixedSearch(
  llm: BaseChatModel,
  args: { plan: Plan; question: string; scope: AgentScope },
  step: (s: AgentStep) => void,
  opts: SearchOpts,
  steps: AgentStep[],
  config?: RunnableConfig,
): Promise<FindResult> {
  const { plan, question, scope } = args;
  const tried: string[] = [];
  let terms = initialTerms(plan);
  for (let round = 0; round <= MAX_ROUNDS && terms.length; round++) {
    tried.push(...terms);
    const { pool, bodyOnly } = await poolFor(scope.mailboxId, terms, opts);
    step({ type: "intent", label: "Searched all mail", detail: `${pool.length} emails mention ${terms.map((t) => `"${t}"`).join(", ")}` +
      (bodyOnly.size ? ` (${bodyOnly.size} of them only in the body)` : "") });

    let kept: string[] = [];
    if (pool.length) {
      try {
        const match = await span("keepRelevantMails", () => keepRelevantMails(llm, { question, task: plan.task_summary, mailIds: pool, maxKinds: MAX_KINDS }, config), { "pool": pool.length });
        kept = match.kept;
        step({ type: "intent", label: "Picked kinds of email", detail: `${kept.length} of ${pool.length} emails are about this question` });
      } catch (e) {
        const msg = (e as Error)?.message ?? "";
        // "kept none" → search again with other words. Any other failure: the model can't judge, so count the pool as found.
        if (!/kept none/.test(msg)) {
          console.warn(`[find-all] matching failed (${msg}) — using the whole pool`);
          kept = pool;
        }
      }
    }
    if (kept.length) {
      kept = wholeKinds(scope.mailboxId, kept, opts);
      const narrowed = await span("narrowToKeyword", () => narrowToKeyword(plan, kept, step));
      if (narrowed.length) return { mailIds: narrowed, steps };
    }
    if (round === MAX_ROUNDS) break;

    const kw = plan.restrict_to_keyword ? plan.keyword.trim() : "";
    const seen = [...new Map(inboxPieDb.getMailHeaders((kept.length ? kept : pool).slice(0, 200)).map((h) => [h.sender, `- ${h.sender} | "${h.subject.slice(0, 80)}"`])).values()].slice(0, 12);
    try {
      const raw = await askStructured(llm, "reviseTerms", termsSchema,
        reviseTermsPrompt(question, tried, seen, false, kw), reviseTermsPrompt(question, tried, seen, true, kw), config);
      const lower = new Set(tried.map((t) => t.toLowerCase()));
      terms = [...new Set(((raw as any)?.terms ?? []).map((t: unknown) => String(t).trim()).filter((t: string) => t && !lower.has(t.toLowerCase())))] as string[];
    } catch (e) {
      console.warn(`[find-all] could not get new search words: ${(e as Error)?.message}`);
      terms = [];
    }
  }
  step({ type: "intent", label: "Searched all mail", detail: "No emails about this question were found" });
  return { mailIds: [], steps };
}

/**
 * Every email of the account of the kinds picked, not just the ones the words hit: a kind found through one stored body
 * ("Northgate" in one KESTag alert) brings its siblings whose bodies aren't stored yet. Order: picked mails first.
 */
export function wholeKinds(mailboxId: string, kept: string[], opts: { yearFrom?: number; yearTo?: number }): string[] {
  const headers = inboxPieDb.getMailHeaders(kept);
  const kinds = new Set(headers.map((h) => templateKey(h.sender, h.subject)));
  const seen = new Set(kept);
  const more = inboxPieDb.getMailsFromSenders(mailboxId, [...new Set(headers.map((h) => h.sender))], opts)
    .filter((m) => !seen.has(m.id) && kinds.has(templateKey(m.sender, m.subject))).map((m) => m.id);
  return [...kept, ...more];
}

/**
 * Text compared the way a person reads a name: case, spaces, punctuation and doubled letters ignored — so the user's
 * "KestTag" matches the mail's "KESTag", and "Northgate Toll Plaza" matches "NORTHGATETOLLPLAZA" in an HTML table cell.
 */
export const looseText = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").replace(/(.)\1+/gu, "$1");

/**
 * A question scoped to ONE named value ("Riverside toll plaza"): mails naming it in subject/sender are kept as they
 * are; the rest of the kind is kept only when its body names it. Bodies not stored yet are fetched for that check.
 */
async function narrowToKeyword(plan: Plan, ids: string[], step: (s: AgentStep) => void): Promise<string[]> {
  const kw = plan.keyword.trim();
  if (!plan.restrict_to_keyword || !kw) return ids;
  const headers = inboxPieDb.getMailHeaders(ids);
  const want = looseText(kw);
  const direct = new Set(headers.filter((h) => looseText(`${h.subject} ${h.sender}`).includes(want)).map((h) => h.id));
  // shortcut: only the first MAX_BODY_SCAN of the rest are checked; raise it (or search on the server) if a kind is bigger.
  const rest = ids.filter((id) => !direct.has(id)).slice(0, MAX_BODY_SCAN);
  const stored = inboxPieDb.getStoredBodyPreviews(rest, 1);
  const missing = rest.filter((id) => !stored.has(id));
  if (missing.length) {
    step({ type: "intent", label: "Reading emails", detail: `Fetching ${missing.length} email bodies to look for "${kw}"` });
    await fetchContentForEmails(missing, (done, total) => {
      if (done % 25 === 0 || done === total) step({ type: "intent", label: "Reading emails", detail: `Fetched ${done} of ${total} email bodies` });
    });
  }
  const inBody = new Set([...inboxPieDb.getStoredBodyPreviews(rest, MAX_BODY_CHARS)].filter(([, body]) => looseText(body).includes(want)).map(([id]) => id));
  const out = ids.filter((id) => direct.has(id) || inBody.has(id));
  step({ type: "intent", label: "Found emails", detail: `${out.length} emails mention "${kw}"` });
  return out;
}

// ── The search loop ─────────────────────────────────────────────────────────

/** Model turns, searches and peeks one question may use — bounds a slow local model. */
export const LOOP_MAX_TURNS = 12;
export const LOOP_MAX_SEARCHES = 6;
export const LOOP_MAX_PEEKS = 6;
/** Kinds listed per search result: one ~100-char line each. */
const KINDS_PER_SEARCH = 30;
const PEEK_MAILS = 3;
/** Bodies a peek looks at to find the lines every email of the kind repeats. */
const PEEK_SAMPLE = 6;

const loopTools = [
  tool(async () => "", {
    name: "search",
    description: "Search every email of this account by words in its subject, sender name, sender address, domain or body. Returns numbered kinds: sender | example subject | emails | date range (and \"words found in the body\" when only the text matched).",
    schema: z.object({ words: z.array(z.string()).describe("3–8 words or short phrases: the brand or service, how such emails are titled, synonyms") }),
  }),
  tool(async () => "", {
    name: "peek",
    description: "Show a few emails of one kind, as short excerpts with the lines every email repeats removed — to check the value is there and see the words printed next to it.",
    schema: z.object({ kind: z.number().describe("a kind number from a search result") }),
  }),
  tool(async () => "", {
    name: "keep",
    description: "Keep kinds: every email of each is read and counted.",
    schema: z.object({
      kinds: z.array(z.number()),
      value_words: z.array(z.string()).optional().describe("the words printed next to the value in these emails, copied from a peek — e.g. \"Grand Total\", \"Amount debited\""),
    }),
  }),
  tool(async () => "", { name: "drop", description: "Un-keep kinds kept earlier.", schema: z.object({ kinds: z.array(z.number()) }) }),
  tool(async () => "", { name: "done", description: "Finish. Call when the kept kinds cover what is counted.", schema: z.object({ reason: z.string().optional() }) }),
];

function loopPrompt(plan: Plan, question: string, firstWords: string[]): string {
  const values = [...plan.reduce_keys.filter((k) => k.type !== "DATE").map((k) => k.key), ...(typeof plan.measure === "object" && plan.measure.sum_type === "AMOUNT" ? [plan.measure.sum] : [])];
  const lines = [
    "Find the emails that answer this question. You search the user's email; counting and adding up happen later, in code.",
    "",
    `Question: "${question}"`,
    `Counted: ${plan.task_summary}`,
  ];
  if (values.length) lines.push(`Read from each email: ${values.join(", ")}`);
  if (plan.filters.year_from || plan.filters.year_to) lines.push(`Dates: ${plan.filters.year_from ?? "…"}–${plan.filters.year_to ?? "…"} (searches are already limited to these dates)`);
  if (plan.restrict_to_keyword && plan.keyword) lines.push(`Only emails that mention "${plan.keyword}" count. It may appear only in the body, so search for the kind of email that would carry it.`);
  lines.push(
    "",
    "Steps:",
    `1. search with the words these emails have in their subject, sender or text. Start with: ${firstWords.map((w) => `"${w}"`).join(", ") || "your own words"}.`,
    "2. search again with other wordings — the same thing often comes from more than one sender or service.",
    "3. peek at a kind to confirm its emails state the value, and to see the words printed next to it.",
    "4. keep the kinds whose emails are records of what is counted — confirmations, receipts, transaction alerts — with",
    "   value_words copied from the peek. Leave out offers, newsletters and reminders unless the question is about them.",
    "5. done.",
    "",
    `Budget: ${LOOP_MAX_SEARCHES} searches, ${LOOP_MAX_PEEKS} peeks. Reply only with tool calls.`,
  );
  return lines.join("\n");
}

interface Kind { no: number; key: string; ids: string[]; line: string }

/** The model-driven search. Returns the ids of the kinds kept (as found by the searches; wholeKinds widens them). */
async function searchLoop(
  llm: BaseChatModel,
  args: { plan: Plan; question: string; scope: AgentScope },
  step: (s: AgentStep) => void,
  opts: SearchOpts,
  config?: RunnableConfig,
  tried: string[] = [],
): Promise<{ ids: string[]; valueWords: string[] }> {
  const { plan, question, scope } = args;
  const kinds = new Map<string, Kind>();          // templateKey → kind (numbers stay stable across searches)
  const byNo = new Map<number, Kind>();
  const kept = new Set<number>();
  const valueWords = new Set<string>();
  let searches = 0, peeks = 0, nudged = false;

  const search = async (words: string[]): Promise<string> => {
    if (++searches > LOOP_MAX_SEARCHES) return "Search budget used up — keep what fits and call done.";
    const terms = words.map((w) => String(w).trim()).filter(Boolean);
    tried.push(...terms);
    const { pool, bodyOnly } = await poolFor(scope.mailboxId, terms, opts);
    const groups = new Map<string, Array<{ id: string; sender: string; subject: string; date: string }>>();
    for (const h of inboxPieDb.getMailHeaders(pool)) {
      const k = templateKey(h.sender, h.subject);
      (groups.get(k) ?? groups.set(k, []).get(k)!).push(h);
    }
    const listed = [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, KINDS_PER_SEARCH);
    const lines = listed.map(([key, mails]) => {
      let kind = kinds.get(key);
      if (!kind) {
        kind = { no: kinds.size + 1, key, ids: [], line: "" };
        kinds.set(key, kind); byNo.set(kind.no, kind);
      }
      kind.ids = [...new Set([...kind.ids, ...mails.map((m) => m.id)])];
      const dates = mails.map((m) => m.date.slice(0, 10)).sort();
      kind.line = `${mails[0]!.sender.slice(0, 50)} | "${mails[0]!.subject.replace(/\s+/g, " ").slice(0, 80)}" | ${mails.length} email${mails.length === 1 ? "" : "s"} | ${dates[0]}${dates.length > 1 ? ` – ${dates[dates.length - 1]}` : ""}` +
        (mails.every((m) => bodyOnly.has(m.id)) ? " | words found in the body" : "");
      return `${kind.no}. ${kind.line}${kept.has(kind.no) ? "  [kept]" : ""}`;
    });
    step({ type: "intent", label: "Searched all mail", detail: `${terms.map((t) => `"${t}"`).join(", ")} → ${pool.length} emails in ${groups.size} kinds` });
    if (!lines.length) return `No emails have ${terms.map((t) => `"${t}"`).join(", ")} in subject, sender or body. Try other words.`;
    return `${pool.length} emails in ${groups.size} kinds${groups.size > listed.length ? ` (largest ${listed.length} shown)` : ""}:\n${lines.join("\n")}`;
  };

  const peek = async (no: number): Promise<string> => {
    const kind = byNo.get(Number(no));
    if (!kind) return `No kind ${no} — use a number from a search result.`;
    if (++peeks > LOOP_MAX_PEEKS) return "Peek budget used up — decide from the kind lines.";
    // A few more bodies than shown, so the lines every email of the kind repeats can be told apart and removed.
    const sample = kind.ids.slice(0, PEEK_SAMPLE);
    const stored = inboxPieDb.getStoredBodyPreviews(sample, 1);
    const missing = sample.filter((id) => !stored.has(id));
    if (missing.length) await fetchContentForEmails(missing);
    const bodies = inboxPieDb.getStoredBodyPreviews(sample, MAX_BODY_CHARS);
    const repeated = boilerplateLines([...bodies.values()]);
    const ids = sample.slice(0, PEEK_MAILS);
    const subjects = new Map(inboxPieDb.getMailHeaders(ids).map((h) => [h.id, h.subject]));
    step({ type: "intent", label: "Checked samples", detail: `kind ${kind.no}: ${kind.line.split(" | ").slice(0, 2).join(" | ")}` });
    return ids.map((id, i) => `${i + 1}) ${bodies.has(id) ? snippetFor(bodies.get(id)!, [], SNIPPET_CHARS, subjects.get(id), repeated) : `Subject: ${subjects.get(id) ?? ""} (body unavailable)`}`).join("\n");
  };

  const firstWords = initialTerms(plan);
  const messages: BaseMessage[] = [new HumanMessage(wellFormed(loopPrompt(plan, question, firstWords)))];
  const bound = llm.bindTools!(loopTools as never);
  for (let turn = 0; turn < LOOP_MAX_TURNS; turn++) {
    const res = await bound.invoke(messages, config) as BaseMessage & { tool_calls?: Array<{ id?: string; name: string; args: any }> };
    messages.push(res);
    const calls = res.tool_calls ?? [];
    if (!calls.length) {
      if (nudged) break;
      nudged = true;
      messages.push(new HumanMessage("Use the tools: search, peek, keep, drop or done."));
      continue;
    }
    let finished = false;
    for (const c of calls) {
      let out = "ok";
      const a = c.args ?? {};
      if (c.name === "search") out = await search(Array.isArray(a.words) ? a.words : String(a.words ?? "").split(","));
      else if (c.name === "peek") out = await peek(a.kind);
      else if (c.name === "keep" || c.name === "drop") {
        const nos = (Array.isArray(a.kinds) ? a.kinds : [a.kinds]).map(Number).filter((n: number) => byNo.has(n));
        for (const n of nos) c.name === "keep" ? kept.add(n) : kept.delete(n);
        if (c.name === "keep" && Array.isArray(a.value_words)) for (const w of a.value_words) if (String(w).trim()) valueWords.add(String(w).trim());
        if (nos.length) step({ type: "intent", label: c.name === "keep" ? "Kept kinds" : "Dropped kinds", detail: nos.map((n: number) => byNo.get(n)!.line.split(" | ").slice(0, 2).join(" | ")).join("; ") });
        out = `Kept now: ${[...kept].join(", ") || "none"}`;
      } else if (c.name === "done") {
        finished = true;
        out = kept.size ? "Done." : "Nothing is kept — keep kinds first, or search again.";
        if (!kept.size) finished = false;
      } else out = `Unknown tool ${c.name}`;
      messages.push(new ToolMessage({ tool_call_id: c.id ?? `${c.name}-${turn}`, content: wellFormed(out) }));
    }
    if (finished) break;
  }
  return { ids: [...kept].flatMap((n) => byNo.get(n)!.ids), valueWords: [...valueWords] };
}
