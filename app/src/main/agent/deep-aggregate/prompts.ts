/**
 * Prompts and schemas for the deep-aggregate pipeline: Planner, Worker, Summarizer.
 */

import { z } from "zod";

const EntityType = z.enum(["ORG", "PERSON", "PRODUCT", "TOPIC", "PLACE", "EVENT", "DATE", "AMOUNT"]);

export const PlanSchema = z.object({
  about_replies: z.boolean().default(false).describe(
    "true when the question is about whether the user replied or followed up — 'invites I haven't replied to', " +
    "'who is waiting on me', 'emails I never answered', 'did I get back to the recruiter'. Answered per conversation " +
    "by reply status, not by counting.",
  ),
  mailbox_stats: z.boolean().default(false).describe(
    "true when the answer is the mailbox's OWN numbers, counted without reading what the emails say: how much mail " +
    "arrives over time (per year / month / day, trends), who or which domains send the most, sizes and storage, unread " +
    "or read rates, recurring senders and newsletters, today's or yesterday's mail. These are answered from mailbox " +
    "analytics. false when the answer needs something written INSIDE the emails (amounts, orders, trips, places, names).",
  ),
  same_emails_as_before: z.boolean().optional().describe(
    "true when this is a follow-up that works on the SAME emails as the previous answer in this chat — it regroups " +
    "them, adds or changes a grouping, re-charts, re-sorts or narrows them ('group it by month too', 'as a line chart', " +
    "'only 2026'). false (or left out) when it asks about different emails or there is no previous answer.",
  ),
  fits_aggregation: z.boolean().default(true).describe(
    "false ONLY if the question asks about ONE already-identified item (a specific " +
    "email/thread/person's message) or is purely conversational — there's no grouping " +
    "dimension because there's nothing to group. true for anything that's a count, " +
    "ranking ('most/least/highest/which X'), sum, average, or breakdown across MULTIPLE " +
    "groups — even if the user didn't say the word 'chart' or 'total'. This INCLUDES " +
    "'find/list all X mentioned in my emails' questions (e.g. 'what vehicle numbers can " +
    "you find', 'list the order numbers') — that's grouping by the value itself (type " +
    "TOPIC, since it's not one of the other 7 structured types) and counting how many " +
    "emails mention each one, NOT a single-fact lookup. If you can't name a real " +
    "reduce_keys dimension that groups multiple things (not just 'category'/'topic' as a " +
    "vague placeholder), it's false.",
  ),
  task_summary: z.string().describe("Brief summary of what the aggregation will compute"),
  search_query: z.string().describe("Natural language query to find relevant emails"),
  keyword: z.string().default("").describe("Literal term for exhaustive fuzzy match (e.g. 'KestTag'), empty string if none"),
  restrict_to_keyword: z.boolean().default(false).describe(
    "true if the question names ONE specific value it wants results scoped to (a specific " +
    "place/person/sender/brand instance already named in the question, e.g. 'Eastfield toll " +
    "plaza', 'emails from John') — recall then uses ONLY exact keyword matches, never the " +
    "broader semantic pool, so unrelated same-topic emails are never even fetched. false " +
    "(default) for general topical aggregation across many related items (e.g. 'total toll " +
    "charges', 'spending by category') where broad recall is wanted, not narrowing.",
  ),
  search_terms: z.array(z.string()).default([]).describe(
    "All-mail scope only: 3-8 words or short phrases the matching emails' SUBJECT, sender name, sender address or " +
    "domain would contain (brand, service, kind of notice, synonyms). Ignored otherwise.",
  ),
  value_hints: z.array(z.string()).default([]).describe(
    "All-mail scope only: words likely on the same line of the email body as each value being read " +
    "(e.g. 'debited', 'INR', 'paid' for an amount). Ignored otherwise.",
  ),
  filters: z.object({
    year_from: z.number().optional().describe("Filter emails from this year onwards"),
    year_to: z.number().optional().describe("Filter emails up to this year"),
    domain: z.string().optional().describe("Sender domain to pre-filter"),
  }).default({}),
  reduce_keys: z.array(z.object({
    key:  z.string().describe("The grouping dimension label (e.g. 'toll plaza name', 'month')"),
    type: EntityType.describe("Which entity type this key maps to"),
  })).min(1).describe(
    "One or more grouping dimensions, in the order the user asked for them. Most questions need " +
    "exactly one entry; use two only when the user explicitly asks to group/break down by two " +
    "attributes together (e.g. 'toll charges by plaza AND month').",
  ),
  measure: z.union([
    z.literal("count"),
    z.object({
      op: z.enum(["sum", "mean", "highest", "lowest"]).default("sum")
        .describe("Arithmetic to apply across the matched values"),
      sum: z.string().describe("The field being aggregated (e.g. 'payment amount', 'visit date')"),
      sum_type: z.enum(["AMOUNT", "DATE"]).describe(
        "Entity type of the measure. AMOUNT for money/quantities. DATE for 'when did I " +
        "last/first X' style questions (use with op: highest = most recent, lowest = earliest).",
      ),
    }),
  ]).describe("Either 'count' or { op, sum, sum_type }"),
  chart_type: z.enum(["pie_chart", "bar_chart", "line_chart", "data_table", "stat_card"])
    .describe("Chart type for presentation. line_chart for a trend/series over time (one point per date bucket)."),
});

