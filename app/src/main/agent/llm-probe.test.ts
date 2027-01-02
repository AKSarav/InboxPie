import { describe, it, expect, vi } from "vitest";

// A stand-in for OpenAI that behaves like a reasoning model: temperature 0 is refused (400), and tool calls are refused
// unless reasoning is off. The probe must find { reasoning: "none" } without anyone naming the model — and send it as
// reasoning_effort in the request body, which reaches the API for any model name.
const calls: Array<Record<string, unknown>> = [];
vi.mock("@langchain/openai", () => ({
  ChatOpenAI: class {
    constructor(private f: Record<string, unknown>) {}
    bindTools() {
      return {
        invoke: async () => {
          calls.push(this.f);
          if (this.f.model === "bad-key") throw Object.assign(new Error("401 Incorrect API key"), { status: 401 });
          if (this.f.temperature != null) throw Object.assign(new Error("400 Unsupported value: 'temperature'"), { status: 400 });
          if ((this.f.modelKwargs as any)?.reasoning_effort !== "none") throw Object.assign(new Error("400 Function tools with reasoning_effort are not supported"), { status: 400 });
          return { content: "OK" };
        },
      };
    }
  },
}));

describe("probeModel", () => {
  it("finds the parameters a new model accepts, without a rule for its name", async () => {
    const { probeModel } = await import("./llm-providers");
    const r = await probeModel({ provider: "openai", model: "gpt-6-luna", apiKey: "k" });
    expect(r).toEqual({ valid: true, options: { reasoning: "none" } });
  });

  it("stops at an error no parameter can fix, and reports it", async () => {
    const { probeModel } = await import("./llm-providers");
    calls.length = 0;
    const r = await probeModel({ provider: "openai", model: "bad-key", apiKey: "k" });
    expect(r.valid).toBe(false);
    expect(r.error).toMatch(/401/);
    expect(calls).toHaveLength(1);
  });
});
