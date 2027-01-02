import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

// Real SQLite in a throwaway HOME; the model is a fake — no network, no real mail.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-match-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("../../db/inboxpie-db").InboxPieDB;
let rel: typeof import("./relevance");
let folderId = 0;

/** The situation from the bug report: job-application mails mixed with bank alerts and toll receipts. */
const COMPANIES = ["Globex", "Initech", "Umbrella", "Hooli India", "Vandelay"];
const APPS = COMPANIES.map((c, i) => ({ id: `app-${i}`, subject: `Alex, your application was sent to ${c}`, sender: "jobs-noreply@linkedin.com", org: c }));
const ALERTS = Array.from({ length: 6 }, (_, i) => ({ id: `alert-${i}`, subject: `Transaction alert: INR ${100 + i} debited`, sender: "alerts@kestrelbank.com", org: "Kestrel Bank" }));
const TOLLS = Array.from({ length: 2 }, (_, i) => ({ id: `toll-${i}`, subject: `KESTag toll payment ${i}`, sender: "kestag@kestrelbank.com", org: "Hillcrest toll plaza" }));
const POOL = [...ALERTS.slice(0, 3), ...APPS, ...TOLLS, ...ALERTS.slice(3)];   // ranked order is not "relevant first"
const ids = POOL.map((m) => m.id);

/** A fake matcher: keeps emails whose line mentions "application". Works on any batch, by the numbers in the prompt. */
function matcher(opts: { fail?: boolean; keepNone?: boolean; keepAll?: boolean } = {}) {
  const prompts: string[] = [];
  const llm: any = {
    withStructuredOutput: () => ({
      invoke: async (prompt: string) => {
        prompts.push(prompt);
        if (opts.fail) throw new Error("model down");
        const keep = [...prompt.matchAll(/^(\d+)\. (.*)$/gm)]
          .filter((m) => opts.keepAll || (!opts.keepNone && /application/i.test(m[2]!)))
          .map((m) => Number(m[1]));
        return { keep };
      },
    }),
    invoke: async () => { throw new Error("plain invoke not available"); },
    // The extraction step: reads "Company: X" out of each snippet.
    bindTools: () => ({
      invoke: async (msgs: Array<{ content: string }>) => {
        const prompt = String(msgs[0]!.content);
        const emails = JSON.parse(prompt.slice(prompt.indexOf("Emails:") + 7)) as Array<{ mail_id: string; snippet: string }>;
        return { tool_calls: emails.flatMap((e) => {
          const m = e.snippet.match(/Company: ([^|]+)/);
          return m ? [{ name: "record_value", args: { mail_id: e.mail_id, value: m[1]!.trim() } }] : [];
        }) };
      },
    }),
  };
  return { llm: llm as BaseChatModel, prompts };
}

beforeAll(async () => {
  db = (await import("../../db/inboxpie-db")).inboxPieDb;
  rel = await import("./relevance");
  db.upsertMailbox("am_m", "m@example.com");
  folderId = db.upsertFolder("am_m", "Inbox");
  db.insertMails(POOL.map((m) => ({ id: m.id, mailboxId: "am_m", folderId, sender: m.sender, domain: m.sender.split("@")[1]!, size: 1, subject: m.subject, date: "2026-03-04" })));
  // The text each mail was stored with — the company is a line in it.
  db.saveBodyTexts(POOL.map((m) => ({ id: m.id, body_text: `Notification\nCompany: ${m.org}\nRef: 12345` })));
});
afterAll(() => { process.env.HOME = realHome; fs.rmSync(tmpHome, { recursive: true, force: true }); });

