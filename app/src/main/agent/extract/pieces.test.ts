import { describe, it, expect } from "vitest";
import { templateKey } from "./template";
import { snippetFor, snippetTerms, SNIPPET_CHARS } from "./snippet";

describe("templateKey", () => {
  it("puts alerts that differ only in numbers, addresses and quoted names into one template", () => {
    const a = templateKey("Wordfence <alerts@wf.com>", "[Wordfence Alert] www.x.com User locked out from signing in 'bob' 3 times");
    const b = templateKey("alerts@wf.com", "[Wordfence Alert] www.x.com User locked out from signing in 'alice' 17 times");
    expect(a).toBe(b);
    expect(templateKey("alerts@wf.com", "Invoice 123 from bank")).not.toBe(a);
  });
});

describe("snippetFor", () => {
  const body = "Intro line\nsome words\nUser IP: 1.2.3.4\nUser location: Pune, India\n" + "filler ".repeat(500);
  it("prefers the line that mentions the field and stays short", () => {
    const s = snippetFor(body, snippetTerms("user location"));
    expect(s.startsWith("User location: Pune, India")).toBe(true);
    expect(s.length).toBeLessThanOrEqual(SNIPPET_CHARS);
  });
  it("falls back to Key: value lines when no line mentions the field", () => {
    expect(snippetFor(body, snippetTerms("country"))).toContain("User location: Pune, India");
  });
  it("drops links, leads with the subject, and keeps the lines that state the fact (LinkedIn application mail)", () => {
    const mail = "Your application was sent to Acme Group\n\nSenior Engineer - Platform Team\nAcme Group\nGreater Springfield Area\n" +
      `View job: https://www.linkedin.com/comm/jobs/view/1000000001/?trackingId=${"x".repeat(400)}\nApplied on June 18, 2026`;
    const s = snippetFor(mail, snippetTerms("job", "List all the jobs I have applied in year 2026"), SNIPPET_CHARS, "Alex, your application was sent to Acme Group");
    expect(s.startsWith("Subject: Alex, your application was sent to Acme Group")).toBe(true);
    expect(s).not.toContain("https://");
    expect(s).toContain("Senior Engineer - Platform Team");
    expect(s.length).toBeLessThanOrEqual(SNIPPET_CHARS);
  });
});
