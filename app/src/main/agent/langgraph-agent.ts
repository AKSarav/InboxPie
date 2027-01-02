/**
 * Agentic semantic email assistant
 *
 * Every question is tried against the deep-aggregate pipeline in deep-aggregate/graph.ts
 * first — it reads each matching email's own text with code (agent/extract/) and counts in
 * code, rather than an LLM reading raw search snippets, so it's higher quality even for a
 * plain-text answer, not just charts. The Planner inside that pipeline (not a keyword list) decides
 * whether a question actually fits a group-by/count/sum/rank shape; if not (or the
 * pipeline fails for any other reason), the question falls through to a ReAct agent with:
 *   semantic_search  — finds mail across the whole account by subject/sender/domain and body words (all-mail-tools.ts)
 *   aggregate_stats  — counts / rankings from the account's metadata
 *   final_answer     — structured response (chart/table/widget), ends the loop
 *
 * The LLM decides whether results are relevant and whether to retry with
 * different terms. No code-side keyword matching.
 */

import { createReactAgent } from "@langchain/langgraph/prebuilt";
import { MemorySaver } from "@langchain/langgraph";
import { tool } from "@langchain/core/tools";
import { HumanMessage, AIMessage, type BaseMessage } from "@langchain/core/messages";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";

import { createLLM, loadOllamaThinkingModels, type ModelConn } from "./llm-providers";
import type { AgentResponse, AgentStep } from "./nlp-agent";
import { devLog, devLogTool, devLogResponse } from "./dev-telemetry";
import { REACT_RECURSION_LIMIT as RECURSION_LIMIT, DEEP_AGGREGATE_CACHE_MAX } from "./constants";
import { makeLangfuseHandler, flushLangfuse } from "./langfuse-telemetry";
import { buildPersonaBlock, personaCacheKey } from "./agent-store";
import { type AgentScope, buildScopeBlock } from "./scope";
import { buildRecentContextBlock } from "./deep-aggregate/prompts";
import { makeAllMailSearch, makeAllMailStats, allMailProfileBlock } from "./all-mail-tools";
import { makeAnalyticsTools, type ReviewSelection } from "./analytics-tools";
import type { AgentDef } from "../../../shared/message-record";
import { unsupportedNumbers } from "./number-check";

function ts(start?: number): string {
  const now = new Date();
  const hh  = String(now.getHours()).padStart(2, "0");
  const mm  = String(now.getMinutes()).padStart(2, "0");
  const ss  = String(now.getSeconds()).padStart(2, "0");
  const ms  = String(now.getMilliseconds()).padStart(3, "0");
  const abs = `[${hh}:${mm}:${ss}.${ms}]`;
  return start != null ? `${abs} [+${Date.now() - start}ms]` : abs;
}

function extractOutput(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const content = (raw as Record<string, unknown>).content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content.map((c: unknown) => {
        if (typeof c === "string") return c;
        if (c && typeof c === "object") return (c as Record<string, unknown>).text ?? JSON.stringify(c);
        return String(c);
      }).join("");
    }
    return JSON.stringify(raw);
  }
  return String(raw ?? "");
}

function dateContext(): string {
  const now = new Date();
  const y   = now.getFullYear();
  return [
    `TODAY: ${now.toISOString().slice(0, 10)}`,
    `"This year" = year ${y}`,
    `"Last year" = year ${y - 1}`,
  ].join("\n");
}

// ── final_answer ─────────────────────────────────────────────────────────────

// ── Tool 3: final_answer ───────────────────────────────────────────────────────

const finalAnswer = tool(
  async (args) => JSON.stringify(args),
  {
    name:        "final_answer",
    description: "Output the final structured response. Always call this after semantic_search or aggregate_stats — never reply as plain text.",
    schema: z.object({
      intent:          z.string(),
      response_type:   z.enum(["text", "stat_card", "bar_chart", "pie_chart", "line_chart", "data_table", "html_widget"]),
      answer_text:     z.string().describe("1-3 sentence plain-English summary of the answer."),
      rows:            z.array(z.record(z.string(), z.unknown())).optional().describe("One object per data point. NUMERIC values must be plain numbers — NO currency symbols, NO commas (use 345120 not '₹3,45,120'). For bar_chart/pie_chart/line_chart: each row needs exactly one string label field and one numeric value field, e.g. [{\"month\":\"January\",\"amount\":56006}]. For data_table: one row per email."),
      widget_html:     z.string().optional().describe("Only when response_type='html_widget'. A self-contained HTML fragment (see HTML WIDGETS rules)."),
      data_limitation: z.string().optional().describe("If results are incomplete, explain why and what the user can do."),
    }),
  },
);

// ── System prompt ─────────────────────────────────────────────────────────────

