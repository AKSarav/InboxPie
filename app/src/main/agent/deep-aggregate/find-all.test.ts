import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("electron", () => ({ app: { isPackaged: true } }));
// The mail source: "fetching" a body stores it, as the real fetcher does.
const SERVER_BODIES: Record<string, string> = {};
const fetched: string[][] = [];
/** What the mail source's own body search finds (the IMAP server, Thunderbird): mail id → its body there. */
const SOURCE_SEARCH: Record<string, string> = {};
vi.mock("../content-fetcher", () => ({
  searchBodiesAtSource: async (_mailboxId: string, terms: string[]) =>
    Object.keys(SOURCE_SEARCH).filter((id) => terms.some((t) => SOURCE_SEARCH[id]!.toLowerCase().includes(t.toLowerCase()))),
  fetchContentForEmails: async (ids: string[]) => {
    fetched.push(ids);
    const { inboxPieDb } = await import("../../db/inboxpie-db");
    inboxPieDb.saveBodyTexts(ids.filter((id) => SERVER_BODIES[id]).map((id) => ({ id, body_text: SERVER_BODIES[id]! })));
    return ids.map((id) => ({ mailId: id, body_text: SERVER_BODIES[id] ?? null }));
  },
}));

// "All mail" AgentChat: metadata search over every email (no index), the model picking kinds, bodies on demand.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-findall-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

const M = "im_all";
let db: import("../../db/inboxpie-db").InboxPieDB;
let find: typeof import("./find-all");

const mail = (id: string, sender: string, subject: string, date: string, mailboxId = M, folderId = 0) =>
  ({ id, mailboxId, folderId, sender, domain: sender.split("@")[1], size: 100, subject, date, read: true });