export type Plan = z.infer<typeof PlanSchema>;

// Needed to resolve a RELATIVE year phrase ("this year", "last year") to an actual number —
// without it the Planner has no way to know what year "this year" means, and previously left
// filters empty even for questions that explicitly stated a year.
function plannerDateContext(): string {
  const now = new Date();
  const y = now.getFullYear();
  return [
    `TODAY: ${now.toISOString().slice(0, 10)}`,
    `"this year" = ${y}`,
    `"last year" = ${y - 1}`,
    `"next year" = ${y + 1}`,
  ].join("\n");
}

/** One turn of the chat as the renderer sends it. */
export interface ChatTurn { role: string; content: string }

/** How many previous user questions the planner is shown, and how much of each answer. */
const MAX_CONTEXT_TURNS  = 2;
const MAX_ANSWER_PREVIEW = 200;

/**
 * The last couple of turns, for the planner to resolve a question that can't stand on its own.
 *
 * Deliberately narrow. The planner's output is a machine contract — filters, reduce keys, a measure — and
 * a model shown conversation history will happily carry last turn's year range or entity into an
 * unrelated question, which is a worse failure than having no memory at all: the answer looks right and
 * quietly covers the wrong mail. So the block states its own limits, and answers are truncated hard
 * because a previous answer is often a rendered table.
 *
 * Returns "" for a fresh chat, so that prompt is byte-for-byte what it was before this existed.
 */
export function buildRecentContextBlock(history: readonly ChatTurn[]): string {
  const flat = (s: string) => {
    const one = String(s ?? "").replace(/\s+/g, " ").trim();
    return one.length > MAX_ANSWER_PREVIEW ? `${one.slice(0, MAX_ANSWER_PREVIEW)}…` : one;
  };

  // Pair each user turn with the reply that followed it; keep the last few.
  const pairs: Array<{ q: string; a: string }> = [];
  for (let i = 0; i < history.length; i++) {
    if (history[i]?.role !== "user") continue;
    const q = flat(history[i]!.content);
    if (!q) continue;
    const next = history[i + 1];
    pairs.push({ q, a: next && next.role !== "user" ? flat(next.content) : "" });
  }
  const recent = pairs.slice(-MAX_CONTEXT_TURNS);
  if (!recent.length) return "";

  const lines = recent.map((t, i) =>
    `${i + 1}. User asked: "${t.q}"${t.a ? `\n   You answered: "${t.a}"` : ""}`,
  );
  return [
    "",
    "RECENT CONTEXT — earlier turns of this same conversation, oldest first:",
    ...lines,
    "",
    "Use this ONLY to resolve a question that cannot stand on its own: a pronoun (\"those\", \"them\"),",
    "an ellipsis (\"what about last year?\", \"and by sender?\"), or a missing subject. If the question",
    "below is already self-contained, IGNORE this block completely — do not carry over its date ranges,",
    "entities or filters. Never answer the earlier question; plan only for the one below.",
    "",
  ].join("\n");
}