function buildSystemPrompt(): string {
  const modeInstructions = `OUTPUT MODE: DEEP (visual report)
- Search for emails (and/or aggregate_stats for rankings), then call final_answer with the right response_type.
- PREFER visual chart types over plain tables whenever the user asks for a chart/graph/visualization.
- Choose response_type based on what the user asked:
    bar_chart   → monthly breakdowns, comparisons, rankings by amount or count
    pie_chart   → distribution/share across categories (e.g. "how is my spending split")
    line_chart  → trends over time (e.g. "show my investments over the months")
    data_table  → plain email list or when no chart type fits
    stat_card   → single headline number (e.g. "total invested this year")
    html_widget → rich custom layout combining KPI + table + prose
    text        → short explanations or error messages only
- If the first search results look off-topic, retry with different or broader terms before calling final_answer.
- Always include rows[] with the supporting email data.`;

  const widgetsSection = `
HTML WIDGETS (response_type="html_widget"):
- Put your visual answer in "widget_html": a SELF-CONTAINED HTML fragment rendered in an isolated sandbox that ALREADY provides padding, fonts, theme colours and table styling.
- USE THE HOST CLASSES instead of inline font-sizes:
    class="eyebrow"  → small uppercase label (e.g. "ETMoney · 2026")
    class="kpi"      → the one headline number (e.g. "₹5,40,000 total") — ONE per widget
    plain <h3>, <p>, <ul>, <table> for everything else.
- ALLOWED: a single root <div>, semantic markup (h2/h3, p, ul/li, table, span), light inline style for colour only (use var(--w-*) tokens).
- FORBIDDEN: <html>/<head>/<body> tags, <script>, event handlers, fixed widths, external resources (no CDN, no <img src=http>).
- Colours: var(--w-fg) text, var(--w-muted) secondary, var(--w-accent) accent, var(--w-border).
- Always ALSO set answer_text to a 1-3 sentence plain summary, and include rows[] with the emails.
- Example:
  <div>
    <div class="eyebrow">ETMoney investments · 2026</div>
    <div class="kpi">₹5,40,000 total</div>
    <table>
      <tr><th>Date</th><th>Fund</th><th>Amount</th></tr>
      <tr><td>2026-01-15</td><td>Northwind Flexi Cap</td><td>₹50,000</td></tr>
    </table>
  </div>
`;

  return `You are InboxPie, a private on-device email AI assistant that searches all of this account's mail.

${dateContext()}

${modeInstructions}

TOOLS:
- semantic_search    → find emails by words in their subject, sender, domain or body; rows with relevance "found by meaning" come from Deep search (emails the user picked) and matched by meaning, not by words
- aggregate_stats    → counts, rankings, totals; volume by year/month; size buckets and largest emails
- cleanup_candidates → never-opened senders, unread backlog by sender and age, unread mailing lists, largest senders
- recurring_senders  → senders on a regular rhythm, with how much of their mail is read
- daily_digest       → today's or yesterday's mail: priority, new senders, everyone else; optional trend
- reply_status       → per conversation: not replied / you replied last (with a snippet of that reply) / they wrote again
- select_for_review  → put a group of emails up for review (never moves or deletes anything); whole analytics groups in one call via its sender-level criteria
- final_answer       → output the final structured response

QUESTIONS ABOUT THE MAILBOX ITSELF (answer from the analytics tools — never by searching and reading emails):
- mail volume over the years → aggregate_stats by_year; over months → by_month (year_from / year_to); the last N days
  against the N before → daily_digest with trend_days (7–90)
- who / which domains send the most → aggregate_stats top_senders / top_domains; sizes, big emails → by_size
- recurring senders, newsletters, read rates → recurring_senders; clutter, never-opened, unread backlog → cleanup_candidates
Show a series over time as a bar_chart with one row per period, taken exactly from the tool.

QUESTIONS ABOUT REPLYING ("invites I haven't replied to", "who is waiting on me", "did I get back to …"):
call reply_status with words the emails would carry (or after semantic_search, with no query). Answer as a data_table,
one row per conversation: who, subject, received date, and status — "Not replied", "Holding reply — still open" (with
what you said and when), "Waiting on them" or "Done". Judge a "You replied last" row only from its my_last_reply.

NUMBERS: every number you state must come from a tool result above, exactly. Never add up, average or estimate.

READING EMAIL CONTENT:
- The top semantic_search results include a "content" field: a short excerpt of the email body.
- When "content" is present, READ IT and state the SPECIFIC fact/value the user asked for
  (an amount, a date, an order number) in answer_text — do not just say you found results.
  If you searched and got content back, you have enough to answer; do not skip final_answer.
- When "content" is ABSENT, summarise what subjects/senders tell you — never invent body details.
- Be comprehensive: synthesise across results (totals, ranges, patterns) — do not just list emails.
- Never treat raw search results as the answer by themselves — always extract/state what
  was actually asked, then call final_answer with that.
${widgetsSection}
METADATA PRE-FILTERING:
- domain: USE SPARINGLY. Only set when you are CERTAIN of the exact domain. Financial statements often come from third-party senders (registrars, processors) not the brand's main domain. When in doubt, leave unset. If a domain-filtered search returns off-topic results, retry without domain.
- sender_email: use only when the user gives an exact email address.
- year_from / year_to: extract from time expressions.
    "last year"    → year_from=${new Date().getFullYear() - 1}, year_to=${new Date().getFullYear() - 1}
    "this year"    → year_from=${new Date().getFullYear()}, year_to=${new Date().getFullYear()}
    "last 2 years" → year_from=${new Date().getFullYear() - 2}, year_to=${new Date().getFullYear()}

WORKFLOW FOR TOPIC QUERIES (investments, receipts, bookings, etc.):
1. semantic_search — use the words such emails carry (brand, service, kind of notice), add year/domain filters when clearly stated in the question. For a specific named brand/service/value (e.g. "KestTag", "Northwind", "Northgate"), ALSO set "keyword" to that exact term.
2. Read the results. If they look off-topic (wrong category of emails returned), try one more semantic_search with broader or rephrased terms
3. Call final_answer with the best response_type

WORKFLOW FOR COUNT/RANKING QUERIES (top senders, who emails me most, overview):
1. aggregate_stats
2. Call final_answer

WORKFLOW FOR FOLLOW-UP / REFORMAT REQUESTS:
- If the user is asking you to reformat, relabel, re-chart, re-sort, or filter data from EARLIER IN THIS CONVERSATION (visible above, in your own previous tool results) rather than asking about a new topic, reuse that data directly — copy the relevant rows into your response — instead of calling semantic_search/aggregate_stats again.
- Only search again if the user is asking about something new, or explicitly asks you to search again.

RULES:
- Maximum 2 semantic_search calls per turn
- NEVER re-search for a pure reformat/rechart request. Phrases like "for this", "same
  data", "recreate as a [X] chart", "make that a table instead" refer to your own PREVIOUS
  tool results in this conversation — reuse those rows verbatim in final_answer with only
  response_type/answer_text changed. Calling semantic_search again here throws away the
  exact data the user is asking you to redisplay, and a fresh search is not guaranteed to
  return the same emails, so the new chart will not match the one the user is reacting to.
- ALWAYS end with final_answer
- Never leave the user without an answer — if search finds nothing useful, say so and suggest what to try

JSON FORMAT (CRITICAL):
- Use ONLY standard ASCII double-quote " (U+0022) in all tool call arguments
- NEVER use Unicode typographic or curly quote characters: " " ' ' or any variants
- Malformed JSON causes a hard failure — no recovery is possible`;
}

