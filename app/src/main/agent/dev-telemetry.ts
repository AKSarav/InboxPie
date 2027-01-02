/**
 * Dev-only telemetry: full LLM prompts/responses, tool calls, and every graph
 * node/edge created — printed to stdout so agent behavior is fully inspectable
 * while developing. Silent automatically in a packaged/dist build; no flag or
 * env var to remember, no perf cost in production.
 */

import { app } from "electron";

const ENABLED = !app.isPackaged;

function timestamp(): string {
  return new Date().toISOString().split("T")[1]!.replace("Z", "");
}

function divider(label: string): string {
  return `\n──────── ${label} @ ${timestamp()} ────────`;
}

/** Short one-line event — call counts, phase transitions, etc. */
export function devLog(tag: string, ...args: unknown[]): void {
  if (!ENABLED) return;
  console.log(`[dev:${tag}]`, ...args);
}

/** Full, untruncated prompt text sent to an LLM. */
export function devLogPrompt(tag: string, prompt: string): void {
  if (!ENABLED) return;
  console.log(`${divider(`${tag} PROMPT`)}\n${prompt}`);
}

/** Full, untruncated raw response text received from an LLM. */
export function devLogResponse(tag: string, response: string): void {
  if (!ENABLED) return;
  console.log(`${divider(`${tag} RESPONSE`)}\n${response}`);
}

/** A tool call's full input (call at tool-start) or full output (call at tool-end). */
export function devLogTool(toolName: string, phase: "input" | "output", value: unknown): void {
  if (!ENABLED) return;
  console.log(`${divider(`TOOL ${phase.toUpperCase()}: ${toolName}`)}`);
  console.log(value);
}

/** A graph node created/updated during entity extraction. */
export function devLogNode(id: string, label: string, type: string): void {
  if (!ENABLED) return;
  console.log(`[dev:graph] + NODE  [${type}] "${label}" (${id})`);
}

/** A graph edge (relationship triplet) created during entity extraction. */
export function devLogEdge(subjectLabel: string, predicate: string, objectLabel: string): void {
  if (!ENABLED) return;
  console.log(`[dev:graph] + EDGE  "${subjectLabel}" -[${predicate}]-> "${objectLabel}"`);
}
