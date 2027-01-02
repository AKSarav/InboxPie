# InboxPie Agent Architecture

> **Current state (Dec 2026):** InboxPie reads mail over **IMAP only**, and AgentChat has **no index**. The vector
> index (LanceDB, embeddings, reranker), the Virtual Box, tags and the categoriser were removed, and so were the Apple
> Mail and Thunderbird providers. Questions search all mail of the account: subject/sender/domain in SQLite FTS5, body
> text on the mail server (Gmail `X-GM-RAW`, IMAP `SEARCH BODY`) and in bodies already read, through the model-driven
> search loop in `src/main/agent/deep-aggregate/find-all.ts`. Sections below that describe the removed pieces are history.

How the InboxPie chat agent answers a question: routing, search, the agentic field reader, counting and the final answer.

## Table of Contents

1. [Overview](#overview)
2. [Query Routing](#query-routing)
3. [ReAct Fallback Loop](#react-fallback-loop)
4. [Aggregation Pipeline](#aggregation-pipeline)
5. [Search & Recall](#search--recall)
6. [Planning Phase](#planning-phase)
7. [Branch: Agentic Field Reading](#branch-agentic-field-reading)
8. [Indexing: Embed and Categorise](#indexing-embed-and-categorise)
9. [Agent Personas (Agent Hub)](#agent-personas-agent-hub)
10. [Tag Scope](#tag-scope)
11. [All-Mail Source (no index)](#all-mail-source-no-index)

---

## Overview

InboxPie uses **agentic RAG, by meaning end to end**. Hybrid search finds candidate emails; the model narrows them by
kind of email; for each email, embeddings pick the passages closest to the question, and the model reads those short
snippets to record one value per email. Code does all the counting. There are no extraction patterns (regex) anywhere:
a pattern that "matches" can match the wrong thing, and that failure does not show.

> **A model never sees whole emails.** It sees the question, one line per kind of email, and at most 300 characters
> per email. Code does every count.

Values are cached per (email, field), so a second question about the same field makes no model call.

There is no knowledge graph. An older design sent 2,000 characters of every email to the model at index time and
stored the facts it extracted as graph nodes. It recorded few of the facts the mail actually stated, so it was removed
along with its Galaxy and Ontology pages (see [ADR 007](../adr/007-llm-knowledge-graph-clusters.md), superseded).

Every question goes to the aggregation pipeline first. The Planner, a model that reads the question, decides whether
the question is a count, sum, ranking or breakdown (`fits_aggregation`). If it is not, for example "what did John say
about the meeting", or if the pipeline fails, the question falls through to the ReAct agent.

```mermaid
graph LR
    A["User Query"] --> B["Aggregation Pipeline<br/>Planner decides fits_aggregation"]
    B -->|true| C["Plan → Recall → Read fields → Count"]
    B -->|false, or failure| D["ReAct Agent<br/>Fallback"]
    C --> E["Final Answer<br/>Chart + Table"]
    D --> E
```

---

## Query Routing

The entry point is `runAppleMailAgent()` in `langgraph-agent.ts`:

```mermaid
graph TD
    A["runAppleMailAgent<br/>userMessage, provider"] --> E["runDeepAggregationPipeline<br/>(always attempted first)"]
    E -->|fits_aggregation=true,<br/>pipeline succeeds| F["Return AgentResponse"]
    E -->|NotAggregationError<br/>or any pipeline failure| D["ReAct Agent Fallback"]
    D --> F
```

An identical-question cache sits in front of the pipeline (`_deepAggregateCache` in `langgraph-agent.ts`). Its key is
`(provider, model, question)` plus the tag scope and the persona. A rescan or reset bumps `lanceStore.indexVersion`, so
an old entry simply misses.

---

## ReAct Fallback Loop

This handles general questions, searches, and any question the pipeline could not answer.

```mermaid
graph LR
    A["User Question"] --> B["ReAct Agent<br/>Tools: semantic_search<br/>aggregate_stats<br/>final_answer"]
    B --> C["Agent Loop"]
    C --> D{Tool}
    D -->|semantic_search| E["Ranked snippets<br/>reranked if available"]
    D -->|aggregate_stats| F["Metadata stats<br/>top_senders, top_domains…"]
    D -->|final_answer| G["AgentResponse<br/>chart_type + text"]
    E --> C
    F --> C
```

| Tool | Purpose | Output |
|------|---------|--------|
| `semantic_search` | Find emails by meaning or topic | Top-k ranked snippets |
| `aggregate_stats` | Counts and rankings over metadata (sender, domain, folder, date) | Statistics; no bodies |
| `final_answer` | Always called; formats the response | AgentResponse with chart type |

---

## Aggregation Pipeline

A LangGraph `StateGraph` (`deep-aggregate/graph.ts`) runs five steps in a straight line. The file name `graph.ts`
refers to LangGraph's state graph, not a knowledge graph.

```mermaid
graph LR
    A["Question"] --> B["PLANNER"]
    B -->|Plan| C["RECALL"]
    C -->|Mail IDs| D["BRANCH<br/>match → read fields → count"]
    D -->|Groups| E["REDUCE"]
    E --> F["SUMMARIZER"]
    F --> G["AgentResponse<br/>rows + chart_type"]
```

| Node | Model call? | What it does |
|------|-------------|--------------|
| Planner | yes | Turns the question into a plan: search query, keyword, filters, grouping keys, measure, chart |
| Recall | no (embedding only) | Hybrid search, plus exhaustive keyword search, plus tag scope, gives the pool of emails |
| Branch | sometimes | Drops unrelated emails, reads each grouping field from the emails' own text, then counts in code |
| Reduce | no | Sorts the groups and keeps the top N |
| Summarizer | yes | Writes the answer text from the finished table; it never changes the numbers |

### State

```typescript
{
  question: string
  history: ChatTurn[]        // earlier turns; read only by the planner
  plan: Plan | null
  mailIds: string[]          // recall result
  partials: Aggregate        // group key → { count, sum, max, min }, written once by branch
  agentSteps: AgentStep[]    // the Thinking panel (appends)
  answer: AgentResponse | null
}
```

---

## Search & Recall

The Recall node collects every relevant email. Missing one means a wrong count.

```mermaid
graph TD
    A["Search Query"] --> B["Embed Query"]
    B --> C["Hybrid Search<br/>Vector + BM25 (RRF)"]
    A --> D["Exhaustive Keyword Search<br/>full-text scan, fuzzy, no top-K<br/>(only if the plan has a keyword)"]
    C --> E["Union by ID"]
    D --> E
    E --> F["Pool → Branch"]
```

- **Hybrid search** combines vector similarity and BM25 using reciprocal rank fusion, then reranks with a cross-encoder when one is available. On its own it is limited to the top-K results.
- **Exhaustive keyword search** runs only when the planner sets `keyword`. It scans the full text with fuzzy matching (edit distance ≤ 2) and returns every email that contains the term, with no top-K limit.
- **`restrict_to_keyword`**: when the question names one specific value ("Eastfield toll plaza", "emails from John"), only exact keyword matches are used.
- Both searches are capped at 50,000 results per request, and a warning is logged if the cap is hit.

---

## Planning Phase

The Planner turns the question into a **plan**: a small, fixed shape that the code then carries out.

```mermaid
graph LR
    A["Question + recent turns"] --> P["Planner LLM"]
    B["Known fields<br/>(from mail_fields)"] --> P
    C["Index profile<br/>domains, folders, years"] --> P
    P --> D["Plan (JSON)"]
```

**Plan (`PlanSchema`, `deep-aggregate/prompts.ts`):**

```typescript
{
  fits_aggregation: boolean        // false → NotAggregationError → ReAct fallback
  task_summary: string
  search_query: string             // natural-language recall query
  keyword: string                  // literal term for the exhaustive scan ("KESTag"), or ""
  restrict_to_keyword: boolean     // only exact keyword matches
  filters: { year_from?, year_to?, domain? }
  reduce_keys: Array<{ key: string, type: EntityType }>   // grouping fields, in question order
  measure: "count" | { op: "sum"|"mean"|"highest"|"lowest", sum: string, sum_type: "AMOUNT"|"DATE" }
  chart_type: "pie_chart" | "bar_chart" | "line_chart" | "data_table" | "stat_card"
}
```

- **`key` is the field in the user's own words** ("country", "toll plaza"). The branch step reads exactly that field from the text.
- **`type` is only a hint.** The one that matters is `DATE`: a DATE key is the email's own date, not something read from the text.
- **The planner sees known fields** (`buildFieldsBlock`, `schema.ts`): fields this account has already read, with counts (`country: 517 emails`). Reusing a known name means a cache hit.
- More than one `reduce_keys` entry joins into one composite group key (`" · "`, `REDUCE_KEY_JOINER`). Reduce and Summarizer split it back into columns.
- `op` (sum, mean, highest or lowest) is always computed in code from the per-email values, never by the model.

---

## Branch: Agentic Field Reading

`branchNode` (`deep-aggregate/graph.ts`) is where the agentic RAG happens.

```mermaid
graph TD
    P["Pool from Recall"] --> DF["Date pre-filter<br/>(plan year range)"]
    DF --> M{"Tag selected?"}
    M -->|no| RM["Kind check<br/>one line per kind of email"]
    M -->|yes| X
    RM --> X["extractField()<br/>per non-DATE key + AMOUNT measure"]
    X --> C1["1. Cache<br/>mail_fields"]
    C1 -->|missing| C2["2. Snippets by meaning<br/>subject + closest passages, ≤ 300 chars"]
    C2 --> C3["3. Model reads snippets<br/>40 emails per call, record_value"]
    C1 --> ACC["Count in code<br/>accumulate()"]
    C3 --> ACC
```

### Kind check (narrowing the pool)

With **no tag selected**, the pool can be the whole account. `keepRelevantMails` (`relevance.ts`) groups it by **kind of
email** (sender domain + subject pattern, `template.ts`) and shows the model one line per kind:
`sender | two example subjects | number of emails | date span`, never a body, 150 kinds per call. The model keeps the
kinds whose emails are **records** of what is counted (confirmations, transactions, alerts) and drops kinds that are only
on the same topic (recommendations, digests, newsletters, marketing). For "jobs I applied to", that keeps application
confirmations and drops job alerts. It is skipped for pools over 20,000 emails or when `restrict_to_keyword` is set. If it
fails or keeps nothing, the whole pool is used. **Inside a tag it is skipped**, because the user already chose that set.

### Reading a field (`agent/extract/extract-field.ts`)

`field` is the plan's key, normalised (`"Countries"` becomes `"country"`).

1. **Cache.** Look up `mail_fields(mailbox_id, mail_id, field, value)`. Emails that already have a value skip
   everything below. A `''` value means "this kind of email does not state the field" and is not asked again.
2. **Snippets by meaning.** Each email's snippet is its subject plus its passages closest to "field: question" (see
   below), at most 300 characters. An email with no stored body is read from its **subject**.
3. **The model reads them.** 40 snippets per call, 3 calls in parallel; the model calls `record_value` once for each
   email that states the field. At most 600 emails per field per question; the rest are reported as not read.
4. **Save.** Values go to `mail_fields`. Misses are not cached — the value may sit outside the snippet — so a later
   question looks again.

**Snippets are chosen by meaning** (`passages.ts`). Each body is cut into passages of ≤ 200 characters on line
boundaries and embedded with the local model, at index time or on first need, stored in `mail_passages`. A mail's snippet
is its subject, then its passages closest to "field: question", as many as fit in 300 characters. This works whether or
not the field's word appears in the email ("job" vs "Senior Engineer – Platform Team"). If the embedding model is
unavailable, a keyword snippet is used instead (`snippet.ts`).
### Counting

For each email, `branchNode` builds the group key from its values, joined with `" · "`, and calls `accumulate`
(`tools.ts`). Code owns all arithmetic:

- a **DATE key** is the email's own date, bucketed by month (or by year or day if the key says so);
- a **DATE measure** is that date as YYYYMMDD (`highest` = most recent, `lowest` = earliest);
- an **AMOUNT measure** is parsed from the extracted value.

An email that is missing any dimension is skipped. An email with no text at all is reported as not read.

### What the user sees

The Thinking panel shows one step per field, for example:

```
Read "country": 517 of 517 emails — 0 remembered, 509 read by the model
```

If some emails were not read, the step says so ("… were not read (no text, over the per-question limit, or the model call failed)").

### What the model receives, per question

| Step | Sent to the model |
|------|-------------------|
| Planner | question, recent turns, known field names with counts, index profile |
| Kind check | one line per kind of email: sender, 2 example subjects, count, dates (no tag selected) |
| Snippet reader | ≤ 300-char snippet per email (subject + closest passages), ≤ 600 per field |
| Summarizer | the finished table and the question |

A repeated field makes no snippet call at all.

### Limits

- Only emails whose body is stored (Virtual Box) can be read past the subject.
- Free-form email with no repeated structure goes to the snippet reader, which sees at most 300 characters and can miss a
  fact stated elsewhere in the email.
- Cost grows with the narrowed pool: 1 call per 40 emails the first time a field is asked, none after (cache).

---

## Indexing: Embed and Categorise

Indexing a Virtual Box email has two phases (`index-run.ts`, `ipc/handlers.ts`):

1. **Embed**: the email goes into LanceDB for hybrid search.
2. **Categorise** (`agent/categoriser.ts`): in batches of 20, the model sees sender, subject and the first 600
   characters of each email and picks **one** category: Finance, Shopping, Travel, Work, Newsletters, Social, Tech,
   Healthcare, Food, Utilities, Real Estate, or General. Any answer below `high` confidence becomes General.
   - The category becomes the email's `auto` tag, so `@Finance` works in AgentChat.
   - A tag the user removed is never put back (`mail_tag_exclusions`).
   - A failed batch stays pending for Retry. Three failed batches in a row stop the run.

Nothing is extracted at index time. Fields are read only when a question needs them (above). Categorise progress is
stored in `mails.graph_indexed` and `mails.graph_ontology`; the column names are left over from the old graph design.

---

## Agent Personas (Agent Hub)

> **Status: built, held back.** Personas sit behind `FEATURES.agents` in `shared/features.ts`, which is currently `false`.
> There is no Agents nav item and no agents in the `/` picker, `agentId` is ignored, and the agent IPC actions do nothing.
> Re-run the evals before enabling it.

A **persona** is a named set of Markdown instructions ("Finance Tracker", "Subscription Hunter", or one the user writes),
picked in AgentChat with `/`.

```mermaid
graph LR
    U["User picks /finance"] --> H["chatQuery {agentId}"]
    H --> S["agent-store.getAgent(id)"]
    S --> P["buildPersonaBlock()"]
    P -->|Summarizer prompt only| C["Aggregation Pipeline"]
    P -->|appended to system prompt| D["ReAct Fallback"]
```

| Stage | Persona applied? | Why |
|-------|------------------|-----|
| Planner | No | Must turn the question into the same plan every time |
| Recall / Branch | No | Reading and counting belong to code; a persona must not change what is counted |
| **Summarizer** | **Yes** | Shapes only the wording of `answer_text`; numbers and JSON shape are fixed |
| **ReAct system prompt** | **Yes** | Role, focus and style for free-form answers |

- Persona instructions are capped at 8,000 characters (`MAX_INSTRUCTIONS_CHARS`).
- The cache key includes `personaCacheKey(agent)`.
- Built-in personas live in code (`agent-store.ts`, `builtin:*`). Custom personas live in the `agents` table.

---

## Tag Scope

A chat can be limited to **Virtual Box emails that carry one or more tags** (`@Investments`). Scope controls which
emails the agent may see.

```mermaid
graph LR
    U["@Investments"] --> H["chatQuery {tags}"]
    H --> S["buildAgentScope()<br/>tags → Virtual Box mail ids"]
    S -->|"id IN (…) pre-filter + row check"| R["Recall / semantic_search /<br/>aggregate_stats / profiles"]
    S -->|"tags"| B["Branch: matcher skipped"]
    S -->|"fingerprint"| C["Repeat-question cache key"]
```

- **One filter on every path.** Every LanceDB read gets the scope as an `id IN (…)` pre-filter, so the top-K is taken inside the scope. The rows that come back are checked again. `lance-scope.test.ts` guards against leaks.
- **SQLite is the source of truth.** An email is in scope if it is tagged and still in Virtual Box.
- **Accounts never share data.** `mail_fields` is keyed by `mailbox_id`; `mail_passages` belongs to its mail. Account reset and delete clear both.
- **Planner and Summarizer see the narrower set.** The index profile is computed for the scope, and the Summarizer is told the answer covers only the tagged emails.
- **Tagging does not index.** If none of the tagged emails are indexed, the reply says to press Sync New.

---

## All-Mail Source (no index)

AgentChat has a source switch: **All mail · AI search** (default) or **Virtual Box · index** (everything above).
All mail asks over every email of the account with **no embeddings**:

```mermaid
graph LR
    P["Planner<br/>+ search_terms, value_hints"] --> F["find-all.ts<br/>FTS5 on subject/sender/domain"]
    F --> K["keepRelevantMails<br/>model picks kinds"]
    K -->|"none kept"| R["model writes new words<br/>(≤ 2 more rounds)"] --> F
    K --> X["extractField (allMail)<br/>fetch missing bodies → keyword snippet ≤300 chars"]
    X --> A["count in code → Summarizer"]
```

- **Search:** `mails_fts` (FTS5, external content on `mails`, kept by triggers) via `searchMailsMeta`; LIKE where FTS5 is missing (plain Node in tests). Terms are always quoted.
- **Bodies:** fetched on demand through `fetchContentForEmails` and kept in `mails.body_text`, like Virtual Box bodies.
- **Snippets:** the keyword picker (`snippetFor`) led by the planner's `value_hints`, no passage embeddings.
- **One named value** (`restrict_to_keyword`): the kind is found by metadata, then bodies are checked for the keyword (`filterMailsByBody`).
- **ReAct fallback:** same tool names, backed by SQLite (`all-mail-tools.ts`): metadata rows for up to 100 hits, a ≤300-char excerpt for the top 15.
- **Limits:** 600 emails read per field per question; text that only a body states, under a generic subject, is not found — use the Virtual Box for that.

---

## Error Handling & Fallback

| Failure | What happens |
|---------|--------------|
| `fits_aggregation: false` | `NotAggregationError` → ReAct fallback |
| Planner JSON invalid | Output is normalised (casing, stringified JSON, defaults); otherwise falls back to ReAct |
| Recall empty | ReAct fallback |
| Kind check fails or keeps nothing | Whole pool is used |
| Embedding model unavailable | Keyword snippets are used instead |
| Snippet call fails | Those emails are reported as not read and are not cached |
| Any other pipeline exception | Logged; ReAct fallback |

---

## Performance Characteristics

| Situation | Model calls (besides Planner + Summarizer) |
|-----------|--------------------------------------------|
| Field already read for these emails | 0 |
| New field | 1 per 40 emails of the narrowed pool, 3 in parallel, up to 15 calls (600 emails) |
| No tag selected | + kind check: 1 per 150 kinds of email (pools ≤ 20,000) |

The first question on an account also embeds passages for the emails it reads that were indexed before passages
existed — local, one-off. A repeat question sends no email content at all.

---

## Example: "List countries and their number of attacks"

```mermaid
graph TD
    A["Question"] --> P["Planner<br/>reduce_keys=[country]<br/>measure=count<br/>keyword=Wordfence"]
    P --> R["Recall<br/>517 emails"]
    R --> K["Kind check<br/>1 kind: Wordfence lockout alerts → keep"]
    K --> X["extractField('country')"]
    X --> S["Per email: subject + passage closest to 'country'<br/>e.g. 'User location: Halle, Germany'"]
    S --> C["Model reads 40 snippets per call<br/>13 calls"]
    C --> A2["accumulate per country"]
    A2 --> RD["Reduce → Summarizer<br/>bar chart"]
```

Asking "which user location had the highest count" next reuses the cached `country` values, so the branch step makes no model call.

---

## Key Design Principles

| Principle | Implementation |
|-----------|----------------|
| **Minimal mail to the model** | At most 300 characters per email, never whole bodies; one line per kind for narrowing |
| **Meaning, not patterns** | Passages chosen by embeddings; values read by the model; no regex extraction |
| **Model never does arithmetic** | Counts, sums, means, highest and lowest all come from `accumulate` in code |
| **Read once, reuse** | `mail_fields` caches values per account; `mail_passages` caches passage embeddings |
| **Exhaustive search** | The keyword-triggered full-text scan avoids losing emails to the ANN top-K limit |
| **Visible work** | The Thinking panel shows the kinds kept, how many emails were read and how many were not |
| **Fallback** | Pipeline failures fall back to the ReAct agent |

---

## References

- `app/src/main/agent/langgraph-agent.ts`: entry point, routing, ReAct fallback, repeat-question cache
- `app/src/main/agent/deep-aggregate/graph.ts`: pipeline nodes (planner, recall, branch, reduce, summarizer)
- `app/src/main/agent/deep-aggregate/prompts.ts`: `PlanSchema`, Planner and Summarizer prompts
- `app/src/main/agent/deep-aggregate/schema.ts`: `buildFieldsBlock` (known fields for the planner)
- `app/src/main/agent/deep-aggregate/relevance.ts`: kind check (no tag selected)
- `app/src/main/agent/deep-aggregate/tools.ts`: `accumulate()`, `pickValue()`
- `app/src/main/agent/extract/extract-field.ts`: cache → snippets by meaning → model reads them
- `app/src/main/agent/extract/template.ts`: kind of email (sender domain + subject skeleton)
- `app/src/main/agent/extract/passages.ts`: passages per email and meaning-based snippets
- `app/src/main/agent/extract/snippet.ts`: line cleaning and the keyword snippet fallback
- `app/src/main/agent/categoriser.ts`: phase 2 of indexing (one category per email, used as its auto tag)
- `app/src/main/db/inboxpie-db.ts`: `mail_fields`, `mail_passages`, `getKnownFields`
- `app/src/main/agent/scope.ts`: tag scope (`buildAgentScope()`)
- `app/src/main/db/lance-store.ts`: hybrid and exhaustive search, `IdScope`, `indexVersion`
- `app/src/main/agent/agent-store.ts`: Agent Hub personas
- `app/src/main/agent/llm-json.ts`: structured-output helper (`askStructured`) and JSON repair
- `app/src/main/agent/langfuse-telemetry.ts`: optional self-hosted Langfuse tracing
