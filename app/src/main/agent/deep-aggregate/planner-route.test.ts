import { describe, it, expect, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: true }, safeStorage: {} }));

describe("the planner hands mailbox questions to the analytics tools", () => {
  it("a plan marked mailbox_stats (e.g. 'my email trend over the years') stops before any search or read", async () => {
    const { FakeListChatModel } = await import("@langchain/core/utils/testing");
    const { buildDeepAggregateGraph, NotAggregationError } = await import("./graph");
    const plan = {
      mailbox_stats: true, fits_aggregation: true, task_summary: "incoming email per year", search_query: "email",
      keyword: "", restrict_to_keyword: false, search_terms: ["email"], value_hints: [], filters: {},
      reduce_keys: [{ key: "year", type: "DATE" }], measure: "count", chart_type: "bar_chart",
    };
    const llm = new FakeListChatModel({ responses: [JSON.stringify(plan)] });
    const graph = buildDeepAggregateGraph(llm as any, () => {}, "", { mailboxId: "im_x", ids: new Set(), key: "k" });
    const run = graph.invoke({ question: "show me my incoming email trend over the years", history: [], plan: null, mailIds: [], partials: {}, sources: {},
      considered: 0, findNote: "", valueWords: [], agentSteps: [], answer: null } as any);
    await expect(run).rejects.toBeInstanceOf(NotAggregationError);
  });
});

describe("the planner hands reply questions to reply status", () => {
  it("a plan marked about_replies (e.g. 'interview invites I haven't replied to') is not counted", async () => {
    const { FakeListChatModel } = await import("@langchain/core/utils/testing");
    const { buildDeepAggregateGraph, NotAggregationError } = await import("./graph");
    const plan = {
      about_replies: true, mailbox_stats: false, fits_aggregation: true, task_summary: "unanswered interview invites", search_query: "interview",
      keyword: "", restrict_to_keyword: false, search_terms: ["interview"], value_hints: [], filters: {},
      reduce_keys: [{ key: "company", type: "ORG" }], measure: "count", chart_type: "pie_chart",
    };
    const graph = buildDeepAggregateGraph(new FakeListChatModel({ responses: [JSON.stringify(plan)] }) as any, () => {}, "", { mailboxId: "im_x", ids: new Set(), key: "k" });
    await expect(graph.invoke({ question: "Any interview invites I have not replied to?", history: [], plan: null, mailIds: [], partials: {}, sources: {},
      considered: 0, findNote: "", valueWords: [], agentSteps: [], answer: null } as any)).rejects.toBeInstanceOf(NotAggregationError);
  });
});

describe("a follow-up on the same emails skips the search", () => {
  it("recall hands back the previous answer's emails when the plan says same_emails_as_before", async () => {
    const { recallNode } = await import("./graph");
    const noModel = { invoke: () => { throw new Error("searched again"); } } as any;
    const steps: string[] = [];
    const out = await recallNode({
      question: "Can you group by POD name and month as a line chart", plan: { same_emails_as_before: true, search_terms: ["POD"] },
      previous: { mailIds: ["a", "b"], findNote: "note", valueWords: ["POD"] },
    } as any, { mailboxId: "im_x", ids: new Set(), key: "k" }, noModel, (s) => steps.push(s.label));
    expect(out).toMatchObject({ mailIds: ["a", "b"], findNote: "note", valueWords: ["POD"] });
    expect(steps).toEqual(["Using the emails from the previous answer"]);
  });
});
