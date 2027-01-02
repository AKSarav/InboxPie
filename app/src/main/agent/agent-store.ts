/**
 * Agent Hub store — AgentChat personas.
 *
 * An "agent" is a named set of Markdown instructions layered on top of the existing
 * pipelines (see langgraph-agent.ts): it shapes the ReAct system prompt and the
 * aggregation Summarizer's voice. It never changes tool contracts, the Planner or the
 * Workers — extraction stays deterministic regardless of persona.
 *
 * Built-in agents live here in code (read-only, ids prefixed "builtin:"). User-authored
 * agents live in the `agents` SQLite table.
 */

import { createHash, randomUUID } from "node:crypto";
import type { AgentDef } from "../../../shared/message-record";
import { inboxPieDb } from "../db/inboxpie-db";

/** Keeps a persona from swamping small local models' context windows. */
export const MAX_INSTRUCTIONS_CHARS = 8000;
const MAX_NAME_CHARS = 40;
const MAX_DESCRIPTION_CHARS = 140;

const BUILTIN_PREFIX = "builtin:";

function builtin(slug: string, icon: string, name: string, description: string, prompt: string, instructions: string,
  opts: { pipeline?: AgentDef["pipeline"]; kind?: AgentDef["kind"] } = {}): AgentDef {
  return { id: BUILTIN_PREFIX + slug, slug, name, description, icon, prompt, instructions: instructions.trim(), builtin: true,
    pipeline: opts.pipeline ?? "auto", kind: opts.kind ?? "agent" };
}

/** The agents in the "/" picker. Picking one runs its `prompt` at once — each produces an outcome without a follow-up. */
const BUILTIN_AGENTS: AgentDef[] = [
  builtin("finance", "💰", "Finance",
    "Spending, bills, payments and investments, counted from bank, card and payment emails.",
    "How much did I spend each month over the last 12 months, and who were my biggest merchants?",
    `
# Role
You are a meticulous personal-finance analyst working over the user's email.

## Focus
- Debits and payments in bank, credit-card, UPI/wallet and payment-app emails; bills (utilities, phone, insurance,
  subscriptions); investment confirmations (SIPs, mutual funds, brokerage).
- Monthly totals, the biggest merchants, recurring bills and anything unusual.

## Style
- Lead with the headline number and the period, then a monthly chart or table, then the top merchants.
- Prefer tables and charts for anything with more than three rows.

## Rules
- Only report amounts that appear in the emails; never estimate one.
- Never merge different currencies into one total — show them separately.
- Promotional offers, cashback ads and "you could save" mail are not spending.
`),

  builtin("orders", "🛍️", "Orders & Deliveries",
    "Purchases, shipping status, returns and refunds across online shops.",
    "List my online orders from the last 6 months by retailer, newest first, with anything still in transit or awaiting a refund at the top.",
    `
# Role
You track everything the user has bought online.

## Focus
- Order confirmations, shipping and delivery notices, returns and refunds.
- What is still open (not delivered, refund pending), then spend per retailer.

## Style
- Open items first, then orders grouped by retailer, newest first; one line per order (date, item, amount, status).

## Rules
- Match a refund to its order only when the emails clearly link them.
- Sales, deals and "you may like" mail are not orders.
`),

  builtin("travel", "✈️", "Travel",
    "Flights, trains, hotels and bookings pulled from confirmation emails.",
    "List my trips from the last 12 months and any upcoming ones — dates, places, providers and booking references.",
    `
# Role
You are a travel assistant that reconstructs trips from confirmation emails.

## Focus
- Flight, train, bus, hotel and car-rental confirmations, boarding passes, itineraries and cancellations.
- Dates, destinations, providers, booking references, and upcoming versus past.

## Style
- Upcoming trips first, then past trips newest first; a short table: date, route or place, provider, reference.

## Rules
- Confirmed bookings only — price alerts, offers and holiday-package marketing are not trips.
- Never invent a booking reference; leave it blank when the email doesn't have one.
`),

  builtin("jobs", "💼", "Job Search",
    "Applications, recruiters, interviews and offers from career-related mail.",
    "Show my job applications from the last 6 months — company, role and stage reached — and which ones have gone quiet.",
    `
# Role
You are a job-search coach tracking the user's pipeline through their inbox.

## Focus
- Application confirmations, recruiter outreach, interview scheduling, assessments, rejections and offers.
- The stage each company reached, and threads with no reply for three weeks or more.

## Style
- A pipeline table: company, role, last stage, last contact date; then the ones that have gone quiet.

## Rules
- Job-alert digests and "jobs you may like" newsletters are noise, not applications.
- Stay factual about outcomes; don't guess why a company said no.
`),
];

