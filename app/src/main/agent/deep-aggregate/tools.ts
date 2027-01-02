/**
 * The arithmetic of an aggregation. A model never adds, sums, or combines numbers — it only ever reads values;
 * everything here is plain code.
 */

import type { Plan } from "./prompts";

export interface PartialAgg {
  count: number;
  sum: number;
  max: number;
  min: number;
}

export function accumulate(target: Record<string, PartialAgg>, key: string, value: number): void {
  if (!target[key]) target[key] = { count: 0, sum: 0, max: -Infinity, min: Infinity };
  const a = target[key];
  a.count += 1;
  a.sum += value;
  if (value > a.max) a.max = value;
  if (value < a.min) a.min = value;
}

// Merges two batches' partial aggregates for the same key — the one place cross-batch
// merging happens, so the one place that needs to know how to combine every field.
export function aggregateReducer(
  left: Record<string, PartialAgg> = {},
  right: Record<string, PartialAgg> = {},
): Record<string, PartialAgg> {
  const merged = { ...left };
  for (const [key, rval] of Object.entries(right)) {
    if (!merged[key]) {
      merged[key] = rval;
    } else {
      merged[key] = {
        count: merged[key].count + rval.count,
        sum: merged[key].sum + rval.sum,
        max: Math.max(merged[key].max, rval.max),
        min: Math.min(merged[key].min, rval.min),
      };
    }
  }
  return merged;
}

// Derives the single number a plan actually asked for from a group's accumulated facts.
// This is the only place "which arithmetic operation" is decided — never the LLM's job.
export function pickValue(agg: PartialAgg, plan: Plan): number {
  if (plan.measure === "count") return agg.count;
  switch (plan.measure.op) {
    case "mean":    return agg.count > 0 ? agg.sum / agg.count : 0;
    case "highest": return agg.max;
    case "lowest":  return agg.min;
    default:        return agg.sum; // "sum"
  }
}

// A DATE measure is carried as a sortable YYYYMMDD integer so Math.max/Math.min in accumulate work unchanged.
// This converts that integer back into a readable date for display — deterministic code, never the LLM's job.
export function formatYYYYMMDD(value: number): string {
  const s = String(Math.trunc(value));
  if (s.length !== 8) return String(value); // not a valid YYYYMMDD — show raw rather than guess
  const year = s.slice(0, 4);
  const month = Number(s.slice(4, 6));
  const day = Number(s.slice(6, 8));
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthName = MONTHS[month - 1];
  if (!monthName || day < 1 || day > 31) return String(value);
  return `${day} ${monthName} ${year}`;
}