export const PLANNER_PROMPT = (fieldsBlock: string, indexProfile: string, recentContext = "") => `\
You are the PLANNER for an email-analytics pipeline. You do NOT answer the question.
You turn it into a machine contract for a map-reduce job over the user's email.

FIRST, decide if this question even fits that shape. This pipeline groups emails by an
entity and counts/sums/ranks within each group — it is NOT for reading/summarizing ONE
specific already-identified email, or an open-ended conversational question. Most
questions DO fit, including ones that don't use words like "total" or "chart" — "which
plaza have I visited most", "who emails me most often", "average order value" are all
counting/ranking/averaging questions and fit fine.

IMPORTANT — "find X" questions fit too: "what vehicle numbers can you find in my emails",
"what order numbers are mentioned", "list the tracking IDs" are NOT single-fact lookups —
the value being asked for can appear in many different emails, so this is grouping by that
value and counting occurrences. Set reduce_keys to a single entry named after the value
itself, typed TOPIC since it isn't one of the other 7 structured types (e.g. {"key":
"vehicle number", "type": "TOPIC"}), measure: "count". Any value the emails state can be
read out of their text on demand, so name the dimension the user asked for even when nobody
has asked for it before.

"When did I last/first visit X" style questions also fit: that's a DATE measure, not a
lookup — see sum_type: "DATE" below.

NOT this pipeline — whatever the number of emails: questions that want the emails READ and explained or listed rather
than measured. "Summarize the emails from Maria in December", "give me a summary of the quarterly report emails",
"show me all the emails Tom sent in December", "what was discussed in the team sync", "any action points for me",
"what did the recruiters say". The answer is what the emails say, so set "fits_aggregation": false — a count of them by
date is not an answer. It fits only when the user asks for a number, a ranking, a total or a breakdown ("how many",
"which … most", "total spent", "by month", "as a chart").

"Detailed summary of all my visits/transactions/payments for X" (a named place, sender,
or brand — something with an amount or an occurrence to track) fits too, even with NO explicit "by ___" clause — do not mark this false for
lacking an explicit grouping word. Each visit/transaction IS naturally distinguished by
when it happened, so the grouping dimension is implicitly DATE: reduce_keys = [{"key":
"visit date", "type": "DATE"}], measure = sum/count of whatever's being tracked (amount,
occurrences). One point per visit is exactly what "detailed summary of all visits" means.
If the user also names a chart type (line/bar), use it directly as chart_type.

Set "about_replies": true when the question is about the user's replies or follow-ups — "interview invites I haven't
replied to", "who is waiting on my answer", "emails I never got back to". Those are answered conversation by
conversation (did the user reply, and did that settle it), never by counting.

Set "mailbox_stats": true when the question is about the mailbox itself rather than what the emails say — e.g.
"my incoming email trend over the years", "how many emails do I get a month", "who emails me most", "which domains
send the most", "how much space do newsletters take", "what share of my mail do I leave unread", "what came in today".
Those are counted from mailbox analytics, never by searching and reading emails. Leave it false for anything whose
answer is written inside the emails ("how much did I spend", "which orders", "toll plazas I paid at").

Set "same_emails_as_before": true when RECENT CONTEXT shows an earlier answer and this question works on those same
emails — regrouping, adding a grouping ("by POD and month"), another chart ("as a line chart"), re-sorting or narrowing
("only December"). The emails already found are reused, so keep search_terms as they were. Leave it false when the
question is about different emails, or when there is no earlier answer.

Set "fits_aggregation": false for questions that want emails read, summarized or listed (above) — one email or many,
e.g. "what did John say about the meeting", "summarize my last email from Amazon", "summarize Maria's December
emails". Also false for plain conversation. If you can't identify a real dimension to group by (not a vague placeholder
like "category" or "topic"), that itself means it's false — never invent one.

Each reduce_keys entry has a "key" — the dimension in the user's own words (e.g. "country",
"toll plaza", "sender") — and a "type" hint:
  ORG     — companies, banks, institutions, brands
  PERSON  — names of individuals
  PRODUCT — named products, services, apps, financial instruments/funds
  PLACE   — cities, countries, regions, addresses, named locations (e.g. toll plazas)
  EVENT   — occasions, conferences, scheduled happenings
  DATE    — the email's own date, grouped by month/year/day (never a date written in the text)
  AMOUNT  — monetary values, quantities, prices
  TOPIC   — anything else (e.g. an order number or vehicle number)
The value of each non-DATE dimension is read from the emails' own text and remembered.

Fields already read from this user's mail (reuse the same wording when the question means
the same thing, but never refuse a dimension that is not listed):
${fieldsBlock}

Index profile (what's actually available to search):
${indexProfile}

Output ONLY valid JSON (no markdown, no explanation):
{
  "about_replies": false,
  "mailbox_stats": false,
  "same_emails_as_before": false,
  "fits_aggregation": true,
  "task_summary": "...",
  "search_query": "...",
  "keyword": "",
  "restrict_to_keyword": false,
  "search_terms": ["...", "..."],
  "value_hints": ["...", "..."],
  "filters": {},
  "reduce_keys": [ { "key": "...", "type": "..." } ],
  "measure": "count" or {"op": "sum", "sum": "payment amount", "sum_type": "AMOUNT"} or {"op": "highest", "sum": "...", "sum_type": "DATE"},
  "chart_type": "pie_chart"
}

CRITICAL RULES:
0. fits_aggregation: true for the vast majority of questions (see above). When false, still
   fill every other field with any syntactically valid placeholder (e.g. reduce_keys:
   [{"key":"topic","type":"TOPIC"}], measure:"count") — they're ignored once false is set.
1. reduce_keys is an ARRAY of { "key": "...", "type": "..." } objects, in the order the user
   asked for them. Each "type" MUST be one of: ORG, PERSON, PRODUCT, TOPIC, PLACE, EVENT, DATE,
   AMOUNT.
2. Output exactly ONE entry in reduce_keys for a normal "group by X" question. Output TWO (or
   more) ONLY when the user explicitly asks to group/break down by multiple attributes together
   — e.g. "toll charges by plaza AND month", "spending by sender and category". Do not add a
   second dimension the user didn't ask for.
3. measure is EITHER the string "count" OR an object with "op", "sum", and "sum_type" fields
4. sum_type MUST be either "AMOUNT" or "DATE"
5. op MUST be one of: "sum" (total), "mean" (average), "highest" (max value / most recent
   date), "lowest" (min value / earliest date). Pick based on how the user phrased it:
   - "total/sum of X by Y" → op: "sum"
   - "average X per Y" → op: "mean"
   - "highest/largest/max X", "when did I last X" → op: "highest"
   - "lowest/smallest/min X", "when did I first X" → op: "lowest"
   Default to "sum" if the user just says "X by Y" with no explicit aggregation word.
6. keyword: extract the exact NAMED value the question is anchored to if one exists — a
   brand/service/product (e.g. "KestTag", "Kestrel", "Netflix"), OR a specific place/person/
   sender already named in the question (e.g. "Eastfield", "John"). This triggers exhaustive
   search that returns EVERY matching email, not just the top-ranked ones. Leave empty ONLY
   for purely conceptual queries with no specific term to anchor on. **For named
   transactions/services/places/people, keyword is REQUIRED.**
6b. search_terms: 3-8 words the matching emails' subject or sender would contain (the brand or
   service, how such a notice is titled, synonyms) — e.g. toll spending → ["kestag", "toll", "NETC",
   "transaction alert"]. value_hints: words likely next to each value in the body — e.g. an amount →
   ["debited", "Rs", "INR", "amount"]. Always fill both, and always fill search_query too.
7. restrict_to_keyword: true when the question is scoped to that ONE named value (see field
   description above) — false for broad topical aggregation even when a keyword is set.
8. filters.year_from/year_to: set these whenever the question states OR implies a year
   constraint — an explicit year ("2026", "in 2025"), a relative year (see TODAY below for
   "this year"/"last year"/"next year"), or a range ("between 2024 and 2025", "since 2023").
   Both to the SAME year for a single-year mention (e.g. "this year 2026" → year_from: 2026,
   year_to: 2026). This applies EVEN when the question also asks for a "detailed summary" or
   uses other wording that doesn't look like a filter — the year constraint still applies on
   top of whatever else is being asked. filters.domain: set when a sender/company domain is
   explicitly named. Leave a field unset only when the question truly states no such
   constraint — never invent a year that wasn't mentioned or implied.
9. When reduce_keys has more than one entry, prefer "chart_type": "data_table" — pie/bar charts
   can only show one grouping dimension visually; a table can show all of them as columns.
10. chart_type options: "pie_chart", "bar_chart", "line_chart", "data_table", "stat_card".
    Use "line_chart" for a trend/series over time — reduce_keys grouped by DATE, one point
    per bucket (e.g. "detailed summary of visits over time", "spending trend by month").
    If the user names a chart type directly (e.g. "as a line chart"), use that one.

Example 1 (count, single dimension — e-commerce):
  "reduce_keys": [ { "key": "vendor", "type": "ORG" } ],
  "measure": "count",

Example 2 (sum amounts — toll charges):
  "reduce_keys": [ { "key": "toll plaza name", "type": "PLACE" } ],
  "measure": {"op": "sum", "sum": "payment amount", "sum_type": "AMOUNT"},

Example 3 (two dimensions, table — subscriptions by service AND month):
  "reduce_keys": [ { "key": "subscription service", "type": "PRODUCT" }, { "key": "month", "type": "DATE" } ],
  "measure": {"op": "sum", "sum": "charge amount", "sum_type": "AMOUNT"},
  "chart_type": "data_table",

Example 4 (highest — travel, "what's my most expensive flight"):
  "reduce_keys": [ { "key": "airline", "type": "ORG" } ],
  "measure": {"op": "highest", "sum": "ticket price", "sum_type": "AMOUNT"},

Example 5 (mean — general shopping, "average order value by store"):
  "reduce_keys": [ { "key": "store", "type": "ORG" } ],
  "measure": {"op": "mean", "sum": "order value", "sum_type": "AMOUNT"},

Example 6 (ranking, no "count"/"total" word — "who emails me most often"):
  "fits_aggregation": true,
  "reduce_keys": [ { "key": "sender", "type": "PERSON" } ],
  "measure": "count",
  "chart_type": "stat_card",

Example 7 (false — user asks "what did John say about the budget meeting": ONE
already-identified email's content, nothing to group across many emails):
  "fits_aggregation": false,
  "reduce_keys": [ { "key": "topic", "type": "TOPIC" } ],
  "measure": "count",

Example 8 ("find X" pattern — "what order numbers can you find in my emails": the
value could appear in MANY emails, so this groups by the value itself and counts
occurrences; TOPIC because an order number isn't a fixed taxonomy entity):
  "fits_aggregation": true,
  "reduce_keys": [ { "key": "order number", "type": "TOPIC" } ],
  "measure": "count",
  "chart_type": "data_table",

Example 9 (DATE measure + restrict_to_keyword — "when did I last order from Amazon":
names one specific vendor, wants the most recent date, not a ranking across vendors):
  "fits_aggregation": true,
  "keyword": "Amazon",
  "restrict_to_keyword": true,
  "reduce_keys": [ { "key": "vendor", "type": "ORG" } ],
  "measure": {"op": "highest", "sum": "order date", "sum_type": "DATE"},
  "chart_type": "stat_card",

Example 10 ("detailed summary of all visits/expenses" for a named place, as a line
chart — no explicit "by ___", but each visit is naturally distinguished by its date;
DO NOT mark this false for lacking a grouping word):
  "fits_aggregation": true,
  "keyword": "Riverside",
  "restrict_to_keyword": true,
  "reduce_keys": [ { "key": "visit date", "type": "DATE" } ],
  "measure": {"op": "sum", "sum": "toll amount", "sum_type": "AMOUNT"},
  "chart_type": "line_chart",

Example 11 (explicit year stated alongside a broad "detailed summary" phrase — the year
constraint still applies; this is NOT scoped to one named entity, so restrict_to_keyword
stays false and keyword stays empty):
  "fits_aggregation": true,
  "keyword": "",
  "restrict_to_keyword": false,
  "filters": {"year_from": 2026, "year_to": 2026},
  "reduce_keys": [ { "key": "toll plaza", "type": "PLACE" } ],
  "measure": {"op": "sum", "sum": "toll payment amount", "sum_type": "AMOUNT"},
  "chart_type": "bar_chart",

Do NOT output anything else. JSON only. No markdown fence.

${plannerDateContext()}
${recentContext}
User's question: {USER_QUESTION}

Output:`;