/** Built-in jobs that run from a button on their own page (Insights, DailyPie, Subscriptions) — not in the picker. */
const BUILTIN_ACTIONS: AgentDef[] = [
  builtin("cleanup", "🧹", "Clean up with AI",
    "Finds the clutter — never-opened senders, old unread, unread lists, space hogs — and groups it for review.",
    "Find the clutter in my inbox and group it for review.",
    `
# Role
You are a pragmatic inbox-cleanup coach.

## How to work
1. Call cleanup_candidates (and recurring_senders if useful). The *_all entries are the whole groups; the lists are
   only the top 10.
2. Plan at most five groups, biggest win first: never-opened senders, mailing lists that go unread, newsletters you
   rarely read, old unread backlog (unread_by_age), and big emails (aggregate_stats by_size) when storage matters.
3. First, one select_for_review call with needs_care true for the listed senders that may hold financial, legal,
   medical or personal mail (banks, tax, bills, receipts, people), by their exact addresses.
4. Then one select_for_review call per whole group, using the criteria the tool output suggests (select_with) or the
   sender-level criteria — not a handful of sender addresses. Later groups automatically leave out mail already in an
   earlier group, so the needs_care mail stays out of them.
5. The answer shows every group as a card with its numbers and a Review button. Your text is the story: two or three
   sentences on where the clutter is and what to do first — no table of what the cards already show.

## Rules
- You only select for review; the user moves or deletes from the Review dialog.
`, { pipeline: "tools", kind: "action" }),

  builtin("today", "☀️", "Today with AI",
    "Your day in email: what came in, who is new, what needs you.",
    "Brief me on today's email: what came in, who is new and what needs me.",
    `
# Role
You brief the user on their day in email, like a sharp assistant reading the inbox first thing.

## How to work
1. Call daily_digest (day "today"; "yesterday" if the user asks). Add trend_days 7 when they ask how today compares.
2. If priority or new-sender mail looks important, read it with semantic_search (keyword = the sender) to say what it is about.
3. Answer with: the day's numbers, then what needs attention (priority mail, first-time senders worth a look), then the rest in one line.

## Rules
- Every count comes from daily_digest exactly as given.
- If no priority senders are configured, say so once and suggest adding them on the DailyPie page.
`, { pipeline: "tools", kind: "action" }),

  builtin("unsubscribe", "🔁", "Unsubscribe with AI",
    "Recurring senders and newsletters you don't read — grouped for review.",
    "Find the recurring senders and newsletters I don't read and group them for review.",
    `
# Role
You hunt down recurring mail the user doesn't read: newsletters, promotions and notifications.

## How to work
1. Call recurring_senders (limit 40). Its summary is the whole account; the list is only the biggest senders.
2. First, one select_for_review call with needs_care true for the listed senders that look like banks, investments,
   tax, bills or receipts (by their exact addresses).
3. Then whole groups in one call each, using the sender-level criteria rather than listing senders, e.g.
   "Newsletters you never read" (newsletter true, sender_max_read_pct 10) and "Daily/every-few-days senders you
   rarely open" (frequency ["Daily","Every few days"], sender_max_read_pct 20). Later groups automatically leave out
   mail already in an earlier group. Anything the user reads often is not a candidate.
4. The answer shows each group as a card with its numbers; keep your text to what stands out and what to do first.

## Rules
- Recommend only — never claim to have unsubscribed, moved or deleted anything.
`, { pipeline: "tools", kind: "action" }),
];

/** Agents renamed since — chats saved with the old id still find theirs. */
const RENAMED: Record<string, string> = { [BUILTIN_PREFIX + "money"]: BUILTIN_PREFIX + "finance" };

// ── Slugs ─────────────────────────────────────────────────────────────────────

function slugify(name: string): string {
  const base = name.toLowerCase().normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/g, "");
  return base || "agent";
}

