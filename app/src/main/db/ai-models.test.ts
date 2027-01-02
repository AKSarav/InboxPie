import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-ai-models-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;
beforeAll(async () => { db = (await import("./inboxpie-db")).inboxPieDb; });
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("cloud models", () => {
  it("turns the old one-key-per-provider settings into one model per provider, keeping the key and the active choice", () => {
    db.setPreference("ai_models_v1", "");                    // as before the change
    db.setPreference("ai_key_openai", "enc-openai");
    db.setPreference("ai_model_openai", "gpt-5.6-luna");
    db.setPreference("ai_key_anthropic", "enc-anthropic");   // no model saved → a default
    db.setPreference("ai_provider", "openai");
    db.migrateAIModels();

    const models = db.listAIModels();
    expect(models.map((m) => [m.provider, m.model, m.apiKey]).sort()).toEqual([
      ["anthropic", "claude-sonnet-4-6", "enc-anthropic"],
      ["openai", "gpt-5.6-luna", "enc-openai"],
    ]);
    expect(db.getPreference("ai_active_model", null)).toBe(models.find((m) => m.provider === "openai")!.id);
    expect(db.getPreference("ai_key_openai", null)).toBeNull();   // one source of truth from now on
    db.migrateAIModels();                                          // runs once
    expect(db.listAIModels()).toHaveLength(2);
  });

  it("keeps a key per model, and falls back to Ollama when the active model is deleted", () => {
    db.saveAIModel({ id: "groq", provider: "openai-compatible", model: "llama-3.3-70b-versatile", baseUrl: "https://api.groq.com/openai/v1", apiKey: "enc-groq" });
    db.saveAIModel({ id: "groq", provider: "openai-compatible", model: "llama-3.3-70b-versatile", baseUrl: "https://api.groq.com/openai/v1", apiKey: "enc-groq-2" });
    expect(db.getAIModel("groq")).toMatchObject({ baseUrl: "https://api.groq.com/openai/v1", apiKey: "enc-groq-2" });
    db.setPreference("ai_active_model", "groq");
    db.deleteAIModel("groq");
    expect(db.getAIModel("groq")).toBeNull();
    expect(db.getPreference("ai_active_model", null)).toBe("ollama");
  });
});
