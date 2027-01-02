import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first so
// these tests never touch the developer's real database.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-agents-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let store: typeof import("./agent-store");

beforeAll(async () => {
  store = await import("./agent-store");
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const draft = (over: Record<string, unknown> = {}) => ({
  name: "Tax Helper", description: "Tax season mail", icon: "🧾", instructions: "# Role\nHelp with tax emails.", ...over,
});

const MB = "am_agents";
const OTHER = "am_agents_other";

describe("agent-store", () => {
  it("keeps custom agents off until the user turns them on in Settings", async () => {
    expect(store.saveAgent(MB, draft()).success).toBe(false);
    (await import("../db/inboxpie-db")).inboxPieDb.setPreference("custom_agents_enabled", "yes");
  });

  it("ships built-in agents with unique slugs, all read-only", () => {
    const builtins = store.listAgents(MB).filter((a) => a.builtin);
    expect(builtins.length).toBeGreaterThan(0);
    expect(new Set(builtins.map((a) => a.slug)).size).toBe(builtins.length);
    for (const a of builtins) {
      expect(a.id.startsWith("builtin:")).toBe(true);
      expect(a.instructions.length).toBeGreaterThan(0);
      expect(a.instructions.length).toBeLessThanOrEqual(store.MAX_INSTRUCTIONS_CHARS);
      expect(a.prompt.length).toBeGreaterThan(10);            // every agent runs an outcome the moment it is picked
    }
  });

  it("creates a custom agent with a slug and lists it before the built-ins", () => {
    const res = store.saveAgent(MB, draft());
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.agent.slug).toBe("tax-helper");
    expect(res.agent.builtin).toBe(false);
    const list = store.listAgents(MB);
    expect(list[0].id).toBe(res.agent.id);
    expect(store.getAgent(MB, res.agent.id)?.name).toBe("Tax Helper");
  });

  it("de-duplicates slugs, including against built-in slugs", () => {
    const a = store.saveAgent(MB, draft({ name: "Tax Helper" }));
    const b = store.saveAgent(MB, draft({ name: "Finance" }));    // collides with built-in "finance"
    const c = store.saveAgent(MB, draft({ name: "Finance" }));
    expect(a.success && a.agent.slug).toBe("tax-helper-2");
    expect(b.success && b.agent.slug).toBe("finance-2");
    expect(c.success && c.agent.slug).toBe("finance-3");
  });

  it("picker lists Finance, Orders, Travel and Jobs; Cleanup, Today and Unsubscribe are page actions on the tools", () => {
    expect(store.listAgents(MB).filter((x) => x.builtin).map((x) => x.slug).sort()).toEqual(["finance", "jobs", "orders", "travel"]);
    for (const slug of ["cleanup", "today", "unsubscribe"]) {
      expect(store.getAgent(MB, `builtin:${slug}`)).toMatchObject({ kind: "action", pipeline: "tools" });
    }
    expect(store.getAgent(MB, "builtin:money")?.slug).toBe("finance");   // chats saved with the old id still find it
  });

  it("saves a user agent's pipeline, defaulting to auto", () => {
    const t = store.saveAgent(MB, { ...draft({ name: "Weekly sweep" }), pipeline: "tools" });
    const d = store.saveAgent(MB, draft({ name: "Plain helper" }));
    expect(t.success && store.getAgent(MB, t.agent.id)?.pipeline).toBe("tools");
    expect(d.success && store.getAgent(MB, d.agent.id)?.pipeline).toBe("auto");
  });

  it("keeps the slug stable when an agent is renamed", () => {
    const created = store.saveAgent(MB, draft({ name: "Receipts" }));
    if (!created.success) throw new Error("setup failed");
    const renamed = store.saveAgent(MB, { ...draft({ name: "Receipts & Invoices" }), id: created.agent.id });
    expect(renamed.success && renamed.agent.slug).toBe(created.agent.slug);
    expect(store.getAgent(MB, created.agent.id)?.name).toBe("Receipts & Invoices");
  });

  it("rejects empty names, empty instructions and oversized instructions", () => {
    expect(store.saveAgent(MB, draft({ name: "  " })).success).toBe(false);
    expect(store.saveAgent(MB, draft({ instructions: "   " })).success).toBe(false);
    expect(store.saveAgent(MB, draft({ instructions: "x".repeat(store.MAX_INSTRUCTIONS_CHARS + 1) })).success).toBe(false);
  });

  it("refuses to edit or delete built-in agents", () => {
    const builtinId = store.listAgents(MB).find((a) => a.builtin)!.id;
    expect(store.saveAgent(MB, { ...draft(), id: builtinId }).success).toBe(false);
    expect(store.deleteAgent(MB, builtinId).success).toBe(false);
    expect(store.getAgent(MB, builtinId)).not.toBeNull();
  });

  it("deletes custom agents", () => {
    const created = store.saveAgent(MB, draft({ name: "Temp" }));
    if (!created.success) throw new Error("setup failed");
    expect(store.deleteAgent(MB, created.agent.id).success).toBe(true);
    expect(store.getAgent(MB, created.agent.id)).toBeNull();
  });

  it("returns null for unknown or missing agent ids", () => {
    expect(store.getAgent(MB, undefined)).toBeNull();
    expect(store.getAgent(MB, "nope")).toBeNull();
  });

  it("builds a persona block that frames the instructions as subordinate", () => {
    const block = store.buildPersonaBlock({ name: "Finance Tracker", instructions: "Be terse." });
    expect(block).toContain('ACTIVE AGENT: "Finance Tracker"');
    expect(block).toContain("<agent_instructions>\nBe terse.\n</agent_instructions>");
    expect(block).toMatch(/never override/i);
  });

  it("changes the cache key whenever the instructions change", () => {
    const a = store.personaCacheKey({ id: "x", instructions: "one" });
    const b = store.personaCacheKey({ id: "x", instructions: "two" });
    expect(a).not.toBe(b);
    expect(store.personaCacheKey(null)).toBe("");
  });

  it("keeps each account's personas to itself (the built-ins are shared)", () => {
    const mine = store.saveAgent(MB, draft({ name: "Only Mine" }));
    expect(mine.success).toBe(true);
    if (!mine.success) return;
    expect(store.listAgents(OTHER).some((a) => a.id === mine.agent.id)).toBe(false);
    expect(store.getAgent(OTHER, mine.agent.id)).toBeNull();
    expect(store.listAgents(OTHER).filter((a) => a.builtin).length).toBeGreaterThan(0);
    // the same name in the other account gets the plain slug — slugs only have to be unique per account
    const theirs = store.saveAgent(OTHER, draft({ name: "Only Mine" }));
    expect(theirs.success && theirs.agent.slug).toBe(mine.agent.slug);
    store.deleteAgent(OTHER, mine.agent.id);                       // deleting by the wrong account does nothing
    expect(store.getAgent(MB, mine.agent.id)).not.toBeNull();
  });
});
