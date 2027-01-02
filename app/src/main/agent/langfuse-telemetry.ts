/**
 * Optional LLM tracing via a self-hosted Langfuse instance — an alternative to scrolling
 * console output for inspecting prompts/responses/tool calls across a multi-step agent
 * run (planner → recall → branch → worker batches → reduce → summarizer, or a ReAct
 * search loop). Purely additive to dev-telemetry.ts's console logging, which stays the
 * zero-setup default; this is for whoever wants a real trace tree and has a Langfuse
 * instance to point it at.
 *
 * Off unless a contributor explicitly sets LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, AND
 * LANGFUSE_BASE_URL (e.g. http://localhost:3000 for `docker compose up` self-hosted
 * Langfuse). Never active in a packaged build regardless of env vars, and deliberately
 * requires LANGFUSE_BASE_URL rather than falling back to the SDK's own default (Langfuse
 * Cloud) — this project's privacy stance is "nothing leaves the device," so tracing must
 * never silently point at a remote host a contributor didn't explicitly configure.
 */

import { app } from "electron";
import type { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { initTracing, flushTracing, OTEL_ENABLED } from "../tracing";

export const LANGFUSE_ENABLED =
  !app.isPackaged &&
  !!process.env.LANGFUSE_PUBLIC_KEY &&
  !!process.env.LANGFUSE_SECRET_KEY &&
  !!process.env.LANGFUSE_BASE_URL;

/**
 * Returns a fresh CallbackHandler for one pipeline run, or undefined when tracing isn't
 * configured — callers spread it into `callbacks` unconditionally either way:
 * `callbacks: [handler].filter(Boolean)`. The handler only creates OpenTelemetry spans; where
 * they go (Langfuse, an OTLP collector such as SigNoz, or both) is decided in tracing.ts.
 */
export async function makeLangfuseHandler(
  tags: string[],
  traceMetadata?: Record<string, unknown>,
): Promise<BaseCallbackHandler | undefined> {
  if (!LANGFUSE_ENABLED && !OTEL_ENABLED) return undefined;
  await initTracing();
  const { CallbackHandler } = await import("@langfuse/langchain");
  return new CallbackHandler({ tags, traceMetadata });
}

/** Call after a pipeline run completes so its trace shows up immediately, not on the next batched flush. */
export const flushLangfuse = flushTracing;
