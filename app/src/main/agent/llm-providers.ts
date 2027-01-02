/**
 * LLM provider factory — Ollama (local) and cloud: OpenAI, Anthropic, Google, and any OpenAI-compatible endpoint
 * (a base URL: Groq, OpenRouter, DeepSeek, a gateway…). The user adds models in Settings, each with its own key.
 *
 * API keys are decrypted in the main process and injected here — they never travel to the renderer.
 */

import { ChatOllama } from "@langchain/ollama";
import { ChatOpenAI } from "@langchain/openai";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const OLLAMA_BASE = "http://localhost:11434";

export type CloudProvider = "openai" | "anthropic" | "google" | "openai-compatible";
export const CLOUD_PROVIDERS: readonly CloudProvider[] = ["openai", "anthropic", "google", "openai-compatible"];

// Which local models support a separate "thinking" stream. Cached; populated by
// loadOllamaThinkingModels(). think:true ERRORS on non-thinking models, so we must gate it.
let _thinkingModels: Set<string> | null = null;

export async function loadOllamaThinkingModels(): Promise<void> {
  if (_thinkingModels) return;
  const found = new Set<string>();
  try {
    const tags = await (await fetch(`${OLLAMA_BASE}/api/tags`, { signal: AbortSignal.timeout(3000) })).json() as { models?: Array<{ name: string }> };
    await Promise.all((tags.models ?? []).map(async (m) => {
      try {
        const show = await (await fetch(`${OLLAMA_BASE}/api/show`, {
          method: "POST", body: JSON.stringify({ model: m.name }), signal: AbortSignal.timeout(3000),
        })).json() as { capabilities?: string[] };
        if ((show.capabilities ?? []).includes("thinking")) found.add(m.name);
      } catch { /* skip this model */ }
    }));
  } catch { /* ollama offline */ }
  _thinkingModels = found;
}

function isThinkingModel(model: string): boolean {
  return _thinkingModels?.has(model) ?? false;
}

/**
 * The request parameters a model accepts. Models differ (a reasoning model refuses temperature 0; some refuse tool calls
 * unless reasoning is off), and naming rules for that go stale with every new model — so a cloud model's options are
 * PROBED when it is tested or saved (`probeModel`) and stored with it. Absent = not sent (the model's default).
 */
export interface ModelOptions { temperature?: number | null; reasoning?: "none" | "low" | null }

/** How to reach a model beyond provider/name/key: an OpenAI-compatible base URL, and its probed options. */
export interface ModelConn { baseUrl?: string | null; options?: ModelOptions | null }

// For models saved before options were probed: the old name rule. gpt-5.x / o-series refuse tool calls over
// /v1/chat/completions unless reasoning effort is "none", and every agent call needs tools.
function legacyOptions(provider: string, model: string): ModelOptions {
  const reasoningModel = provider === "openai" && (/^o\d/.test(model) || model.startsWith("gpt-5")) && !model.startsWith("gpt-5-chat");
  return { temperature: 0, reasoning: reasoningModel ? "none" : null };
}

export function createLLM(
  provider: string,
  model: string,
  apiKey?: string,
  conn?: ModelConn | null,
): BaseChatModel {
  const o = conn?.options ?? legacyOptions(provider, model);
  const temperature = o.temperature != null ? { temperature: o.temperature } : {};
  switch (provider) {
    case "openai":
    case "openai-compatible":
      return new ChatOpenAI({
        model, apiKey, ...temperature,
        // Straight into the request body: LangChain's own `reasoning` field is dropped for any model name it does not
        // recognise as a reasoning model (o1/o3/gpt-5…), which would silently undo the probe for every newer model.
        ...(o.reasoning ? { modelKwargs: { reasoning_effort: o.reasoning } } : {}),
        ...(provider === "openai-compatible" ? { configuration: { baseURL: conn?.baseUrl ?? undefined } } : {}),
      });
    case "anthropic":
      return new ChatAnthropic({ model, apiKey, ...temperature });
    case "google":
      return new ChatGoogleGenerativeAI({ model, apiKey: apiKey!, ...temperature });
    default:
      // Large context window: the agent feeds the model up to ~50 search results, each with
      // ~1.5k chars of email body. At numCtx=6144 Ollama silently truncated that, so local
      // models never saw the amounts and could only list senders. 32k fits content-rich
      // results so a capable model (e.g. gpt-oss) can actually read + sum. Modern models
      // (gpt-oss, llama3.x, qwen2.5) support this; needs adequate RAM for the KV cache.
      // think:true only for thinking-capable models (else Ollama errors). Lets us stream the
      // model's reasoning live so the UI isn't silent during the (long) reasoning phase.
      return new ChatOllama({ model, baseUrl: OLLAMA_BASE, temperature: 0, numCtx: 32768, think: isThinkingModel(model) });
  }
}

/** Parameter sets to try, most deterministic first. */
const PROBES: Record<string, ModelOptions[]> = {
  openai: [{ temperature: 0 }, { temperature: 0, reasoning: "none" }, { reasoning: "none" }, {}, { reasoning: "low" }],
  anthropic: [{ temperature: 0 }, {}],
  google: [{ temperature: 0 }, {}],
};
PROBES["openai-compatible"] = PROBES.openai!;

const ping = tool(async () => "pong", { name: "ping", description: "Answer a ping.", schema: z.object({}) });

/** 4xx that no parameter change will fix: wrong key, no access, unknown model, rate limit. */
const isFatal = (e: unknown) => [401, 403, 404, 429].includes(Number((e as any)?.status ?? (e as any)?.response?.status));

/**
 * Find the parameters this model accepts: one tiny call per candidate set, with a tool bound because the agent needs
 * tool calling. The first set that works is returned (to be stored with the model). Saves nothing itself.
 */
export async function probeModel(spec: { provider: string; model: string; apiKey?: string; baseUrl?: string | null }): Promise<{ valid: boolean; options?: ModelOptions; error?: string }> {
  let first: string | undefined;
  for (const options of PROBES[spec.provider] ?? [{}]) {
    try {
      const llm = createLLM(spec.provider, spec.model, spec.apiKey, { baseUrl: spec.baseUrl, options });
      await llm.bindTools!([ping]).invoke("Reply with the single word OK.", { signal: AbortSignal.timeout(30_000) });
      return { valid: true, options };
    } catch (e) {
      first ??= (e as Error).message;
      if (isFatal(e)) break;
    }
  }
  return { valid: false, error: first };
}