beforeAll(async () => {
  db = (await import("../../db/inboxpie-db")).inboxPieDb;
  find = await import("./find-all");
  db.upsertMailbox(M, "me@example.com", undefined, "imap");
  db.upsertMailbox("im_other", "you@example.com", undefined, "imap");
  const f = db.upsertFolder(M, "INBOX");
  const g = db.upsertFolder("im_other", "INBOX");
  db.insertMails([
    mail("t1", "alerts@kestag.kestrel", "KESTag transaction alert", "2026-03-01T00:00:00Z", M, f),
    mail("t2", "alerts@kestag.kestrel", "KESTag transaction alert", "2025-06-01T00:00:00Z", M, f),
    mail("n1", "news@shop.com", "50% off – 100_percent sale", "2026-03-02T00:00:00Z", M, f),
    mail("x1", "alerts@kestag.kestrel", "KESTag transaction alert", "2026-03-03T00:00:00Z", "im_other", g),
  ] as any);
  Object.assign(SERVER_BODIES, { t1: "Your vehicle crossed Riverside Toll Plaza\nAmount: 70", t2: "Crossed Eastfield Toll Plaza\nAmount: 45" });
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("searchMailsMeta", () => {
  it("matches subject/sender words, never another account's mail, and honours the year filter", () => {
    expect(db.searchMailsMeta(M, ["kestag"]).sort()).toEqual(["t1", "t2"]);
    expect(db.searchMailsMeta(M, ["kestag"], { yearFrom: 2026, yearTo: 2026 })).toEqual(["t1"]);
    expect(db.searchMailsMeta(M, ["kestrel"], { domain: "KESTAG.KESTREL" }).sort()).toEqual(["t1", "t2"]);
  });

  it("treats a term as text: quotes, LIKE wildcards and FTS operators can't widen the match", () => {
    // (FTS5 reads '" OR "' as the word "or"; it must not throw or become an operator that matches everything)
    expect(db.searchMailsMeta(M, ['" OR "', "NEAR(", "%"]).length).toBeLessThan(3);
    expect(db.searchMailsMeta(M, ["100_percent"])).toEqual(["n1"]);
    expect(db.searchMailsMeta(M, ["0_p"])).toEqual(["n1"]);
    expect(db.searchMailsMeta(M, ["x"])).toEqual([]);   // under 2 chars is ignored, not "match everything"
  });
});

const plan = (over: Record<string, unknown> = {}) => ({
  fits_aggregation: true, task_summary: "toll spend", search_query: "toll spend", keyword: "", restrict_to_keyword: false,
  search_terms: ["toll plaza"], value_hints: [], filters: {}, reduce_keys: [{ key: "toll plaza", type: "PLACE" }], measure: "count", chart_type: "bar_chart",
  ...over,
}) as any;

/** A model that keeps every kind it is shown, and suggests `kestag` when asked for new words. */
function fakeLlm(calls: string[]) {
  return {
    invoke: async (prompt: unknown) => {
      const text = String(prompt);
      if (text.includes("Already searched for")) { calls.push("revise"); return { content: '{"terms":["kestag"]}' }; }
      calls.push("match");
      const n = (text.match(/^\d+\. /gm) ?? []).length;
      return { content: JSON.stringify({ keep: Array.from({ length: n }, (_, i) => i + 1) }) };
    },
  } as any;
}

describe("findInAllMail", () => {
  const scope = { source: "all", mailboxId: M, tags: [], ids: new Set(["t1", "t2", "n1"]), key: "k", indexed: 3 } as any;

  it("searches again with the model's new words when the first words find nothing", async () => {
    const calls: string[] = [];
    const r = await find.findInAllMail(fakeLlm(calls), { plan: plan(), question: "toll spend per plaza", scope }, () => {});
    expect(r.mailIds.sort()).toEqual(["t1", "t2"]);
    expect(calls).toEqual(["revise", "match"]);
  });

  it("stops after MAX_ROUNDS extra rounds and says nothing was found", async () => {
    const calls: string[] = [];
    const llm = { invoke: async () => { calls.push("revise"); return { content: '{"terms":["nothing-like-this-' + calls.length + '"]}' }; } } as any;
    const r = await find.findInAllMail(llm, { plan: plan({ search_terms: ["zzzz"] }), question: "q", scope }, () => {});
    expect(r.mailIds).toEqual([]);
    expect(calls).toHaveLength(find.MAX_ROUNDS);
    expect(r.steps.at(-1)?.detail).toMatch(/No emails/);
  });

  it("for ONE named value, fetches the kind's bodies and keeps only those that name it", async () => {
    const calls: string[] = [];
    const r = await find.findInAllMail(fakeLlm(calls),
      { plan: plan({ search_terms: ["kestag"], keyword: "Riverside", restrict_to_keyword: true }), question: "Riverside visits", scope }, () => {});
    expect(r.mailIds).toEqual(["t1"]);
    expect(fetched.flat()).toEqual(expect.arrayContaining(["t1", "t2"]));
  });
});

describe("a value only the body names, under a generic subject", () => {
  it("finds the kind through bodies already stored, then checks the rest of that kind on demand", async () => {
    const H = "im_northgate";
    db.upsertMailbox(H, "h@example.com", undefined, "imap");
    const f = db.upsertFolder(H, "INBOX");
    db.insertMails([
      mail("h1", "services@kestrel.bank.example", "Kestrel Bank KESTag transaction alert", "2026-05-30T00:00:00Z", H, f),
      mail("h2", "services@kestrel.bank.example", "Kestrel Bank KESTag transaction alert", "2026-12-18T00:00:00Z", H, f),
      mail("h3", "services@kestrel.bank.example", "Kestrel Bank KESTag transaction alert", "2026-07-01T00:00:00Z", H, f),
      mail("h4", "deals@travel.com", "Toll-free booking line", "2026-02-01T00:00:00Z", H, f),
    ] as any);
    db.saveBodyTexts([{ id: "h1", body_text: "Your KESTag was debited at NORTHGATE TOLL PLAZA\nAmount: 60" }]);   // read earlier
    Object.assign(SERVER_BODIES, { h2: "Debited at Northgate Toll Plaza\nAmount: 60", h3: "Debited at Eastfield Toll Plaza\nAmount: 45" });
    const hscope = { source: "all", mailboxId: H, tags: [], ids: new Set(["h1", "h2", "h3", "h4"]), key: "h", indexed: 4 } as any;
    const calls: string[] = [];
    const r = await find.findInAllMail(fakeLlm(calls),
      { plan: plan({ search_terms: ["Northgate", "toll"], keyword: "Northgate", restrict_to_keyword: true }), question: "Northgate toll spend this year", scope: hscope }, () => {});
    expect(r.mailIds.sort()).toEqual(["h1", "h2"]);
  });
});

describe("a value only the body names, found by the mail source's own search", () => {
  it("finds a kind whose subject never names it, without InboxPie having read any body first", async () => {
    const S = "im_srv";
    db.upsertMailbox(S, "s@example.com", undefined, "imap");
    const f = db.upsertFolder(S, "INBOX");
    db.insertMails([
      mail("s1", "noreply@bank.example", "Transaction alert", "2026-05-30T00:00:00Z", S, f),
      mail("s2", "noreply@bank.example", "Transaction alert", "2026-06-30T00:00:00Z", S, f),
      mail("s3", "news@shop.example", "Weekly offers", "2026-06-01T00:00:00Z", S, f),
    ] as any);
    Object.assign(SOURCE_SEARCH, { s1: "Debited at Northgate Toll Plaza", s2: "Debited at Northgate Toll Plaza" });
    Object.assign(SERVER_BODIES, { s1: "Debited at Northgate Toll Plaza\nAmount: 60", s2: "Debited at Northgate Toll Plaza\nAmount: 60" });
    const sscope = { mailboxId: S, ids: new Set(["s1", "s2", "s3"]), key: "s" } as any;
    const steps: any[] = [];
    const r = await find.findInAllMail(fakeLlm([]),
      { plan: plan({ search_terms: ["Northgate"], keyword: "Northgate", restrict_to_keyword: true }), question: "Northgate toll spend", scope: sscope }, (st) => steps.push(st));
    expect(r.mailIds.sort()).toEqual(["s1", "s2"]);
    expect(steps.some((st) => /only in the body/.test(st.detail ?? ""))).toBe(true);
  });
});

/** A tool-calling model that plays the given turns in order, recording what each tool answered. */
function scriptedLlm(turns: Array<Array<{ name: string; args: unknown }>>, seen: string[], fallback = fakeLlm([])) {
  let i = 0;
  return {
    ...fallback,
    bindTools: () => ({
      invoke: async (msgs: Array<{ content: unknown; constructor: { name: string } }>) => {
        const last = msgs[msgs.length - 1];
        if (last && i > 0) seen.push(...msgs.slice(-3).map((m) => String(m.content)));
        const calls = turns[i++] ?? [];
        return { content: "", tool_calls: calls.map((c, k) => ({ id: `c${i}-${k}`, ...c })) };
      },
    }),
  } as any;
}

describe("search loop", () => {
  const scope = { source: "all", mailboxId: M, tags: [], ids: new Set(["t1", "t2", "n1"]), key: "k", indexed: 3 } as any;

  it("searches, peeks a kind (≤300-char excerpts), keeps it and stops when the model says done", async () => {
    const seen: string[] = [];
    const llm = scriptedLlm([
      [{ name: "search", args: { words: ["toll plaza"] } }],          // nothing in subjects… but t1's stored body says "Toll Plaza"
      [{ name: "search", args: { words: ["kestag"] } }],
      [{ name: "peek", args: { kind: 1 } }],
      [{ name: "keep", args: { kinds: [1] } }, { name: "done", args: {} }],
    ], seen);
    const steps: string[] = [];
    const r = await find.findInAllMail(llm, { plan: plan(), question: "toll spend per plaza", scope }, (s) => steps.push(s.label));
    expect(r.mailIds.sort()).toEqual(["t1", "t2"]);
    expect(steps).toEqual(expect.arrayContaining(["Searched all mail", "Checked samples", "Kept kinds"]));
    const peekOut = seen.find((s) => s.startsWith("1) "))!;
    expect(peekOut).toMatch(/Amount: 70|Amount: 45/);
    for (const line of peekOut.split("\n")) expect(line.length).toBeLessThanOrEqual(303);
  });

  it("falls back to the fixed search when the model never uses the tools", async () => {
    const calls: string[] = [];
    const r = await find.findInAllMail(scriptedLlm([], [], fakeLlm(calls)), { plan: plan({ search_terms: ["kestag"] }), question: "toll spend", scope }, () => {});
    expect(r.mailIds.sort()).toEqual(["t1", "t2"]);
    expect(calls).toContain("match");
  });
});

describe("the named-value check", () => {
  it("reads a name the way a person does: case, spacing, punctuation and doubled letters don't matter", () => {
    expect(find.looseText("Kestrel Bank KESTag transaction alert")).toContain(find.looseText("KestTag"));
    expect(find.looseText("crossed NORTHGATETOLLPLAZA at 10:02")).toContain(find.looseText("Northgate Toll Plaza"));
    expect(find.looseText("Eastfield Toll Plaza")).not.toContain(find.looseText("Northgate"));
  });

  it("keeps a kept kind whose subject names the brand in another spelling (the user's \"KestTag\" vs \"KESTag\")", async () => {
    const seen: string[] = [];
    const llm = scriptedLlm([[{ name: "search", args: { words: ["kestag"] } }], [{ name: "keep", args: { kinds: [1] } }, { name: "done", args: {} }]], seen);
    const scope = { source: "all", mailboxId: M, tags: [], ids: new Set(["t1", "t2", "n1"]), key: "k", indexed: 3 } as any;
    const r = await find.findInAllMail(llm, { plan: plan({ keyword: "KestTag", restrict_to_keyword: true }), question: "KestTag spend", scope }, () => {});
    expect(r.mailIds.sort()).toEqual(["t1", "t2"]);
  });
});

describe("nothing inside the date filter", () => {
  it("says where the same mail is instead of a bare 'nothing found'", async () => {
    const scope = { source: "all", mailboxId: M, tags: [], ids: new Set(["t1", "t2", "n1"]), key: "k", indexed: 3 } as any;
    const r = await find.findInAllMail(fakeLlm([]), { plan: plan({ search_terms: ["kestag"], filters: { year_from: 2024, year_to: 2024 } }), question: "kestag spend last year", scope }, () => {});
    expect(r.mailIds).toEqual([]);
    expect(r.note).toMatch(/dated 2024–2024/);
    expect(r.note).toMatch(/alerts@kestag\.kestrel "KESTag transaction alert" — 2 emails, 2025-06 to 2026-03/);
  });
});

describe("snippets that carry the value", () => {
  it("takes lines every email repeats last, and value words from the loop lead — the Instamart \"Grand Total\" case", async () => {
    const { boilerplateLines, snippetFor, snippetTerms } = await import("../extract/snippet");
    const body = (id: number, total: number) => [
      "Greetings from Instamart", `Your Instamart order id: ${id} was successfully delivered.`,
      "Deliver To:", "12 Example Street, Springfield",
      "Order Items", `1 x Orange Juice ₹${total - 20}.00`, "1 x Coriander Leaves ₹1.00", `1 x Whole Wheat Flour ₹19.00`,
      "Order Summary", `Item Bill ₹${total - 9}.00`, "Handling Fee ₹9.00", `Grand Total ₹${total}.00`,
      "©Swiggy Instamart Private Limited. All rights reserved..", "Swiggy Instamart Private Limited. 1 Market Road, Springfield.",
    ].join("\n");
    const bodies = [body(1, 399), body(2, 120), body(3, 87), body(4, 560)];
    const drop = boilerplateLines(bodies);
    expect(drop.has("Greetings from Instamart")).toBe(true);
    expect([...drop].some((l) => l.includes("Grand Total"))).toBe(false);
    const q = snippetTerms("purchase value", "how much I have spent in instamart last year by month");
    expect(snippetFor(bodies[0]!, q, 300, "Your Instamart order was successfully delivered")).not.toMatch(/Grand Total/);   // the old way
    const s = snippetFor(bodies[0]!, ["grand", "total", ...snippetTerms("purchase value")], 300, "Your Instamart order was successfully delivered", drop);
    expect(s).toMatch(/^Subject: [^|]+\| Grand Total ₹399\.00/);
    expect(s.length).toBeLessThanOrEqual(300);
    // Without value words, what varies still comes before what every email repeats.
    expect(snippetFor(bodies[0]!, q, 300, "Your Instamart order", drop)).toContain("Grand Total ₹399.00");
  });

  it("still reads a value every email states the same way — repeated is not the same as empty", async () => {
    const { boilerplateLines, snippetFor } = await import("../extract/snippet");
    const bodies = Array.from({ length: 5 }, () => "Hi there\nUser location: Lima, Peru\nThanks, the team");
    const s = snippetFor(bodies[0]!, ["location"], 300, "Sign-in alert", boilerplateLines(bodies));
    expect(s).toContain("Lima, Peru");
  });

  it("never keeps a model's 'Not stated' as a value", async () => {
    const { isNoValue } = await import("../extract/extract-field");
    for (const v of ["Not stated", "N/A", "none", "unknown", "-"]) expect(isNoValue(v)).toBe(true);
    expect(isNoValue("₹399.00")).toBe(false);
  });
});

describe("wellFormed", () => {
  it("drops the half of an emoji a cut left behind, and nothing else", async () => {
    const { wellFormed } = await import("../llm-json");
    const subject = "Alex, your order has arrived. 🍕";
    const cut = subject.slice(0, subject.length - 1);              // splits the pizza's surrogate pair
    expect(() => encodeURIComponent(cut)).toThrow();                // a lone surrogate: not valid text
    expect(wellFormed(cut)).toBe("Alex, your order has arrived. ");
    expect(wellFormed(subject)).toBe(subject);
  });
});

describe("buildAgentScope", () => {
  it("is every mail of the account, and its key moves when the account's mail changes", async () => {
    const { buildAgentScope } = await import("../scope");
    const s = buildAgentScope(M);
    expect([...s.ids].sort()).toEqual(["n1", "t1", "t2"]);
    expect(buildAgentScope(M).key).toBe(s.key);
    expect(buildAgentScope("im_fa_other").key).not.toBe(s.key);
  });
});

describe("extractField", () => {
  it("fetches bodies it doesn't have and reads keyword snippets led by the hint words — no embeddings", async () => {
    const { extractField } = await import("../extract/extract-field");
    SERVER_BODIES["n1"] = "Big sale today\nUse code SAVE\nDebited INR 999 from your card";
    const seen: string[] = [];
    const llm = {
      bindTools: () => ({
        invoke: async (msgs: Array<{ content: string }>) => {
          const prompt = String(msgs[0]!.content);
          const emails = JSON.parse(prompt.slice(prompt.indexOf("Emails:") + 7)) as Array<{ mail_id: string; snippet: string }>;
          seen.push(...emails.map((e) => e.snippet));
          return { tool_calls: emails.flatMap((e) => { const m = e.snippet.match(/INR (\d+)/); return m ? [{ name: "record_value", args: { mail_id: e.mail_id, value: m[1] } }] : []; }) };
        },
      }),
    } as any;
    const r = await extractField({ mailboxId: M, question: "how much was charged", llm, hints: ["debited", "INR"] }, "charge amount", ["n1"]);
    expect(r.values.get("n1")).toBe("999");
    expect(seen[0]!.length).toBeLessThanOrEqual(300);
    expect(seen[0]).toMatch(/^Subject: .*\| Debited INR 999/);   // the hint line comes right after the subject
  });
});
