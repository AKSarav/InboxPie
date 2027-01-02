/**
 * Deep-aggregate pipeline: Planner → Recall → Branch → Summarizer
 * Simplified sequential without complex conditional routing.
 */

import { span } from "../../tracing";
import { app } from "electron";
import { Annotation, StateGraph, START, END } from "@langchain/langgraph";
import { AIMessage, BaseMessage, HumanMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { RunnableConfig } from "@langchain/core/runnables";

import { inboxPieDb } from "../../db/inboxpie-db";
import { buildFieldsBlock } from "./schema";
import { buildPlannerScopeNote, buildSummarizerScopeNote, requireScope, type AgentScope } from "../scope";
import { PlanSchema, PLANNER_PROMPT, SUMMARIZER_PROMPT, REDUCE_KEY_JOINER, buildRecentContextBlock, type Plan, type ChatTurn } from "./prompts";
import { accumulate, pickValue, formatYYYYMMDD, type PartialAgg } from "./tools";
import { extractField, type ExtractCtx } from "../extract/extract-field";
import type { AgentResponse, AgentStep } from "../nlp-agent";
import { devLogPrompt, devLogResponse } from "../dev-telemetry";
import { findInAllMail } from "./find-all";
import { unsupportedNumbers } from "../number-check";

// ── Types ──────────────────────────────────────────────────────────────────

type Aggregate = Record<string, PartialAgg>;

// Thrown by plannerNode when the Planner itself decides the question doesn't fit a
// group-by/count/sum/rank shape (plan.fits_aggregation === false) — e.g. "what did John
// say about the meeting". Distinguishable from a genuine pipeline failure so the caller
// can log it as "not applicable" rather than "error", though both fall back to ReAct.
export class NotAggregationError extends Error {
  constructor(taskSummary: string) {
    super(`Not an aggregation-shaped question: ${taskSummary}`);
    this.name = "NotAggregationError";
  }
}

// ── State annotation with reducer for streaming merge ────────────────────

// `partials` deliberately has NO custom reducer — every node in this graph (planner,
// recall, branch, reduce, summarizer) runs exactly once per query and writes its own
// full replacement value, same as `mailIds`/`plan`/`answer` below. A merge reducer here
// previously caused a real bug: reduceNode's "keep only the top 20 by value" write got
// merged back into the OLD full-size table instead of replacing it — so the trim never
// took effect, and the ~20 overlapping keys got their values added to themselves
// (double-counted). `aggregateReducer` itself (tools.ts) is still correct and still
// tested — it's simply not the right tool for a channel with a single writer per node.
const StateAnnotation = Annotation.Root({
  question: Annotation<string>,
  /** Earlier turns of this chat. Read by the planner only, to resolve a question that needs them. */
  history: Annotation<ChatTurn[]>({ reducer: (_l, r) => r, default: () => [] }),
  plan: Annotation<Plan | null>,
  mailIds: Annotation<string[]>,
  partials: Annotation<Aggregate>,
  /** Per group: the emails counted under it and the value read from each — becomes the answer's sources. */
  sources: Annotation<Record<string, Array<{ id: string; value?: string }>>>,
  /** How many emails the counting step looked at. */
  considered: Annotation<number>,
  /** All-mail find: where the mail is when the date filter left nothing — told to the Summarizer. */
  findNote: Annotation<string>,
  /** All-mail find: words next to the value in the kept emails ("Grand Total") — lead the reading snippets. */
  valueWords: Annotation<string[]>,
  agentSteps: Annotation<AgentStep[]>({
    reducer: (l, r) => [...l, ...r],
    default: () => [],
  }),
  answer: Annotation<AgentResponse | null>,
  /** The emails the previous answer in this chat counted — reused when the planner says the follow-up is about them. */
  previous: Annotation<PreviousRun | null>({ reducer: (_l, r) => r, default: () => null }),
});

/** What a follow-up needs from the answer before it to skip the search: the emails found, and the find notes. */
export interface PreviousRun { mailIds: string[]; findNote: string; valueWords: string[] }

// ── Nodes ──────────────────────────────────────────────────────────────────

/** The whole account, from SQLite: the domains tell the planner which senders exist to name in search_terms. */
function buildMailboxProfileBlock(scope?: AgentScope | null): string {
  if (!scope) return "";
  const domains = inboxPieDb.getTopForMailbox(scope.mailboxId, "domain", { limit: 40 }).map((d) => `${d.name}(${d.count})`).join(", ");
  return domains ? `MAILBOX PROFILE:\n- Top sender domains: ${domains}` : "";
}

async function plannerNode(state: typeof StateAnnotation.State, llm: BaseChatModel, emit: (s: AgentStep) => void, config?: RunnableConfig, scope?: AgentScope | null) {
  console.log(`[LangGraph] ▶ Planner: analyzing question "${state.question.substring(0, 80)}..."`);
  emit({ type: "intent", label: "Planning", detail: "Analyzing query structure" });

  // scope is always set on the real chatQuery path (buildAgentScope never returns null);
  // the "" fallback only matters for tests that call this node without one.
  const fieldsBlock = await buildFieldsBlock(scope?.mailboxId ?? "");
  const indexBlock = buildMailboxProfileBlock(scope);

  // The scope note goes in front of the index profile rather than changing PLANNER_PROMPT's shape, so a
  // chat with no tag selected gets exactly the prompt it got before.
  const scopedIndexBlock = scope ? `${buildPlannerScopeNote(scope)}${indexBlock}` : indexBlock;
  // A follow-up ("what about last year?") is not answerable from its own text. Only the planner gets the
  // history: every node after it works off the plan, so the context cannot leak into recall or counting.
  const recentContext = buildRecentContextBlock(state.history ?? []);
  const prompt = PLANNER_PROMPT(fieldsBlock, scopedIndexBlock, recentContext)
    .replace("{USER_QUESTION}", state.question);
  if (recentContext) console.log(`[LangGraph]   Planner sees ${(state.history ?? []).filter((t) => t.role === "user").length} earlier turn(s) for context`);

  console.log(`[LangGraph]   invoking LLM to create plan...`);
  devLogPrompt("planner", prompt);
  const response = await llm.invoke([new HumanMessage(prompt)], config);
  const text = typeof response.content === "string" ? response.content : String(response.content);
  devLogResponse("planner", text);

  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("Planner did not return valid JSON");

  let parsed = JSON.parse(jsonMatch[0]);

  // Normalize common LLM output mistakes
  if (parsed.measure) {
    if (typeof parsed.measure === "string") {
      // Ensure it's lowercase "count"
      if (parsed.measure.toLowerCase() === "count") {
        parsed.measure = "count";
      } else if (typeof parsed.measure === "string" && parsed.measure.includes("{")) {
        // Try to parse if it's a stringified JSON
        try {
          parsed.measure = JSON.parse(parsed.measure);
        } catch {
          // Leave as-is, schema validation will catch it
        }
      }
    }
    // If measure is an object, ensure sum_type is uppercase and op is lowercase
    if (typeof parsed.measure === "object" && parsed.measure.sum_type) {
      parsed.measure.sum_type = parsed.measure.sum_type.toUpperCase();
    }
    if (typeof parsed.measure === "object" && parsed.measure.op) {
      parsed.measure.op = String(parsed.measure.op).toLowerCase();
    }
  }

  // Ensure filters is an object
  if (!parsed.filters || typeof parsed.filters !== "object") {
    parsed.filters = {};
  }

  // Ensure keyword is a string
  if (!parsed.keyword) {
    parsed.keyword = "";
  }

  // Small models sometimes write a list as one comma-separated string.
  for (const k of ["search_terms", "value_hints"]) {
    if (typeof parsed[k] === "string") parsed[k] = parsed[k].split(/[,;\n]/).map((t: string) => t.trim()).filter(Boolean);
    if (!Array.isArray(parsed[k])) delete parsed[k];
  }

  // Normalize reduce_keys: some models (esp. smaller local ones) still emit the old
  // singular reduce_key/reduce_key_type shape despite the prompt — accept both. This
  // ONLY repairs a known formatting quirk (the LLM DID name a real dimension, just in
  // the old singular shape) — it must never invent a dimension the LLM didn't actually
  // provide. A genuinely empty reduce_keys means the LLM couldn't find a groupable
  // dimension for this question at all, which is exactly the "doesn't fit aggregation"
  // signal — silently defaulting to some placeholder (e.g. "category"/PLACE) would drive
  // the whole pipeline into aggregating an entity that has nothing to do with the
  // question, producing a confident-looking but wrong chart instead of surfacing the
  // failure. Bail to NotAggregationError instead, same as an explicit fits_aggregation=false.
  if (!Array.isArray(parsed.reduce_keys) || !parsed.reduce_keys.length) {
    if (parsed.reduce_key) {
      parsed.reduce_keys = [{ key: parsed.reduce_key, type: parsed.reduce_key_type || "PLACE" }];
    } else {
      console.log(`[LangGraph]   ✗ Planner said fits_aggregation=true but returned no reduce_keys — treating as not-aggregation-shaped`);
      throw new NotAggregationError(String(parsed.task_summary ?? "unknown"));
    }
  }
  delete parsed.reduce_key;
  delete parsed.reduce_key_type;

  if (!parsed.chart_type) {
    parsed.chart_type = "pie_chart"; // Default chart
  }

  const plan = PlanSchema.parse(parsed);

  // About the mailbox itself (volume over time, top senders, sizes, unread…): the analytics tools already count that —
  // hand it to the agent that has them, instead of searching and reading emails for a number the metadata holds.
  // Replied / not replied is per conversation (reply status), not a count — hand it to the agent with reply_status.
  if (plan.about_replies) {
    console.log(`[LangGraph]   ✗ Reply-status question — answered conversation by conversation: ${plan.task_summary}`);
    throw new NotAggregationError(`reply status: ${plan.task_summary}`);
  }

  if (plan.mailbox_stats) {
    console.log(`[LangGraph]   ✗ Mailbox analytics question — answered by the analytics tools: ${plan.task_summary}`);
    throw new NotAggregationError(`mailbox stats: ${plan.task_summary}`);
  }

  if (!plan.fits_aggregation) {
    console.log(`[LangGraph]   ✗ Not an aggregation-shaped question: ${plan.task_summary}`);
    throw new NotAggregationError(plan.task_summary);
  }

  console.log(`[LangGraph]   ✓ Plan decided:`);
  console.log(`[LangGraph]     task: ${plan.task_summary}`);
  console.log(`[LangGraph]     reduce_keys: ${plan.reduce_keys.map((rk) => `${rk.key} (${rk.type})`).join(" + ")}`);
  console.log(`[LangGraph]     measure: ${typeof plan.measure === "string" ? plan.measure : JSON.stringify(plan.measure)}`);
  console.log(`[LangGraph]     search_query: "${plan.search_query}"`);
  console.log(`[LangGraph]     keyword: ${plan.keyword ? `"${plan.keyword}"` : "(none)"}`);
  console.log(`[LangGraph]     chart_type: ${plan.chart_type}`);

  return { plan };
}

/** Finds the emails the question is about: metadata + body search and the model picking kinds (find-all.ts). */
export async function recallNode(
  state: typeof StateAnnotation.State, scope?: AgentScope | null,
  llm?: BaseChatModel, emit: (s: AgentStep) => void = () => {}, config?: RunnableConfig,
) {
  if (!state.plan) throw new Error("Plan is required");
  if (!llm) throw new Error("Recall needs the model");
  // A follow-up on the same emails ("group it by month too", "as a line chart"): no new search — count the ones found.
  const prev = state.previous;
  if (state.plan.same_emails_as_before && prev?.mailIds.length) {
    console.log(`[LangGraph] ▶ Recall: follow-up on the previous answer's ${prev.mailIds.length} emails — no new search`);
    const step: AgentStep = { type: "intent", label: "Using the emails from the previous answer", detail: `${prev.mailIds.length} emails, no new search` };
    emit(step);
    return { mailIds: prev.mailIds, agentSteps: [step], findNote: prev.findNote, valueWords: prev.valueWords };
  }
  console.log(`[LangGraph] ▶ Recall: search terms ${JSON.stringify(state.plan.search_terms)}`);
  const args = { plan: state.plan, question: state.question, scope: requireScope(scope) };
  const found = await span("findInAllMail", () => findInAllMail(llm, args, emit, config));
  console.log(`[LangGraph]   Search kept ${found.mailIds.length} emails`);
  return { mailIds: found.mailIds, agentSteps: found.steps, findNote: found.note ?? "", valueWords: found.valueWords ?? [] };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The bucket a mail's own date falls in, named after what the dimension asks for ("month" → "May 2025"). */
function dateBucket(iso: string, label: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const k = label.toLowerCase();
  if (k.includes("year")) return String(d.getFullYear());
  if (/\b(day|date)\b/.test(k)) return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

const yyyymmdd = (iso: string): number | null => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
};

export async function branchNode(state: typeof StateAnnotation.State, llm: BaseChatModel, emit: (s: AgentStep) => void, config?: RunnableConfig, scope?: AgentScope | null) {
  if (!state.plan) throw new Error("Plan is required");
  const plan = state.plan;
  const mailboxId = requireScope(scope).mailboxId;

  // Deterministic date-range pre-filter, applied here (not left to a model) so an explicit year in the plan's
  // filters is guaranteed-correct whatever recall returned (body hits and whole kinds are not date-bounded). A mail with no recorded date is
  // let through rather than dropped — missing metadata shouldn't silently destroy a result.
  let mailIds = state.mailIds;
  const { year_from, year_to } = plan.filters;
  if (year_from || year_to) {
    const dates = inboxPieDb.getMailDates(mailIds);
    const before = mailIds.length;
    mailIds = mailIds.filter((id) => {
      const iso = dates[id];
      if (!iso) return true;
      const year = new Date(iso).getFullYear();
      if (year_from && year < year_from) return false;
      if (year_to && year > year_to) return false;
      return true;
    });
    console.log(`[LangGraph]   Date filter [${year_from ?? "any"}, ${year_to ?? "any"}]: ${before} → ${mailIds.length} mails`);
  }

  const reduceKeys = plan.reduce_keys;
  console.log(`[LangGraph] ▶ Branch: group by ${reduceKeys.map((rk) => rk.key).join(" + ")}, measure=${JSON.stringify(plan.measure)}`);

  // What has to be pulled out of each mail's own text. A DATE dimension (or measure) is the mail's own date —
  // known exactly, so it is never extracted.
  const amountField = typeof plan.measure === "object" && plan.measure.sum_type === "AMOUNT" ? plan.measure.sum : null;
  const dimensions = reduceKeys.map((rk) => ({ rk, extract: rk.type !== "DATE" }));
  const extractCtx: ExtractCtx = {
    mailboxId, question: state.question, llm, config,
    progress: (detail) => emit({ type: "intent", label: "Reading emails", detail }),
    hints: state.valueWords?.length ? state.valueWords : plan.value_hints,
  };

  const steps: AgentStep[] = [];
  const fieldValues = new Map<string, Map<string, string>>();   // raw field label → mail id → value
  for (const label of [...dimensions.filter((d) => d.extract).map((d) => d.rk.key), ...(amountField ? [amountField] : [])]) {
    if (fieldValues.has(label)) continue;
    const r = await span("extractField", () => extractField(extractCtx, label, mailIds), { "field": label, "mails": mailIds.length });
    fieldValues.set(label, r.values);
    console.log(`[LangGraph]   "${label}": ${r.values.size} of ${mailIds.length} emails (cache ${r.cached}, model ${r.byModel}, not read ${r.unread})`);
    steps.push({
      type: "intent",
      label: `Read "${label}"`,
      detail: `${r.values.size} of ${mailIds.length} emails — ${r.cached} remembered, ${r.byModel} read by the model` +
        (r.unread ? `; ${r.unread} were not read (no text, over the per-question limit, or the model call failed)` : ""),
    });
  }

  const dates = inboxPieDb.getMailDates(mailIds);
  const partials: Aggregate = {};
  const sources: Record<string, Array<{ id: string; value?: string }>> = {};
  for (const id of mailIds) {
    const parts: string[] = [];
    for (const { rk, extract } of dimensions) {
      const v = extract ? fieldValues.get(rk.key)?.get(id) : dates[id] ? dateBucket(dates[id]!, rk.key) : null;
      if (!v) break;
      parts.push(v);
    }
    if (parts.length < dimensions.length) continue;

    let value = 0;
    if (typeof plan.measure === "object") {
      if (plan.measure.sum_type === "DATE") value = (dates[id] ? yyyymmdd(dates[id]!) : null) ?? NaN;
      else {
        const m = fieldValues.get(plan.measure.sum)?.get(id)?.match(/[\d,]+(?:\.\d+)?/);
        value = m ? parseFloat(m[0].replace(/,/g, "")) : NaN;
      }
      if (Number.isNaN(value)) continue;
    }
    const key = parts.join(REDUCE_KEY_JOINER);
    accumulate(partials, key, value);
    const read = amountField ? fieldValues.get(amountField)?.get(id) : undefined;
    (sources[key] ??= []).push(read ? { id, value: read } : { id });
  }

  console.log(`[LangGraph]   aggregated: ${Object.keys(partials).length} distinct groups`);
  steps.push({ type: "intent", label: "Aggregated", detail: `${Object.keys(partials).length} groups` });
  return { partials, sources, considered: mailIds.length, agentSteps: steps };
}

async function reduceNode(state: typeof StateAnnotation.State) {
  if (!state.plan) throw new Error("Plan is required");
  const plan = state.plan;

  // Sort by whichever value the plan actually measured, derived via pickValue() — sorting
  // by raw `.sum` when the op is "highest"/"mean" compared against the wrong field,
  // producing an arbitrary/unsorted "top 20" instead of the true ranking. "lowest" sorts
  // ascending (smallest first) since that's what "lowest" means; everything else descending.
  const ascending = typeof plan.measure === "object" && plan.measure.op === "lowest";
  console.log(`[LangGraph] ▶ Reduce: sorting ${Object.keys(state.partials).length} groups ${ascending ? "ascending" : "descending"}`);

  const sorted = Object.entries(state.partials)
    .sort((a, b) => ascending ? pickValue(a[1], plan) - pickValue(b[1], plan) : pickValue(b[1], plan) - pickValue(a[1], plan));

  // A time dimension is a series: keep the latest 24 periods, in time order (a line chart of the "top 20 months by
  // count", in count order, is unreadable). Anything else: the top 20 by value.
  const timeSeries = plan.reduce_keys[0]?.type === "DATE";
  const periodTime = (key: string) => Date.parse(key.split(REDUCE_KEY_JOINER)[0] ?? "") || 0;
  const topN = timeSeries
    ? sorted.sort((a, b) => periodTime(a[0]) - periodTime(b[0])).slice(-24)
    : sorted.slice(0, 20);
  const finalTable = Object.fromEntries(topN);
  const sources = Object.fromEntries(topN.map(([key]) => [key, state.sources?.[key] ?? []]));

  console.log(`[LangGraph]   top 20: ${Object.keys(finalTable).length} groups`);
  const topLabels = Object.keys(finalTable).slice(0, 5).join(", ");
  console.log(`[LangGraph]   top groups: [${topLabels}${Object.keys(finalTable).length > 5 ? ", ..." : ""}]`);

  return {
    partials: finalTable,
    sources,
    agentSteps: [
      { type: "intent", label: "Finalized results", detail: `${Object.keys(finalTable).length} groups` },
    ],
  };
}

// pickValue() returns the raw sortable number a DATE measure needs internally
// (YYYYMMDD int, so Math.max/Math.min work) — this wraps it with the code-side
// formatting step for anything user-facing (the summarizer's table and the final rows),
// same principle as the rest of this pipeline: the LLM never touches this conversion.
function displayMeasureValue(agg: PartialAgg, plan: Plan): number | string {
  if (plan.measure === "count") return agg.count;
  const raw = pickValue(agg, plan);
  return plan.measure.sum_type === "DATE" ? formatYYYYMMDD(raw) : raw;
}

/**
 * The numbers an answer can state, computed in code: how many emails were counted (and looked at), how many groups,
 * the total where adding up makes sense, and the largest and smallest groups. `sentence` is the plain answer the
 * code writes itself when the model's wording can't be trusted.
 */
export function summaryFacts(
  plan: Plan, table: Record<string, number | string>, sources: Record<string, Array<unknown>>, considered?: number,
): { block: string; numbers: number[]; sentence: string } {
  const counted = Object.values(sources).reduce((n, list) => n + list.length, 0);
  const entries = Object.entries(table);
  const numeric = entries.filter((e): e is [string, number] => typeof e[1] === "number");
  const additive = plan.measure === "count" || plan.measure.op === "sum";
  const total = additive ? Math.round(numeric.reduce((t, [, v]) => t + v, 0) * 100) / 100 : undefined;
  const ranked = [...numeric].sort((a, b) => b[1] - a[1]);
  const top = ranked[0], low = ranked[ranked.length - 1];
  const what = plan.measure === "count" ? "emails" : plan.measure.sum;
  const lines = [
    `- emails counted in this table: ${counted}${considered != null && considered !== counted ? ` (of ${considered} looked at)` : ""}`,
    `- groups in the table: ${entries.length}`,
    ...(total != null ? [`- total across all groups: ${total}`] : []),
    ...(top ? [`- largest group: ${top[0].split(REDUCE_KEY_JOINER).join(" · ")} = ${top[1]}`] : []),
    ...(low && low !== top ? [`- smallest group: ${low[0].split(REDUCE_KEY_JOINER).join(" · ")} = ${low[1]}`] : []),
  ];
  const label = (e: [string, number | string]) => `${e[0].split(REDUCE_KEY_JOINER).join(" · ")} (${e[1]})`;
  const sentence = !entries.length
    ? "No matching emails were found, so there is nothing to show."
    : `Counted ${counted} email${counted === 1 ? "" : "s"} in ${entries.length} group${entries.length === 1 ? "" : "s"}` +
      (total != null && plan.measure !== "count" ? `; total ${what}: ${total}` : "") +
      `. ${ranked.length ? `Largest: ${ranked.slice(0, 3).map(label).join(", ")}.` : entries.slice(0, 3).map(label).join(", ") + "."}`;
  return { block: lines.join("\n"), numbers: [counted, considered ?? counted, entries.length, ...(total != null ? [total] : [])], sentence };
}

export async function summarizerNode(state: typeof StateAnnotation.State, llm: BaseChatModel, emit: (s: AgentStep) => void, config?: RunnableConfig, personaBlock = "", scope?: AgentScope | null) {
  if (!state.plan) throw new Error("Plan required");

  console.log(`[LangGraph] ▶ Summarizer: composing answer for ${Object.keys(state.partials).length} groups, chart_type="${state.plan.chart_type}"`);

  emit({ type: "result", label: "Composing answer" });

  // Send the summarizer only the single value that actually matters per group, correctly
  // formatted (e.g. a readable date, not a raw YYYYMMDD int) — not the whole internal
  // PartialAgg shape (count/sum/max/min), which would be misleading for ops that don't
  // use every field.
  const summaryTable: Record<string, number | string> = {};
  for (const [key, agg] of Object.entries(state.partials)) {
    summaryTable[key] = displayMeasureValue(agg, state.plan);
  }
  // Every number the answer may state is worked out here, in code — the model only puts them into words.
  const facts = summaryFacts(state.plan, summaryTable, state.sources ?? {}, state.considered);
  const prompt = SUMMARIZER_PROMPT(state.plan, personaBlock, (scope ? buildSummarizerScopeNote(scope) : "") + (state.findNote ? `${state.findNote}\n` : ""), facts.block)
    .replace("{FINAL_TABLE_JSON}", JSON.stringify(summaryTable, null, 2));

  console.log(`[LangGraph]   prompt length: ${prompt.length} chars`);
  console.log(`[LangGraph]   invoking LLM for final prose...`);
  devLogPrompt("summarizer", prompt);

  // The numbers it may use: the table, the facts, and whatever the question and notes already say.
  const allowed = [...Object.keys(summaryTable), ...Object.values(summaryTable), ...facts.numbers, state.question, state.findNote ?? ""];
  const ask = async (messages: BaseMessage[]): Promise<{ answer_text?: string }> => {
    const response = await llm.invoke(messages, config);
    const text = typeof response.content === "string" ? response.content : String(response.content);
    devLogResponse("summarizer", text);
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("Summarizer did not return valid JSON");
    return JSON.parse(jsonMatch[0]);
  };
  const first = [new HumanMessage(prompt)];
  const parsed = await ask(first);
  let made = unsupportedNumbers(String(parsed.answer_text ?? ""), allowed);
  if (made.length) {
    // Said a number nobody computed: one chance to rewrite it, then the code writes the sentence itself.
    console.warn(`[LangGraph]   summarizer stated numbers not in the table: ${made.join(", ")} — asking again`);
    const retry = await ask([...first, new AIMessage(JSON.stringify(parsed)), new HumanMessage(
      `Your answer_text states ${made.map((n) => `"${n}"`).join(", ")}, which ${made.length === 1 ? "is" : "are"} not in the table or the facts. ` +
      "Rewrite it using only numbers that appear there, exactly as written — do not add, subtract, average or estimate. Output JSON only.")]).catch(() => ({} as { answer_text?: string }));
    made = unsupportedNumbers(String(retry.answer_text ?? ""), allowed);
    parsed.answer_text = retry.answer_text && !made.length ? retry.answer_text : facts.sentence;
    if (made.length || !retry.answer_text) console.warn(`[LangGraph]   still unsupported (${made.join(", ")}) — using the code-written answer`);
  }
  console.log(`[LangGraph]   ✓ parsed answer: "${parsed.answer_text?.substring(0, 80)}..."`);

  // Split the (possibly composite, " · "-joined) group key back into one column per
  // reduce_keys dimension — a single key just yields one part, unchanged from before.
  const plan = state.plan;
  const reduceKeys = plan.reduce_keys;
  const rows = Object.entries(state.partials).map(([key, agg]) => {
    const parts = key.split(REDUCE_KEY_JOINER);
    const row: Record<string, unknown> = {};
    reduceKeys.forEach((rk, i) => { row[rk.key] = parts[i] ?? key; });
    // Expose ONLY the field the plan actually measured, derived via displayMeasureValue().
    // Including multiple numeric columns unconditionally made every chart type (bar/pie/
    // line all pick the first numeric column they find) show the wrong one.
    if (plan.measure === "count") {
      row.count = agg.count;
    } else {
      const label = plan.measure.op === "sum" ? plan.measure.sum : `${plan.measure.op} of ${plan.measure.sum}`;
      row[label || "value"] = displayMeasureValue(agg, plan);
    }
    return row;
  });

  const answer: AgentResponse = {
    intent: state.plan.task_summary,
    response_type: state.plan.chart_type,
    answer_text: parsed.answer_text || "",
    rows,
    // What each node did (search words, kinds picked, emails read) — shown in the Thinking panel.
    agentSteps: state.agentSteps,
    sources: {
      kind: "counted",
      considered: state.considered,
      items: Object.entries(state.sources ?? {}).flatMap(([key, list]) => list.map((s) => ({ ...s, group: key.split(REDUCE_KEY_JOINER).join(" · ") }))),
    },
  };

  console.log(`[LangGraph] ✓ Pipeline complete: ${rows.length} rows, chart="${answer.response_type}"`);

  return { answer };
}

// ── Build graph ────────────────────────────────────────────────────────────

export function buildDeepAggregateGraph(llm: BaseChatModel, emit: (s: AgentStep) => void, personaBlock = "", scope?: AgentScope | null) {
  const graph = new StateGraph(StateAnnotation) as any;

  // Simple linear flow: planner → recall → branch → reduce → summarizer
  // Each node forwards the incoming RunnableConfig into its own LLM calls so a single
  // callback (e.g. the Langfuse handler passed into the outer .invoke()) sees the whole
  // run as one trace instead of disconnected per-node traces.
  graph.addNode("planner", async (state: typeof StateAnnotation.State, config: RunnableConfig) => span("node.planner", () => plannerNode(state, llm, emit, config, scope)));
  graph.addNode("recall", async (state: typeof StateAnnotation.State, config: RunnableConfig) => span("node.recall", () => recallNode(state, scope, llm, emit, config)));
  graph.addNode("branch", async (state: typeof StateAnnotation.State, config: RunnableConfig) => span("node.branch", () => branchNode(state, llm, emit, config, scope)));
  graph.addNode("reduce", async (state: typeof StateAnnotation.State) => span("node.reduce", () => reduceNode(state)));
  graph.addNode("summarizer", async (state: typeof StateAnnotation.State, config: RunnableConfig) => span("node.summarizer", () => summarizerNode(state, llm, emit, config, personaBlock, scope)));

  // Straight chain
  graph.addEdge(START, "planner");
  graph.addEdge("planner", "recall");
  graph.addEdge("recall", "branch");
  graph.addEdge("branch", "reduce");
  graph.addEdge("reduce", "summarizer");
  graph.addEdge("summarizer", END);

  return graph.compile();
}
