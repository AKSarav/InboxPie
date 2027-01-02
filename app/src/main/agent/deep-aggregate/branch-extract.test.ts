import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

// The pipeline's counting step: values come from the mails' own text (or their own date), counting is code.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-branch-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

const M = "im_br";
let db: import("../../db/inboxpie-db").InboxPieDB;
let branchNode: typeof import("./graph").branchNode;

const TEXT: Record<string, string> = {
  p1: "Payment received\nAmount: 1,200.50\nStatus: ok",
  p2: "Payment received\nAmount: 300\nStatus: ok",
  p3: "Payment received\nAmount: 99.50\nStatus: ok",
  p4: "Payment received\nAmount: 10\nStatus: ok",
};
const DATES: Record<string, string> = { p1: "2025-01-05T00:00:00Z", p2: "2025-01-20T00:00:00Z", p3: "2025-02-03T00:00:00Z", p4: "2025-02-10T00:00:00Z" };

function fakeLlm() {
  return {
    bindTools: () => ({
      invoke: async (msgs: Array<{ content: string }>) => {
        // the snippet reader: read "Amount: X" out of each snippet
        const prompt = String(msgs[0]!.content);
        const emails = JSON.parse(prompt.slice(prompt.indexOf("Emails:") + 7)) as Array<{ mail_id: string; snippet: string }>;
        return { tool_calls: emails.flatMap((e) => {
          const m = e.snippet.match(/Amount: ([\d.,]+)/);
          return m ? [{ name: "record_value", args: { mail_id: e.mail_id, value: m[1] } }] : [];
        }) };
      },
    }),
  } as any;
}

// a tag is selected, so the metadata matcher (a model call of its own) does not run
const scope = () => ({ mailboxId: M, tags: ["t"], ids: new Set(Object.keys(TEXT)) }) as any;
const plan = (over: object) => ({
  fits_aggregation: true, task_summary: "t", search_query: "q", keyword: "", restrict_to_keyword: false, filters: {},
  reduce_keys: [{ key: "month", type: "DATE" }], measure: "count", chart_type: "bar_chart", ...over,
}) as any;

beforeAll(async () => {
  db = (await import("../../db/inboxpie-db")).inboxPieDb;
  ({ branchNode } = await import("./graph"));
  db.upsertMailbox(M, "br@example.com", undefined, "imap");
  const folderId = db.upsertFolder(M, "INBOX");
  db.insertMails(Object.keys(TEXT).map((id) => ({
    id, subject: "Payment received", domain: "pay.com", sender: "pay@pay.com", mailboxId: M, folderId, size: 1,
    date: DATES[id]!, folderType: "inbox", read: false,
  })));
  db.saveBodyTexts(Object.entries(TEXT).map(([id, body_text]) => ({ id, body_text })));
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const toObj = (p: Record<string, { count: number; sum: number; max: number; min: number }>, f: (a: any) => number) =>
  Object.fromEntries(Object.entries(p).map(([k, v]) => [k, f(v)]));

describe("branchNode", () => {
  it("counts by the mail's own date for a DATE dimension, with no model call", async () => {
    const llm = { bindTools: () => { throw new Error("no model call expected"); } } as any;
    const out = await branchNode({ plan: plan({}), question: "emails per month", mailIds: Object.keys(TEXT) } as any, llm, () => {}, undefined, scope());
    expect(toObj(out.partials, (a) => a.count)).toEqual({ "Jan 2025": 2, "Feb 2025": 2 });
  });

  it("sums an amount read from the text, grouped by month", async () => {
    const p = plan({ measure: { op: "sum", sum: "amount", sum_type: "AMOUNT" } });
    const out = await branchNode({ plan: p, question: "total amount per month", mailIds: Object.keys(TEXT) } as any, fakeLlm(), () => {}, undefined, scope());
    expect(toObj(out.partials, (a) => a.sum)).toEqual({ "Jan 2025": 1500.5, "Feb 2025": 109.5 });
    // the sources: which emails went into each group, with the value read from each
    expect(out.sources["Jan 2025"]).toEqual([{ id: "p1", value: "1,200.50" }, { id: "p2", value: "300" }]);
    expect(out.considered).toBe(4);
  });

  it("returns the most recent date for a DATE measure", async () => {
    const p = plan({ reduce_keys: [{ key: "year", type: "DATE" }], measure: { op: "highest", sum: "payment date", sum_type: "DATE" } });
    const out = await branchNode({ plan: p, question: "last payment", mailIds: Object.keys(TEXT) } as any, fakeLlm(), () => {}, undefined, scope());
    expect(out.partials["2025"]!.max).toBe(20250210);
  });

  it("refuses to run without an account scope", async () => {
    await expect(branchNode({ plan: plan({}), question: "q", mailIds: ["p1"] } as any, fakeLlm(), () => {}, undefined, null)).rejects.toThrow();
  });
});
