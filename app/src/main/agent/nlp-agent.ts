/**
 * NLP Agent — ADR 006 SmartSearch
 *
 * `runAgentQuery` delegates to langgraph-agent.ts.
 * This file is kept for: checkOllama(), shared types.
 */

import type { AgentDef } from "../../../shared/message-record";
import type { AgentScope } from "./scope";
import type { ModelConn, ModelOptions } from "./llm-providers";

const OLLAMA_BASE = "http://localhost:11434";
const DEFAULT_MODEL = "qwen3.5:27b";

// ── Shared types ──────────────────────────────────────────────────────────────

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface AgentStep {
  type: "think" | "intent" | "sql" | "result" | "retry" | "error";
  label: string;
  detail?: string;
}

export interface AgentResponse {
  intent: string;
  response_type: "text" | "stat_card" | "bar_chart" | "pie_chart" | "line_chart" | "data_table" | "html_widget";
  answer_text: string;
  rows?: Record<string, unknown>[];
  widget_html?: string;   // model-authored HTML fragment, rendered in a sandboxed iframe
  sql?: string;
  error?: string;
  thinking?: string;
  agentSteps?: AgentStep[];
  /** The emails behind the answer, so the user can check it (the "View sources" link in AgentChat). */
  sources?: AnswerSources;
  /** Shown under the answer: what it could not cover, or which of its numbers could not be checked. */
  data_limitation?: string;
  /** Groups an agent put up for review (select_for_review), with their numbers — the chat shows them as a report. */
  selections?: Array<{ ids: string[]; label: string; needsCare: boolean; stats: import("../analytics").GroupStats }>;
}

/**
 * "counted": every email that went into the numbers, with the group it was counted under and the value read from it.
 * "found": the emails the search returned for a non-counting answer, best first. Ids only — the page looks the
 * emails up itself (`getSourceMails`), so no mail text travels with the answer.
 */
export interface AnswerSources {
  kind: "counted" | "found";
  items: Array<{ id: string; group?: string; value?: string }>;
  /** Emails looked at for a counted answer (some had nothing to count). */
  considered?: number;
}

// ── Ollama check ──────────────────────────────────────────────────────────────

export async function checkOllama(): Promise<{ available: boolean; models: string[] }> {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return { available: false, models: [] };
    const data = (await res.json()) as { models?: Array<{ name: string }> };
    return {
      available: true,
      models: (data.models ?? []).map((m) => m.name),
    };
  } catch {
    return { available: false, models: [] };
  }
}

// ── Cloud model check ──────────────────────────────────────────────────

export async function checkCloudModel(
  spec: { provider: string; model: string; apiKey?: string; baseUrl?: string | null },
): Promise<{ valid: boolean; options?: ModelOptions; error?: string }> {
  const { probeModel } = await import("./llm-providers");
  return probeModel(spec);
}

/** Forget a deleted chat session's LangGraph memory (loads the agent module on demand, like runAgentQuery). */
export async function forgetChatThread(sessionId: string): Promise<void> {
  const { forgetThread } = await import("./langgraph-agent");
  await forgetThread(sessionId);
}

// ── Agent entry point ─────────────────────────────────────────────────────────

export async function runAgentQuery(
  userMessage: string,
  conversationHistory: ChatMessage[],
  model: string = DEFAULT_MODEL,
  onEvent?: (ev: Record<string, unknown>) => void,
  signal?: AbortSignal,
  provider = "ollama",
  apiKey?: string,
  agent?: AgentDef | null,
  scope?: AgentScope | null,
  /** The chat session this question belongs to — its own LangGraph thread. */
  sessionId?: string,
  /** Base URL (OpenAI-compatible) and the model's probed request options. */
  conn?: ModelConn | null,
): Promise<AgentResponse> {
  const { runAppleMailAgent } = await import("./langgraph-agent");
  return runAppleMailAgent(userMessage, conversationHistory, model, onEvent as any, signal, false, provider, apiKey, agent, scope, sessionId, conn);
}
