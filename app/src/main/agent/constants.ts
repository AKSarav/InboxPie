/**
 * Centralized tunable constants for the agent pipelines (ReAct search + deep-aggregate).
 * Kept together, with the rationale for each value inline, instead of scattered magic
 * numbers so a future change to one is a one-line edit with its reasoning right there.
 */

// ── Deep-aggregate pipeline (graph.ts) ──────────────────────────────────────────

// For aggregation queries we need ALL results, not a limited candidate pool. Set to a
// very high number so recall fetches everything available in one pass.
export const DEEP_AGGREGATE_MAX_RESULTS = 50000;

// ── ReAct agent (langgraph-agent.ts, all-mail-tools.ts) ─────────────────────────────

// Agent step recursion cap for the ReAct loop.
export const REACT_RECURSION_LIMIT = 25;

// Full body content is expensive in tokens — attach it only to the top handful of
// results. Everything else still carries subject/sender/date/relevance, which is
// enough to count or list, just not to quote from.
export const SEMANTIC_SEARCH_CONTENT_CAP = 15;

// ── Deep-aggregate result cache (langgraph-agent.ts) ────────────────────────────

// Simple bound so a long-running session's cache can't grow unboundedly.
export const DEEP_AGGREGATE_CACHE_MAX = 50;