// ── Agent runner ──────────────────────────────────────────────────────────────

type AgentEventFn = (ev: { action: string; tool?: string; label?: string; detail?: string; elapsed?: number; text?: string }) => void;

// Persists the FULL conversation graph state — including real tool-call outputs,
// not just text — across chat turns. Module-level because each new chat message
// is a fresh call to runAppleMailAgent; without this the agent has no memory of
// its own previous searches, only whatever plain text survives in conversationHistory.
const _checkpointer = new MemorySaver();

// One LangGraph thread per chat SESSION (thread_id = the session id): sessions of any account can be open and
// resumed side by side, and a session never sees another's tool outputs. The checkpointer is RAM only; the saved
// transcript (inboxpie.db `chat_messages`) is the source of truth, so a thread LangGraph no longer remembers
// (a session restored from the sidebar, or the app restarted) is re-seeded from the transcript's last turns.

/** The messages to start a thread with: nothing when LangGraph already has it, else the last turns of the transcript as text. */
/**
 * What the model sees of a long thread: the whole current turn (from the latest question), plus earlier turns — whole,
 * newest first — while the total stays within `max`. Cut only at a question: a plain `slice(-n)` can start the window
 * on a tool result whose tool call was cut off, which the API rejects ("role 'tool' must be a response to a
 * preceding message with 'tool_calls'"), and a long turn could even lose its own question.
 */
export function windowForModel(messages: BaseMessage[], max = 24): BaseMessage[] {
  const questions = messages.flatMap((m, i) => (m._getType() === "human" ? [i] : []));
  if (!questions.length) return messages;
  let start = questions[questions.length - 1]!;
  for (let k = questions.length - 2; k >= 0 && messages.length - questions[k]! <= max; k--) start = questions[k]!;
  return messages.slice(start);
}

export function seedForThread(history: Array<{ role: string; content: string }>, threadExists: boolean): BaseMessage[] {
  if (threadExists || !history.length) return [];
  return history.slice(-8).map((m) => (m.role === "user" ? new HumanMessage(m.content) : new AIMessage(m.content)));
}