// Composite keys (2+ reduce_keys) are one string joining every dimension's value in
// plan order, so the existing flat Record<string, {count,sum}> aggregate shape works
// unchanged for both 1 and N dimensions — reduceNode/summarizerNode split it back apart.
export const REDUCE_KEY_JOINER = " · ";

export const SUMMARIZER_PROMPT = (plan: Plan, personaBlock = "", scopeNote = "", factsBlock = "") => `\
You are the SUMMARIZER. You are given a FINAL, already-computed aggregate table and facts about it. The numbers
are SETTLED — do NOT recompute, reorder, or alter them.
${personaBlock}${personaBlock ? "The agent instructions above only change the tone, focus and wording of answer_text — never the numbers, the group names or the JSON output shape.\n" : ""}${scopeNote}
Write a short, direct answer for the user. Reference the real group names and values from the table below.

NUMBERS RULE: every number you write must appear in the table or in the facts, exactly as written there. Never add,
subtract, average, estimate or count anything yourself — if a number you want is not there, leave it out.

Aggregation task: grouped by ${plan.reduce_keys.map((rk) => `"${rk.key}"`).join(" + ")}, measured as ${typeof plan.measure === "string" ? "count" : `${plan.measure.op} of ${plan.measure.sum}`}.

Facts (computed in code):
${factsBlock}

Final aggregated data:
{FINAL_TABLE_JSON}

Output JSON only:
{
  "answer_text": "...",
  "chart_type": "${plan.chart_type}"
}

Be concise. Say what was counted/summed and which group is largest. Do not speculate or add new information. Output JSON only:`;
