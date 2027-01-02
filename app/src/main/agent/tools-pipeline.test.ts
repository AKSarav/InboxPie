import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("electron", () => ({ app: { isPackaged: true }, safeStorage: {} }));
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-toolsagent-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

// The counting pipeline must not run for a tools agent: building its graph fails the test.
const graphBuilt = vi.fn();
vi.mock("./deep-aggregate/graph", () => ({ buildDeepAggregateGraph: () => { graphBuilt(); throw new Error("planner ran"); } }));
vi.mock("./llm-providers", async (orig) => {
  const { FakeListChatModel } = await import("@langchain/core/utils/testing");
  class FakeTools extends FakeListChatModel { bindTools() { return this; } }
  return { ...(await orig<any>()), createLLM: () => new FakeTools({ responses: ["Here is your cleanup plan."] }) };
});

beforeAll(async () => {
  const { inboxPieDb: db } = await import("../db/inboxpie-db");
  db.upsertMailbox("im_ta", "me@x.com", undefined, "imap");
  const f = db.upsertFolder("im_ta", "INBOX");
  db.insertMails([{ id: "im_ta-1", mailboxId: "im_ta", folderId: f, sender: "a@b.com", domain: "b.com", size: 1, subject: "s", date: "2026-01-01" }] as any);
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("a tools agent", () => {
  it("goes straight to the agent loop — the counting planner never runs", async () => {
    const { runAppleMailAgent } = await import("./langgraph-agent");
    const { getAgent } = await import("./agent-store");
    const { buildAgentScope } = await import("./scope");
    const cleanup = getAgent("im_ta", "builtin:cleanup");
    expect(cleanup?.pipeline).toBe("tools");
    const r = await runAppleMailAgent("clean up my inbox", [], "m", undefined, undefined, false, "openai", "k", cleanup, buildAgentScope("im_ta"));
    expect(graphBuilt).not.toHaveBeenCalled();
    expect(r.intent).not.toBe("error");   // answered by the agent loop, not by a failed planner
  });

  it("an auto agent still tries the counting planner first", async () => {
    const { runAppleMailAgent } = await import("./langgraph-agent");
    const { getAgent } = await import("./agent-store");
    const { buildAgentScope } = await import("./scope");
    await runAppleMailAgent("how much did I spend", [], "m", undefined, undefined, false, "openai", "k", getAgent("im_ta", "builtin:money"), buildAgentScope("im_ta"));
    expect(graphBuilt).toHaveBeenCalledTimes(1);
  });
});