/** Drop a session's LangGraph memory (the session was deleted, or a failed attempt left it half-written). */
export async function forgetThread(threadId: string): Promise<void> {
  try { await _checkpointer.deleteThread(threadId); } catch { /* nothing remembered */ }
}

// ── Deep aggregation pipeline helpers ─────────────────────────────────────────

// For a fixed model, account mail and conversation, the same question is a pure function of its input; asking it again
// would re-run the whole pipeline (planner, search loop, reads, summarizer) for an answer already known. The cache key
// carries the scope key — a fingerprint of the account's mail ids — so new or removed mail just misses.
const _deepAggregateCache = new Map<string, AgentResponse>();

// The persona changes the Summarizer's wording, so it is part of the cache identity.
function deepAggregateCacheKey(userMessage: string, provider: string, model: string, personaKey = "", scopeKey = "", historyKey = ""): string {
  return `${provider}::${model}::${personaKey}::${scopeKey}::${historyKey}::${userMessage.trim().toLowerCase()}`;
}

/**
 * Fingerprint of the context the planner was shown, so a follow-up is cached per conversation.
 *
 * Without it, "what about last year?" means whatever the previous turn was about — and two chats asking
 * it would hit the same cache entry and be served each other's answer. Keyed on the block the planner
 * actually sees, so a turn that adds no context (a fresh chat) keeps the old, history-free key.
 */
function historyCacheKey(history: Array<{ role: string; content: string }>): string {
  const block = buildRecentContextBlock(history);
  return block ? createHash("sha1").update(block).digest("hex").slice(0, 12) : "";
}

// Per chat (LangGraph thread): the emails the last counted answer used, so a follow-up that regroups or re-charts them
// skips the search (graph.ts recallNode). Tied to the scope key: new or removed mail starts afresh. Memory only.
const _lastRuns = new Map<string, { scopeKey: string; run: import("./deep-aggregate/graph").PreviousRun }>();
const LAST_RUNS_MAX = 50;

async function runDeepAggregationPipeline(
  userMessage: string,
  llm: any,
  emit: (label: string, detail?: string, tool?: string) => void,
  signal?: AbortSignal,
  provider = "unknown",
  model = "unknown",
  personaBlock = "",
  scope?: AgentScope | null,
  history: Array<{ role: string; content: string }> = [],
  threadId = "",
): Promise<AgentResponse> {
  console.log(`[SmartSearch] ▶▶▶ DEEP AGGREGATION PIPELINE invoked for: "${userMessage.substring(0, 100)}..."`);
  const { buildDeepAggregateGraph } = await import("./deep-aggregate/graph");

  const stepEmitter = (step: AgentStep) => {
    emit(step.label, step.detail, step.type);
  };

  console.log(`[SmartSearch]   Building LangGraph StateGraph...`);
  // `scope` is passed straight through, NOT as `scope ?? undefined`: rollup rewrote that argument to a
  // literal `void 0` in the bundle while keeping the parameter, so every tag-scoped question silently
  // became an unfiltered one. esbuild alone compiles it correctly, so it only shows up in a real build.
  const graph = buildDeepAggregateGraph(llm, stepEmitter, personaBlock, scope);

  const langfuseHandler = await makeLangfuseHandler(["deep-aggregate"], { provider, model, question: userMessage });

  console.log(`[SmartSearch]   Invoking graph with question...`);
  const result = await graph.invoke(
    { question: userMessage, history, plan: null, mailIds: [], partials: {}, sources: {}, considered: 0, findNote: "", valueWords: [], agentSteps: [], answer: null,
      previous: (() => { const l = _lastRuns.get(threadId); return l && l.scopeKey === (scope?.key ?? "") ? l.run : null; })() },
    { signal, callbacks: langfuseHandler ? [langfuseHandler] : [] }
  );
  if (threadId && result.mailIds?.length) {
    _lastRuns.delete(threadId);
    _lastRuns.set(threadId, { scopeKey: scope?.key ?? "", run: { mailIds: result.mailIds, findNote: result.findNote ?? "", valueWords: result.valueWords ?? [] } });
    if (_lastRuns.size > LAST_RUNS_MAX) _lastRuns.delete(_lastRuns.keys().next().value!);
  }
  if (langfuseHandler) await flushLangfuse();

  console.log(`[SmartSearch] ▶▶▶ PIPELINE COMPLETE`);
  return result.answer || {
    intent: "aggregation",
    response_type: "data_table",
    answer_text: "Unable to complete aggregation",
  };
}