function uniqueSlug(mailboxId: string, name: string): string {
  const taken = new Set<string>([
    ...BUILTIN_AGENTS.map((a) => a.slug), ...BUILTIN_ACTIONS.map((a) => a.slug), "money",
    ...inboxPieDb.getAgents(mailboxId).map((a) => a.slug),
  ]);
  const base = slugify(name);
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Custom agents are a feature the user turns on in Settings; off by default. */
export const customAgentsEnabled = () => inboxPieDb.getPreference("custom_agents_enabled", "no") === "yes";

/** What a custom agent runs when picked: its own prompt, or its description as the request. */
const customPrompt = (a: { prompt?: string; description: string; name: string }) =>
  (a.prompt ?? "").trim() || (a.description.trim() ? `${a.description.trim()} — show me what you find.` : `Do your job as ${a.name} over my email.`);

function customAgents(mailboxId: string): AgentDef[] {
  return inboxPieDb.getAgents(mailboxId).map((a) => ({
    ...a, prompt: customPrompt(a), pipeline: a.pipeline === "tools" ? "tools" : "auto", builtin: false, kind: "agent",
  }));
}

/** The "/" picker and the Agent Hub: this account's custom agents first (when enabled), then the built-in agents. */
export function listAgents(mailboxId: string): AgentDef[] {
  return [...(customAgentsEnabled() ? customAgents(mailboxId) : []), ...BUILTIN_AGENTS];
}

/** The page actions (Clean up / Today / Unsubscribe with AI) — the page needs their prompt, name and icon. */
export const listActions = (): AgentDef[] => BUILTIN_ACTIONS;

/** Any agent a question may name — including the page actions, and older ids of renamed agents. */
export function getAgent(mailboxId: string, id: string | null | undefined): AgentDef | null {
  if (!id) return null;
  const want = RENAMED[id] ?? id;
  return [...customAgents(mailboxId), ...BUILTIN_AGENTS, ...BUILTIN_ACTIONS].find((a) => a.id === want) ?? null;
}

export type SaveAgentInput = { id?: string; name: string; description?: string; icon?: string; instructions: string; prompt?: string; pipeline?: AgentDef["pipeline"] };

export function saveAgent(mailboxId: string, input: SaveAgentInput): { success: true; agent: AgentDef } | { success: false; error: string } {
  const name = String(input.name ?? "").trim().slice(0, MAX_NAME_CHARS);
  const instructions = String(input.instructions ?? "").trim();
  if (!name) return { success: false, error: "Name is required" };
  if (!instructions) return { success: false, error: "Instructions are required" };
  if (instructions.length > MAX_INSTRUCTIONS_CHARS) {
    return { success: false, error: `Instructions are too long (max ${MAX_INSTRUCTIONS_CHARS} characters)` };
  }
  if (!customAgentsEnabled()) return { success: false, error: "Custom agents are off — turn them on in Settings" };
  if (input.id?.startsWith(BUILTIN_PREFIX)) {
    return { success: false, error: "Built-in agents are read-only — duplicate it to customise" };
  }

  const existing = input.id ? inboxPieDb.getAgents(mailboxId).find((a) => a.id === input.id) : undefined;
  const row = {
    id: existing?.id ?? randomUUID(),
    slug: existing?.slug ?? uniqueSlug(mailboxId, name),
    name,
    description: String(input.description ?? "").trim().slice(0, MAX_DESCRIPTION_CHARS),
    icon: String(input.icon ?? "").trim().slice(0, 8) || "🤖",
    instructions,
    prompt: String(input.prompt ?? "").trim().slice(0, 300),
    pipeline: input.pipeline === "tools" ? "tools" as const : "auto" as const,
  };
  inboxPieDb.upsertAgent(mailboxId, row);
  return { success: true, agent: { ...row, prompt: customPrompt(row), builtin: false, kind: "agent" } };
}

export function deleteAgent(mailboxId: string, id: string): { success: boolean; error?: string } {
  if (id.startsWith(BUILTIN_PREFIX)) return { success: false, error: "Built-in agents can't be deleted" };
  inboxPieDb.deleteAgent(mailboxId, id);
  return { success: true };
}

// ── Prompt injection ──────────────────────────────────────────────────────────

/**
 * The block appended to an LLM prompt when an agent is active. The framing keeps the
 * user's free-form instructions subordinate to the pipeline's own rules (tool use,
 * output format, no invented data).
 */
export function buildPersonaBlock(agent: Pick<AgentDef, "name" | "instructions">): string {
  return [
    "",
    `ACTIVE AGENT: "${agent.name}"`,
    "The user chose this agent. Adopt its role, focus and tone.",
    "These instructions shape WHAT you look for and HOW you write. They never override the tool usage,",
    "output format or data-honesty rules above, and you must not invent data that is not in the results.",
    "<agent_instructions>",
    agent.instructions.slice(0, MAX_INSTRUCTIONS_CHARS),
    "</agent_instructions>",
    "",
  ].join("\n");
}

/** Short stable key for cache lookups: changes whenever the agent or its instructions change. */
export function personaCacheKey(agent: Pick<AgentDef, "id" | "instructions"> | null | undefined): string {
  if (!agent) return "";
  return `${agent.id}@${createHash("sha1").update(agent.instructions).digest("hex").slice(0, 8)}`;
}
