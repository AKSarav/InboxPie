import { describe, it, expect, vi } from "vitest";

// The agent module reads electron's `app` at import time (dev telemetry) — there is no Electron under vitest.
vi.mock("electron", () => ({ app: { isPackaged: true }, safeStorage: {} }));

import { forgetThread, seedForThread, windowForModel } from "./langgraph-agent";
import { HumanMessage, AIMessage, ToolMessage } from "@langchain/core/messages";

describe("windowForModel", () => {
  // one agent turn: a question, a reply asking for N tools at once, their N results, then the answer
  const turn = (q: string, tools: number) => [
    new HumanMessage(q),
    new AIMessage({ content: "", tool_calls: Array.from({ length: tools }, (_, i) => ({ id: `${q}-${i}`, name: "select_for_review", args: {} })) }),
    ...Array.from({ length: tools }, (_, i) => new ToolMessage({ content: "{}", tool_call_id: `${q}-${i}` })),
    new AIMessage("done"),
  ];

  it("never starts on a tool result — earlier turns come whole or not at all", () => {
    const msgs = [...turn("q1", 6), ...turn("q2", 6), ...turn("q3", 6)];   // 27 messages
    const w = windowForModel(msgs);
    expect(w[0]!._getType()).toBe("human");
    expect(w.length).toBeLessThanOrEqual(24);
    expect(w[0]!.content).toBe("q2");
  });

  it("keeps the whole current turn even when it alone is longer than the window", () => {
    const msgs = [...turn("q1", 2), ...turn("q2", 30)];
    const w = windowForModel(msgs);
    expect(w[0]!.content).toBe("q2");
    expect(w).toHaveLength(33);
  });
});

const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));

describe("seedForThread", () => {
  it("adds nothing when LangGraph still has the session's thread — it already remembers everything", () => {
    expect(seedForThread(history, true)).toEqual([]);
  });

  it("adds nothing for a brand-new session", () => {
    expect(seedForThread([], false)).toEqual([]);
  });

  it("re-seeds a session LangGraph forgot (restored from the sidebar, or the app restarted) from its last 8 turns", () => {
    const seed = seedForThread(history, false);
    expect(seed).toHaveLength(8);
    expect(seed.map((m) => m.content)).toEqual(history.slice(-8).map((m) => m.content));
    expect(seed.map((m) => m.getType())).toEqual(["human", "ai", "human", "ai", "human", "ai", "human", "ai"]);
  });
});

describe("forgetThread", () => {
  it("does not complain about a thread it never had", async () => {
    await expect(forgetThread("no-such-session")).resolves.toBeUndefined();
  });
});
