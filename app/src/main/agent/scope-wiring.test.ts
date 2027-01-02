/**
 * Guards the wiring that carries a tag scope from the IPC boundary down to retrieval.
 *
 * This exists because of a bug that no behavioural test could have caught: the source read correctly at
 * every hop, but rollup rewrote the argument `scope ?? undefined` to a literal `void 0` in the bundle
 * while keeping the parameter. Every tag-scoped question silently became an unfiltered one — the user
 * picked #Work, the scope was built (381 ids) and logged, and then it was dropped at the last hop before
 * the graph. The symptom was unrelated mail in the answer, which looks exactly like a retrieval fault.
 *
 * `esbuild` alone compiles that line correctly, so it only ever appeared in a real build. Rather than
 * test the bundle (slow, and it would only catch the instances that exist today), this forbids the
 * pattern at the source: every scope-carrying signature accepts `AgentScope | null`, so there is no
 * reason to write `?? undefined` on these paths at all.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(full);
    return e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [full] : [];
  });
}

describe("tag scope wiring", () => {
  it("never passes a scope as `scope ?? undefined` — the bundler drops that argument", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(ROOT)) {
      fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        // Only the real thing: a comment explaining the rule is fine.
        if (/scope\s*\?\?\s*undefined/.test(line) && !/^\s*(\/\/|\*)/.test(line)) {
          offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders, `Pass the scope directly — the parameter accepts null:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("forwards the scope and persona on the Ollama retry", () => {
    // The retry re-runs the whole question. Dropping either argument answers a different question than
    // the user asked, with nothing in the output to say so.
    const src = fs.readFileSync(path.join(ROOT, "agent", "langgraph-agent.ts"), "utf8");
    const retry = src.split("\n").find((l) => /return runAppleMailAgent\(/.test(l));
    expect(retry, "the retry call should still exist").toBeTruthy();
    expect(retry).toContain("persona");
    expect(retry).toContain("scope");
  });
});
