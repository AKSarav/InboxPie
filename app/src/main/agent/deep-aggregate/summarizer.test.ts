import { describe, it, expect, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

import { summarizerNode, summaryFacts } from "./graph";

const plan = {
  fits_aggregation: true, task_summary: "Spend by company", search_query: "", keyword: "", restrict_to_keyword: false,
  search_terms: [], value_hints: [], filters: {}, reduce_keys: [{ key: "company", type: "ORG" }],
  measure: { op: "sum", sum: "amount", sum_type: "AMOUNT" }, chart_type: "bar_chart",
} as any;
const state = (over: Record<string, unknown> = {}) => ({
  question: "How much did I spend per company?", plan, findNote: "", considered: 5,
  partials: { Amazon: { count: 2, sum: 300, max: 200, min: 100 }, Swiggy: { count: 1, sum: 45, max: 45, min: 45 } },
  sources: { Amazon: [{ id: "a1" }, { id: "a2" }], Swiggy: [{ id: "s1" }] },
  agentSteps: [], ...over,
}) as any;

/** A summarizer model that says `replies` in turn, recording each conversation it was given. */
function model(replies: string[]) {
  const seen: unknown[][] = [];
  return { seen, llm: { invoke: async (msgs: unknown[]) => { seen.push(msgs); return { content: JSON.stringify({ answer_text: replies[seen.length - 1] ?? replies.at(-1) }) }; } } as any };
}

describe("the summarizer can't make up numbers", () => {
  it("computes the facts in code — counts, groups, total, largest — and hands them over", () => {
    const f = summaryFacts(plan, { Amazon: 300, Swiggy: 45 }, { Amazon: [1, 2], Swiggy: [3] }, 5);
    expect(f.block).toContain("emails counted in this table: 3 (of 5 looked at)");
    expect(f.block).toContain("total across all groups: 345");
    expect(f.block).toContain("largest group: Amazon = 300");
    expect(f.sentence).toBe("Counted 3 emails in 2 groups; total amount: 345. Largest: Amazon (300), Swiggy (45).");
  });

  it("keeps an answer whose numbers all come from the table or the facts", async () => {
    const m = model(["3 emails: Amazon 300, Swiggy 45 — 345 in total."]);
    const out: any = await summarizerNode(state(), m.llm, () => {});
    expect(out.answer.answer_text).toBe("3 emails: Amazon 300, Swiggy 45 — 345 in total.");
    expect(m.seen).toHaveLength(1);
  });

  it("asks again, naming the made-up number, and keeps the rewrite when it is clean", async () => {
    const m = model(["Amazon 300 across 4 orders.", "Amazon 300 across 2 emails."]);
    const out: any = await summarizerNode(state(), m.llm, () => {});
    expect(out.answer.answer_text).toBe("Amazon 300 across 2 emails.");
    expect(JSON.stringify(m.seen[1])).toContain('\\"4\\"');
  });

  it("writes the answer in code when the model keeps inventing numbers", async () => {
    const m = model(["Amazon averaged 150 a month.", "Still about 150 a month."]);
    const out: any = await summarizerNode(state(), m.llm, () => {});
    expect(out.answer.answer_text).toBe("Counted 3 emails in 2 groups; total amount: 345. Largest: Amazon (300), Swiggy (45).");
    expect(out.answer.rows).toEqual([{ company: "Amazon", amount: 300 }, { company: "Swiggy", amount: 45 }]);   // the table is code's, always
  });
});