export async function runAppleMailAgent(
  userMessage: string,
  conversationHistory: Array<{ role: string; content: string }>,
  model: string,
  onEvent?: AgentEventFn,
  signal?: AbortSignal,
  _retried = false,
  provider = "ollama",
  apiKey?: string,
  /** Active Agent Hub persona, if the user picked one with `/agent` in AgentChat. */
  persona?: AgentDef | null,
  /** The active account: every search is pinned to its mail. */
  scope?: AgentScope | null,
  /** The chat session (LangGraph thread) this question belongs to. Omitted = a one-off question with a fresh thread. */
  threadId: string = randomUUID(),
  /** Base URL (OpenAI-compatible) and the model's probed request options. */
  conn?: ModelConn | null,
): Promise<AgentResponse> {
  const queryStart     = Date.now();
  const log  = (...args: unknown[]) => console.log(ts(queryStart), ...args);
  devLog("agent", `question (provider=${provider}, model=${model}):`, userMessage);
  const emit = (tool: string, label: string, detail?: string, elapsed?: number) => {
    log(`[SmartSearch] ${label}${detail ? ` — ${detail}` : ""}${elapsed != null ? ` (${elapsed}ms)` : ""}`);
    onEvent?.({ action: "agentStep", tool, label, detail, elapsed });
  };

  log(`[SmartSearch] ▶ Query: "${userMessage}" | model=${model}${persona ? ` | agent=${persona.name}` : ""}`);
  const personaBlock = persona ? buildPersonaBlock(persona) : "";
  if (persona) emit("intent", "Agent", persona.name);
  const scopeBlock = scope ? buildScopeBlock(scope) : "";
  if (scope) {
    // No mail scanned for this account yet → answer directly, no model call.
    if (scope.ids.size === 0) return { intent: "general", response_type: "text", answer_text: "This account has no emails yet — sync it first, then ask again." };
    emit("intent", "Scope", `all mail in this account · ${scope.ids.size} email${scope.ids.size === 1 ? "" : "s"}`);
  }

  if (provider === "ollama") { try { await loadOllamaThinkingModels(); } catch { /* offline */ } }
  const llm = createLLM(provider, model, apiKey, conn);

  // Always try the deep-aggregate pipeline first — it's higher quality than the
  // ReAct loop's raw-snippet reading even for single-answer (non-chart) questions,
  // since every value is read from each email and counted in code rather than an LLM
  // eyeballing search result text. The Planner itself (not a keyword list) decides
  // whether the question even fits a group-by/count/sum/rank shape — see
  // `fits_aggregation` in prompts.ts — and throws NotAggregationError if not, which
  // falls through to the ReAct pipeline below exactly like any other pipeline failure.
  // Two OpenAI-compatible endpoints can serve the same model name; their answers are not the same answer.
  const cacheKey = deepAggregateCacheKey(userMessage, conn?.baseUrl ? `${provider}@${conn.baseUrl}` : provider, model, personaCacheKey(persona), scope?.key ?? "", historyCacheKey(conversationHistory));
  // A tools agent (/cleanup, /today, /unsubscribe) works from the analytics tools, not the counting planner.
  const toolsAgent = persona?.pipeline === "tools";
  const cached = toolsAgent ? undefined : _deepAggregateCache.get(cacheKey);
  if (cached) {
    log(`[SmartSearch] ▶ Deep aggregation cache HIT — skipping re-run, no new LLM calls`);
    emit("aggregation", "Using cached result", "same question, mail unchanged");
    return cached;
  }
  if (!toolsAgent) try {
    const response = await runDeepAggregationPipeline(userMessage, llm, (label, detail, tool = "aggregation") => {
      emit(tool, label, detail);
    }, signal, provider, model, personaBlock, scope, conversationHistory, threadId);
    _deepAggregateCache.set(cacheKey, response);
    if (_deepAggregateCache.size > DEEP_AGGREGATE_CACHE_MAX) {
      const oldestKey = _deepAggregateCache.keys().next().value;
      if (oldestKey !== undefined) _deepAggregateCache.delete(oldestKey);
    }
    return response;
  } catch (e) {
    const notAggregation = (e as Error).name === "NotAggregationError";
    log(`[SmartSearch] ${notAggregation ? "Not an aggregation question" : "Deep aggregation pipeline failed"}: ${(e as Error).message}`);
    log("[SmartSearch] Falling back to ReAct mode");
    // Fall through to the ReAct pipeline
  }

  // ReAct pipeline: fallback for non-aggregation questions (fits_aggregation=false),
  // or when the dedicated pipeline above threw for any other reason.
  const agentSteps: AgentStep[]     = [];
  let thinkingText      = "";
  let lastAssistantText = "";
  let semanticRows:  Record<string, unknown>[] | null = null;
  let aggregateRows: Record<string, unknown>[] | null = null;

  const toolStartTimes = new Map<string, number>();

  const profileBlock = scope ? allMailProfileBlock(scope) : "";

  // Every email a search handed the model, in the order it saw them (first search first, best first within it).
  const found = new Map<string, string>();
  const onFound = (hits: Array<{ id: string; relevance: string }>) => { for (const h of hits) if (!found.has(h.id)) found.set(h.id, h.relevance); };
  if (!scope) throw new Error("Agent invoked without an account scope — refusing an unscoped search.");
  // What select_for_review put in the user's selection — the answer offers "Review N emails" for it.
  const selections: ReviewSelection[] = [];
  const tools = [makeAllMailSearch(scope, onFound), makeAllMailStats(scope), ...makeAnalyticsTools(scope, (sel) => selections.push(sel), { lastFound: () => [...found.keys()], onFound }), finalAnswer];
  const withSources = (r: AgentResponse): AgentResponse => {
    const out: AgentResponse = found.size ? { ...r, sources: { kind: "found", items: [...found].map(([id, value]) => ({ id, value })) } } : { ...r };
    if (selections.length) out.selections = selections;
    return out;
  };

  // The ReAct model writes its own numbers. Each one must appear in something a tool returned in this chat (or in the
  // question); anything else is called out under the answer instead of being passed off as read from the emails.
  const checkNumbers = async (r: AgentResponse): Promise<AgentResponse> => {
    let seen: string[] = [userMessage];
    try {
      const st = await agent.getState({ configurable: { thread_id: threadId } });
      seen = [...seen, ...((st.values as { messages?: BaseMessage[] })?.messages ?? [])
        .filter((m) => m._getType() === "tool" || m._getType() === "human")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))];
    } catch { /* no thread state: only the question counts */ }
    const stated = [r.answer_text, ...(r.rows ?? []).flatMap((row) => Object.values(row).map(String)),
      (r.widget_html ?? "").replace(/<[^>]+>/g, " ")].join("\n");
    const made = unsupportedNumbers(stated, [...seen, r.rows?.length ?? 0]);
    if (!made.length) return r;
    log(`[SmartSearch] ⚠ numbers not found in any tool result: ${made.join(", ")}`);
    agentSteps.push({ type: "retry", label: "Unchecked numbers", detail: made.join(", ") });
    const note = `Not checked against your emails: ${made.slice(0, 8).join(", ")}${made.length > 8 ? "…" : ""} — these numbers did not come from any email the search read; treat them as unverified.`;
    return { ...r, data_limitation: [r.data_limitation, note].filter(Boolean).join(" ") };
  };

  const agent = createReactAgent({
    llm,
    tools,
    prompt: buildSystemPrompt() + profileBlock + personaBlock + scopeBlock,
    checkpointer: _checkpointer,
    // Bounds what's sent to the LLM each turn as the checkpointed thread grows
    // over a long conversation — the FULL history stays in the checkpoint
    // regardless, this only windows what's actually fed to the model.
    preModelHook: (state: { messages: BaseMessage[] }) => ({ llmInputMessages: windowForModel(state.messages) }),
  });

  // The session's thread, if LangGraph still has it; otherwise start it from the saved transcript so a restored
  // session (or one from before an app restart) keeps its text-level continuity.
  const threadExists = !!(await _checkpointer.getTuple({ configurable: { thread_id: threadId } }));
  const seedMessages = seedForThread(conversationHistory, threadExists);

  let finalArgs: {
    intent: string;
    response_type: "text" | "stat_card" | "bar_chart" | "data_table" | "html_widget";
    answer_text: string;
    rows?: Record<string, unknown>[];
    widget_html?: string;
    data_limitation?: string;
  } | null = null;

  const langfuseHandler = await makeLangfuseHandler(["react-agent"], { provider, model, question: userMessage });

  try {
    const stream = agent.streamEvents(
      { messages: [...seedMessages, new HumanMessage(userMessage)] },
      {
        version: "v2", recursionLimit: RECURSION_LIMIT, signal,
        configurable: { thread_id: threadId },
        callbacks: langfuseHandler ? [langfuseHandler] : [],
      },
    );

    for await (const event of stream) {
      if (event.event === "on_tool_start") {
        const name  = event.name as string;
        const raw   = event.data?.input as Record<string, unknown> | undefined;
        const input = (raw?.input ?? raw) as Record<string, unknown> | undefined;
        toolStartTimes.set(name, Date.now());
        devLogTool(name, "input", input);

        switch (name) {
          case "semantic_search": {
            const q = String(input?.query ?? "").trim();
            const fbits: string[] = [];
            if (input?.domain)       fbits.push(`domain=${input.domain}`);
            if (input?.sender_email) fbits.push(`from=${input.sender_email}`);
            if (input?.folder)       fbits.push(`folder=${input.folder}`);
            if (input?.year_from || input?.year_to) fbits.push(`years ${input?.year_from ?? "…"}–${input?.year_to ?? "…"}`);
            const detail = q
              ? `"${q}"${fbits.length ? "  ·  " + fbits.join(" · ") : ""}`
              : (fbits.length ? fbits.join(" · ") : undefined);
            log(`[SmartSearch] 🔍 semantic_search: ${detail ?? "(broad)"}`);
            emit("semantic_search", "Searching emails", detail);
            agentSteps.push({ type: "intent", label: "Searching emails", detail });
            break;
          }
          case "aggregate_stats": {
            const m = String(input?.mode ?? "").trim();
            log(`[SmartSearch] 📊 aggregate_stats: mode=${m}`);
            emit("aggregate_stats", "Computing stats", m);
            agentSteps.push({ type: "intent", label: "Aggregate stats", detail: m || undefined });
            break;
          }
          case "final_answer":
            log("[SmartSearch] 💬 final_answer");
            emit("final_answer", "Composing answer");
            agentSteps.push({ type: "result", label: "Composing answer" });
            break;
          default: {
            // The analytics tools: one visible step each, named for what it looks at.
            const label = ({ cleanup_candidates: "Looking for clutter", recurring_senders: "Finding recurring senders",
              daily_digest: "Reading the day's mail", select_for_review: "Selecting emails for review",
              reply_status: "Checking which ones you replied to" } as Record<string, string>)[name];
            if (label) { emit(name, label, input?.label ? String(input.label) : undefined); agentSteps.push({ type: "intent", label, detail: input?.label ? String(input.label) : undefined }); }
          }
        }
      }

      if (event.event === "on_tool_end") {
        const name    = event.name as string;
        const output  = extractOutput(event.data?.output);
        const elapsed = Date.now() - (toolStartTimes.get(name) ?? Date.now());
        devLogTool(name, "output", output);

        if (name === "semantic_search") {
          try {
            const parsed = JSON.parse(output);
            if (Array.isArray(parsed.results)) {
              semanticRows = parsed.results;
              log(`[SmartSearch] ✅ ${parsed.results.length} results in ${elapsed}ms`);
              parsed.results.slice(0, 5).forEach((r: Record<string, unknown>, i: number) =>
                log(`  [${i + 1}] ${r.subject ?? r.sender} (${r.relevance ?? ""})`),
              );
              emit("semantic_search", `Found ${parsed.results.length} matching emails`, undefined, elapsed);
              agentSteps.push({ type: "result", label: `Found ${parsed.results.length} matching emails` });
            } else {
              log("[SmartSearch] ⚠ No results");
              emit("semantic_search", "No matches found", undefined, elapsed);
              agentSteps.push({ type: "retry", label: "No semantic matches" });
            }
          } catch { /* */ }
        }

        if (name === "aggregate_stats") {
          try {
            const parsed = JSON.parse(output);
            if (Array.isArray(parsed.results)) {
              aggregateRows = parsed.results;
              log(`[SmartSearch] 📊 aggregate_stats: ${parsed.results.length} rows in ${elapsed}ms`);
              emit("aggregate_stats", "Stats ready", `${parsed.results.length} rows`, elapsed);
              agentSteps.push({ type: "result", label: "Stats", detail: `${parsed.results.length} rows` });
            }
          } catch { /* */ }
        }

        if (name === "final_answer") {
          try { finalArgs = JSON.parse(output); } catch { /* */ }
        }
      }

      if (event.event === "on_chat_model_stream") {
        const chunk: any = (event.data as any)?.chunk;
        const ak     = chunk?.additional_kwargs ?? chunk?.kwargs?.additional_kwargs ?? {};
        const reason = ak?.reasoning_content ?? ak?.reasoning;
        if (typeof reason === "string" && reason) onEvent?.({ action: "agentReasoning", text: reason });
        const c = chunk?.content ?? chunk?.kwargs?.content;
        let piece = "";
        if (typeof c === "string") piece = c;
        else if (Array.isArray(c)) piece = c.map((x: any) => (typeof x === "string" ? x : (x?.text ?? ""))).join("");
        if (piece) onEvent?.({ action: "agentToken", text: piece });
      }

      if (event.event === "on_chat_model_end") {
        const g0         = (event.data?.output?.generations as Array<Array<any>> | undefined)?.[0]?.[0];
        const msg        = g0?.message;
        const rawContent = msg?.content;
        const contentStr = typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent) ? rawContent.map((x: any) => (typeof x === "string" ? x : (x?.text ?? ""))).join("") : "";
        const reasoning  = msg?.additional_kwargs?.reasoning_content ?? "";
        const fullText   = String(g0?.text ?? "");
        devLogResponse("agent chat-model turn", fullText);

        if (!thinkingText) {
          const m = fullText.match(/<think>([\s\S]*?)<\/think>/i);
          const r = (typeof reasoning === "string" && reasoning.trim()) ? reasoning.trim() : (m ? m[1].trim() : "");
          if (r) {
            thinkingText = r;
            agentSteps.push({ type: "think", label: "Model reasoning", detail: thinkingText });
          }
        }
        const visible = (contentStr.trim() || fullText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim());
        if (visible) lastAssistantText = visible;
      }
    }
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (signal?.aborted || (e as Error).name === "AbortError") {
      log(`[SmartSearch] ⛔ Cancelled after ${Date.now() - queryStart}ms`);
      return { intent: "cancelled", response_type: "text", answer_text: "Query cancelled.", thinking: thinkingText, agentSteps };
    }
    if (!_retried && msg.includes("error parsing tool call")) {
      log(`[SmartSearch] ⚠ Ollama tool-call JSON parse error — retrying once`);
      emit("think", "Retrying", "Model produced malformed JSON — trying again");
      // `persona` and `scope` must be forwarded: a retry that drops the tag scope answers the same
      // question against the whole mailbox instead of the emails the user chose, and the only sign is
      // unrelated mail in the result — identical in appearance to a retrieval fault.
      // The failed attempt left this thread half-written — forget it so the retry starts clean (re-seeded from the transcript).
      await forgetThread(threadId);
      return runAppleMailAgent(userMessage, conversationHistory, model, onEvent, signal, true, provider, apiKey, persona, scope, threadId, conn);
    }
    log(`[SmartSearch] ❌ Agent error after ${Date.now() - queryStart}ms:`, msg);
    if (semanticRows || aggregateRows) {
      const rows = semanticRows ?? aggregateRows ?? [];
      const fallbackType: AgentResponse["response_type"] = aggregateRows ? "bar_chart" : "data_table";
      return withSources({
        intent:        userMessage,
        response_type: fallbackType,
        answer_text:   `Found ${rows.length} result(s). The agent reached its step limit — showing best available results.`,
        rows,
        thinking:      thinkingText,
        agentSteps,
      });
    }
    agentSteps.push({ type: "error", label: "Agent error", detail: msg });
    return { intent: "error", response_type: "text", answer_text: `Agent error: ${msg}`, error: msg, thinking: thinkingText, agentSteps };
  }

  // Success path only — the early returns inside the catch block above skip this and
  // rely on the span processor's periodic auto-flush (plus the flush-on-quit hook) to
  // still deliver their trace, just not instantly.
  if (langfuseHandler) await flushLangfuse();

  // ── No final_answer called (many local models skip it despite the prompt) ───
  if (!finalArgs) {
    const rows   = semanticRows ?? aggregateRows;
    const answer = lastAssistantText.trim();
    if (answer) {
      log(`[SmartSearch] ⚠ No final_answer — using model text answer (${answer.length} chars)`);
      const withRows = !!rows && rows.length > 0;
      return checkNumbers(withSources({
        intent:        userMessage,
        response_type: withRows ? "data_table" : "text",
        answer_text:   answer,
        rows:          withRows ? rows : undefined,
        thinking:      thinkingText,
        agentSteps,
      }));
    }
    if (rows && rows.length > 0) {
      // These are raw, unprocessed tool rows (sender/subject/etc, or stats) — the model
      // never actually answered the question. Say so plainly rather than presenting the
      // table as if it were a computed answer; the table below is candidate matches, not
      // a result.
      return checkNumbers(withSources({
        intent:        userMessage,
        response_type: aggregateRows ? "bar_chart" : "data_table",
        answer_text:   `Found ${rows.length} matching email(s), but couldn't extract a specific answer from them. Try rephrasing, or narrow the search — the table below is candidate matches, not a computed result.`,
        rows,
        thinking:  thinkingText,
        agentSteps,
      }));
    }
    return checkNumbers(withSources({
      intent:        "unknown",
      response_type: "text",
      answer_text:   "Could not find results for that query. Try rephrasing with more specific terms.",
      thinking: thinkingText,
      agentSteps,
    }));
  }

  // ── Rich output (widget / table / chart) ──────────────────────────────────
  const finalRows = (finalArgs.rows && finalArgs.rows.length > 0)
    ? finalArgs.rows
    : (semanticRows ?? aggregateRows ?? undefined);

  let finalType  = finalArgs.response_type;
  const hasWidget = finalType === "html_widget" && !!finalArgs.widget_html?.trim();
  if (!hasWidget && finalRows && finalRows.length > 0 && finalType === "text") {
    finalType = aggregateRows && !semanticRows ? "bar_chart" : "data_table";
  }
  if (finalType === "html_widget" && !hasWidget) {
    finalType = finalRows && finalRows.length > 0 ? "data_table" : "text";
  }

  log(`[SmartSearch] ✅ Done in ${Date.now() - queryStart}ms | type=${finalType} | rows=${finalRows?.length ?? 0}`);
  return checkNumbers(withSources({
    intent:        finalArgs.intent,
    response_type: finalType,
    answer_text:   finalArgs.answer_text,
    rows:          finalRows,
    widget_html:   hasWidget ? finalArgs.widget_html : undefined,
    data_limitation: finalArgs.data_limitation,
    thinking:      thinkingText,
    agentSteps,
  }));
}