describe("keepRelevantMails", () => {
  it("keeps the emails about the question and drops the rest, preserving rank order", async () => {
    const m = matcher();
    const r = await rel.keepRelevantMails(m.llm, { question: "which companies did I apply to?", task: "count companies", mailIds: ids });
    expect(r.kept).toEqual(APPS.map((a) => a.id));
    expect(r).toMatchObject({ total: POOL.length, calls: 1 });
  });

  it("shows the model one numbered line per KIND of email — sender, example subjects, count, dates — never a body", async () => {
    const m = matcher();
    await rel.keepRelevantMails(m.llm, { question: "which companies did I apply to?", task: "count companies", mailIds: ids });
    const p = m.prompts[0]!;
    expect(p).toContain('QUESTION: "which companies did I apply to?"');
    // the six bank alerts share a subject pattern: one line, not six
    expect(p).toContain('1. alerts@kestrelbank.com | "Transaction alert: INR 100 debited", "Transaction alert: INR 101 debited" | 6 emails | 2026-03-04');
    expect(p).toMatch(/RECORD of what the question counts/);
    expect(p).not.toContain("Company:");   // no body text
  });

  it("splits many kinds into batches and maps the numbers back to the right emails", async () => {
    // a different sender per mail = a different kind per mail
    const many = Array.from({ length: rel.MATCH_BATCH_SIZE * 2 + 30 }, (_, i) => ({ id: `bulk-${i}`, subject: i % 7 === 0 ? `application ${i}` : `noise ${i}` }));
    db.insertMails(many.map((m, i) => ({ id: m.id, mailboxId: "am_m", folderId, sender: `x@y${i}.com`, domain: `y${i}.com`, size: 1, subject: m.subject, date: "2026-01-01" })));
    const m = matcher();
    const r = await rel.keepRelevantMails(m.llm, { question: "q", task: "t", mailIds: many.map((x) => x.id) });
    expect(r.calls).toBe(3);
    expect(r.kept).toEqual(many.filter((x) => x.subject.startsWith("application")).map((x) => x.id));
  });

  it("keeps emails it has no header for instead of silently dropping them", async () => {
    const r = await rel.keepRelevantMails(matcher().llm, { question: "q", task: "t", mailIds: ["ghost-1", ...ids] });
    expect(r.kept).toContain("ghost-1");
  });

  it("ignores out-of-range numbers in the model's answer", async () => {
    const llm: any = { withStructuredOutput: () => ({ invoke: async () => ({ keep: [1, 999, -3, 0] }) }) };
    const r = await rel.keepRelevantMails(llm, { question: "q", task: "t", mailIds: ids });
    expect(r.kept).toEqual(ids.filter((id) => id.startsWith("alert-")));   // kind 1 = the six bank alerts
  });

  it("throws when the model fails or keeps nothing, so the caller doesn't trust the pool", async () => {
    await expect(rel.keepRelevantMails(matcher({ fail: true }).llm, { question: "q", task: "t", mailIds: ids })).rejects.toThrow(/LLM request failed|model down/);
    await expect(rel.keepRelevantMails(matcher({ keepNone: true }).llm, { question: "q", task: "t", mailIds: ids })).rejects.toThrow(/kept none/);
    const noList: any = { withStructuredOutput: () => ({ invoke: async () => ({ wrong: true }) }) };
    await expect(rel.keepRelevantMails(noList, { question: "q", task: "t", mailIds: ids })).rejects.toThrow(/no 'keep' list/);
  });

  it("falls back to plain JSON when structured output isn't available", async () => {
    const llm: any = { invoke: async (p: string) => ({ content: `{"keep":[${[...p.matchAll(/^(\d+)\. .*application/gm)].map((m) => m[1]).join(",")}]}` }) };
    const r = await rel.keepRelevantMails(llm, { question: "q", task: "t", mailIds: ids });
    expect(r.kept).toEqual(APPS.map((a) => a.id));
  });
});

describe("Planner follow-up context", () => {
  const ctx = async () => (await import("./prompts")).buildRecentContextBlock;

  it("says nothing for a fresh chat, so that prompt is unchanged", async () => {
    const build = await ctx();
    expect(build([])).toBe("");
    expect(build([{ role: "assistant", content: "hello" }])).toBe("");   // no question to carry
  });

  it("carries the last two questions with their answers, oldest first", async () => {
    const build = await ctx();
    const block = build([
      { role: "user", content: "how many KESTag charges in 2025?" },
      { role: "assistant", content: "162 charges." },
      { role: "user", content: "which plaza most often?" },
      { role: "assistant", content: "Riverside." },
      { role: "user", content: "what about jobs?" },
      { role: "assistant", content: "381 applications." },
    ]);
    expect(block).not.toContain("KESTag");                  // older than the window
    expect(block.indexOf("which plaza most often?")).toBeLessThan(block.indexOf("what about jobs?"));
    expect(block).toContain('You answered: "Riverside."');
  });

  it("truncates a long answer — a previous reply is often a rendered table", async () => {
    const build = await ctx();
    const block = build([{ role: "user", content: "list them" }, { role: "assistant", content: "x".repeat(5000) }]);
    expect(block).toContain("…");
    expect(block.length).toBeLessThan(1200);
  });

  it("tells the planner to ignore the context when the question stands alone", async () => {
    // Without this the planner carries last turn's year range into an unrelated question, which is
    // worse than no memory: the answer looks right and quietly covers the wrong mail.
    const block = (await ctx())([{ role: "user", content: "q" }, { role: "assistant", content: "a" }]);
    expect(block).toMatch(/IGNORE this block completely/);
    expect(block).toMatch(/do not carry over its date ranges/);
    expect(block).toMatch(/Never answer the earlier question/);
  });

  it("handles a pending question that has no answer yet", async () => {
    const block = (await ctx())([{ role: "user", content: "only the Springfield ones" }]);
    expect(block).toContain("only the Springfield ones");
    expect(block).not.toContain("You answered");
  });
});
