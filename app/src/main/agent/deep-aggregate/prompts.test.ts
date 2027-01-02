import { describe, it, expect } from "vitest";
import { SUMMARIZER_PROMPT, type Plan } from "./prompts";

const plan = {
  fits_aggregation: true,
  task_summary: "Count emails per sender",
  search_query: "emails",
  keyword: "",
  filters: {},
  reduce_keys: [{ key: "sender", type: "ORG" }],
  measure: "count",
  chart_type: "bar_chart",
} as unknown as Plan;

describe("SUMMARIZER_PROMPT persona block", () => {
  it("is unchanged when no persona is active", () => {
    const p = SUMMARIZER_PROMPT(plan);
    expect(p).not.toContain("agent instructions");
    expect(p).toContain("are SETTLED — do NOT recompute, reorder, or alter them.\n\nWrite a short");
    expect(p).toContain("NUMBERS RULE");
    expect(p).not.toContain("club them");   // merging groups in the model's head made up totals
  });

  it("adds a scope note without disturbing the prompt when none is given", () => {
    const note = "Scope: this answer covers only the 3 emails tagged #Investments.\n";
    const scoped = SUMMARIZER_PROMPT(plan, "", note);
    expect(scoped).toContain(note.trim());
    expect(scoped.indexOf(note.trim())).toBeLessThan(scoped.indexOf("Output JSON only"));
    expect(SUMMARIZER_PROMPT(plan, "", "")).toBe(SUMMARIZER_PROMPT(plan));
  });

  it("injects the persona and keeps the numbers-are-settled contract", () => {
    const p = SUMMARIZER_PROMPT(plan, '\nACTIVE AGENT: "Briefer"\n<agent_instructions>\nBe terse.\n</agent_instructions>\n');
    expect(p).toContain('ACTIVE AGENT: "Briefer"');
    expect(p).toContain("never the numbers, the group names or the JSON output shape");
    // persona sits before the output-format section so it can't displace it
    expect(p.indexOf("ACTIVE AGENT")).toBeLessThan(p.indexOf("Output JSON only"));
  });
});
