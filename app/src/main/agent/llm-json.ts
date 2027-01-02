/**
 * Shared helpers for asking a chat model for structured data.
 *
 * `askStructured` prefers the provider's structured output (constrained to a zod schema); if the model or
 * provider can't do that, or its reply doesn't fit, it asks once more in plain text and parses that
 * defensively. Used by the deep-aggregate relevance matcher and the search loop.
 */

import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { RunnableConfig } from "@langchain/core/runnables";
import { devLogPrompt, devLogResponse } from "./dev-telemetry";

/**
 * Removes half-characters: cutting text with slice() can split an emoji (a UTF-16 surrogate pair) in two, and providers
 * reject a request holding the lone half as invalid JSON (400 "failed to parse JSON value"). Apply to any text that
 * goes to a model.
 */
export const wellFormed = (s: string): string =>
  s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");

// ── JSON hardening (only used when the model can't do structured output) ───────

/**
 * Makes a model's almost-JSON parseable without changing what it says: raw control characters inside strings
 * are escaped (the classic "Bad control character in string literal"), line and block comments outside
 * strings are dropped, and trailing commas are removed. String-aware, so a "https://…" value is left alone.
 */
export function sanitizeJsonText(src: string): string {
  // Pass 1: fix strings, drop comments.
  let pass1 = "";
  let inString = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (inString) {
      if (c === "\\") { pass1 += c + (src[i + 1] ?? ""); i++; continue; }
      if (c === '"') { inString = false; pass1 += c; continue; }
      if (c === "\n") { pass1 += "\\n"; continue; }
      if (c === "\r") { pass1 += "\\r"; continue; }
      if (c === "\t") { pass1 += "\\t"; continue; }
      if (c < " ") continue;                                  // any other control character
      pass1 += c;
      continue;
    }
    if (c === '"') { inString = true; pass1 += c; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; pass1 += "\n"; continue; }
    if (c === "/" && src[i + 1] === "*") { const end = src.indexOf("*/", i + 2); i = end === -1 ? src.length : end + 1; continue; }
    pass1 += c;
  }
  // Pass 2: drop trailing commas (now that comments can't hide the closing bracket).
  let out = "";
  inString = false;
  for (let i = 0; i < pass1.length; i++) {
    const c = pass1[i]!;
    if (inString) {
      if (c === "\\") { out += c + (pass1[i + 1] ?? ""); i++; continue; }
      if (c === '"') inString = false;
      out += c;
      continue;
    }
    if (c === '"') inString = true;
    if (c === ",") {
      let j = i + 1;
      while (j < pass1.length && /\s/.test(pass1[j]!)) j++;
      if (pass1[j] === "}" || pass1[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** Finds the first balanced `{...}` block in text — handles prose and fences around the JSON. */
export function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0, inString = false, escape = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (escape)                  { escape = false; continue; }
    if (c === "\\" && inString)  { escape = true;  continue; }
    if (c === '"')               { inString = !inString; continue; }
    if (inString)                continue;
    if (c === "{")               depth++;
    else if (c === "}")          { if (--depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}

/** Normalises a LangChain AIMessage's `content` (string | content-block array) to plain text. */
export function extractResponseText(response: { content: unknown }): string {
  return typeof response.content === "string"
    ? response.content
    : Array.isArray(response.content)
      ? response.content.map((c: any) => (typeof c === "string" ? c : c?.text ?? "")).join("")
      : String(response.content);
}

/** Parse a model's text reply into an object, or throw with the specific reason. */
export function parseModelJson(text: string): unknown {
  const jsonStr = extractFirstJsonObject(text);
  if (!jsonStr) {
    const preview = text.replace(/\s+/g, " ").trim().slice(0, 120);
    throw new Error(`The model's reply contained no JSON${preview ? ` (it said: "${preview}")` : " (empty reply)"}`);
  }
  try {
    return JSON.parse(sanitizeJsonText(jsonStr));
  } catch (err) {
    throw new Error(`The model's reply was not valid JSON: ${(err as Error)?.message ?? String(err)}`);
  }
}

/**
 * One model call that must return `schema`-shaped data. Prefers the provider's structured output (constrained
 * to the schema); if the model or provider can't do that, or its reply doesn't fit, it asks once more in plain
 * text (`jsonPrompt`) and parses that defensively. Throws — with a specific reason — only when neither works,
 * because an empty result is otherwise indistinguishable from "nothing to extract".
 */
export async function askStructured(
  llm: BaseChatModel, task: string, schema: unknown, prompt: string, jsonPrompt: string, config?: RunnableConfig,
): Promise<unknown> {
  prompt = wellFormed(prompt);
  jsonPrompt = wellFormed(jsonPrompt);
  let structuredFailure: string | undefined;
  if (typeof (llm as any).withStructuredOutput === "function") {
    try {
      devLogPrompt(task, prompt);
      const runnable = (llm as any).withStructuredOutput(schema, { name: task.replace(/\W+/g, "_") });
      const out = await runnable.invoke(prompt, config);
      devLogResponse(task, JSON.stringify(out));
      if (out && typeof out === "object") return out;
      structuredFailure = "empty structured reply";
    } catch (err) {
      structuredFailure = (err as Error)?.message ?? String(err);
      console.warn(`[InboxPie LLM] Structured output failed for ${task} (${structuredFailure.slice(0, 160)}) — retrying as plain JSON`);
    }
  }

  devLogPrompt(`${task} (json)`, jsonPrompt);
  let text: string;
  try {
    text = extractResponseText(await llm.invoke(jsonPrompt, config));
  } catch (err) {
    throw new Error(`LLM request failed: ${(err as Error)?.message ?? String(err)}`);
  }
  devLogResponse(`${task} (json)`, text);
  try {
    return parseModelJson(text);
  } catch (err) {
    const why = (err as Error).message;
    throw new Error(structuredFailure ? `${why} (structured output also failed: ${structuredFailure.slice(0, 120)})` : why);
  }
}
