import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

// "list countries and their no of attacks": the mails state "User location: City, Country" in their text. The field
// is found by a rule a model writes from a few short snippets and code runs on every mail — never by sending the mail.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-extract-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

const A = "im_ex_a";
const B = "im_ex_b";
const SECRET = "ZZZZZZZZZZ".repeat(80);   // 800 chars of body tail that must never reach a model

const body = (ip: string, loc: string) =>
  `This email was sent from your website by the Wordfence plugin.\nA user with IP addr ${ip} has been locked out.\nUser IP: ${ip}\nUser hostname: ${ip}.example.net\n${loc ? `User location: ${loc}\n` : ""}\n${SECRET}`;

const BODIES: Record<string, string> = {
  w1: body("1.1.1.1", "Hyderabad, India"),
  w2: body("2.2.2.2", "Mumbai, India"),
  w3: body("3.3.3.3", "Berlin, Germany"),
  w4: body("4.4.4.4", "Pune, India"),
  w5: body("5.5.5.5", "Paris, France"),
  w6: body("6.6.6.6", ""),            // states no location at all
};

let db: import("../../db/inboxpie-db").InboxPieDB;
let extractField: typeof import("./extract-field").extractField;

/** A model that only ever sees what the prompt shows it, and reads "User location: City, Country" out of each snippet. */
function fakeLlm(opts: { fail?: boolean } = {}) {
  const prompts: string[] = [];
  const llm = {
    bindTools: () => ({
      invoke: async (msgs: Array<{ content: string }>) => {
        const prompt = String(msgs[0]!.content);
        prompts.push(prompt);
        if (opts.fail) throw new Error("model down");
        const emails = JSON.parse(prompt.slice(prompt.indexOf("Emails:") + 7)) as Array<{ mail_id: string; snippet: string }>;
        return { tool_calls: emails.flatMap((e) => {
          const m = e.snippet.match(/User location: .*, ([^|]+)/);
          return m ? [{ name: "record_value", args: { mail_id: e.mail_id, value: m[1]!.trim() } }] : [];
        }) };
      },
    }),
  };
  return { llm: llm as any, prompts };
}

const ctx = (llm: any, mailboxId = A) => ({ mailboxId, question: "list countries and their no of attacks", llm });
const count = (v: Map<string, string>) => {
  const out: Record<string, number> = {};
  for (const x of v.values()) out[x] = (out[x] ?? 0) + 1;
  return out;
};

function seed(mailboxId: string, ids: string[]) {
  db.upsertMailbox(mailboxId, `${mailboxId}@example.com`, undefined, "imap");
  const folderId = db.upsertFolder(mailboxId, "INBOX");
  db.insertMails(ids.map((id) => ({
    id, subject: "[Wordfence Alert] www.example.com User locked out from signing in", domain: "w.com", sender: "alerts@w.com",
    mailboxId, folderId, size: 1, date: "2025-01-01", folderType: "inbox", read: false,
  })));
  db.saveBodyTexts(ids.map((id) => ({ id, body_text: BODIES[id]! })));
}

beforeAll(async () => {
  db = (await import("../../db/inboxpie-db")).inboxPieDb;
  ({ extractField } = await import("./extract-field"));
  seed(A, ["w1", "w2", "w3", "w4", "w5", "w6"]);
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("extractField", () => {
  it("reads each mail's field from its snippet, in one call, and no model sees more than a snippet of any mail", async () => {
    const { llm, prompts } = fakeLlm();
    const r = await extractField(ctx(llm), "countries", ["w1", "w2", "w3", "w4", "w5", "w6"]);
    expect(count(r.values)).toEqual({ India: 3, Germany: 1, France: 1 });
    expect(r.byModel).toBe(5);
    expect(prompts).toHaveLength(1);                                   // 6 mails, 40 per call
    const sent = JSON.parse(prompts[0]!.slice(prompts[0]!.indexOf("Emails:") + 7)) as Array<{ snippet: string }>;
    for (const e of sent) expect(e.snippet.length).toBeLessThanOrEqual(300);
    expect(prompts[0]).not.toContain("Z".repeat(121));                 // the long body tail never goes whole
  });

  it("answers the same question again from the cache — only the mail with no value is looked at again", async () => {
    const { llm, prompts } = fakeLlm();
    const r = await extractField(ctx(llm), "country", ["w1", "w2", "w3", "w4", "w5", "w6"]);
    expect(count(r.values)).toEqual({ India: 3, Germany: 1, France: 1 });
    expect(r.cached).toBe(5);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"w6"');
    expect(prompts[0]).not.toContain('"w1"');
    expect(db.getMailFields(A, ["w6"], "country").has("w6")).toBe(false);   // a miss is never cached as "no value"
  });

  it("reads at most a fixed number of mails per question and reports the rest as not read", async () => {
    db.upsertMailbox("im_ex_e", "e@example.com", undefined, "imap");
    const fe = db.upsertFolder("im_ex_e", "INBOX");
    const ids = Array.from({ length: 650 }, (_, i) => `cap${i}`);
    db.insertMails(ids.map((id, i) => ({ id, subject: "Hello", domain: `d${i}.com`, sender: `a@d${i}.com`, mailboxId: "im_ex_e", folderId: fe, size: 1, date: "2025-01-01", folderType: "inbox", read: false })));
    db.saveBodyTexts(ids.map((id) => ({ id, body_text: body("1.1.1.1", "Lima, Peru") })));
    const { llm, prompts } = fakeLlm();
    const r = await extractField(ctx(llm, "im_ex_e"), "country", ids);
    expect(r.byModel).toBe(600);
    expect(r.unread).toBe(50);
    expect(prompts).toHaveLength(15);                                  // 600 / 40 per call
  });

  it("reports mails as not read — and caches nothing — when the model call fails", async () => {
    db.upsertMailbox("im_ex_f", "f@example.com", undefined, "imap");
    seed("im_ex_f", ["f1", "f2"].map((id) => { BODIES[id] = BODIES.w1!; return id; }));
    const r = await extractField(ctx(fakeLlm({ fail: true }).llm, "im_ex_f"), "country", ["f1", "f2"]);
    expect(r.values.size).toBe(0);
    expect(r.unread).toBe(2);
    expect(db.getMailFields("im_ex_f", ["f1", "f2"], "country").size).toBe(0);
  });

  it("keeps accounts apart: another account has no values", async () => {
    expect(db.getMailFields(B, ["w1", "w2"], "country").size).toBe(0);
    expect(db.getKnownFields(B)).toEqual([]);
    expect(db.getKnownFields(A).map((f) => f.field)).toContain("country");
  });

  it("reads a mail with no stored body from its subject, and counts a mail with no text at all as unread", async () => {
    db.upsertMailbox("im_ex_c", "c@example.com", undefined, "imap");
    const folderId = db.upsertFolder("im_ex_c", "INBOX");
    db.insertMails([
      { id: "subject-only", subject: "Lockout — User location: Oslo, Norway", domain: "w.com", sender: "a@w.com", mailboxId: "im_ex_c", folderId, size: 1, date: "2025-01-01", folderType: "inbox", read: false },
      { id: "no-text", subject: "", domain: "w.com", sender: "a@w.com", mailboxId: "im_ex_c", folderId, size: 1, date: "2025-01-01", folderType: "inbox", read: false },
    ]);
    const { llm, prompts } = fakeLlm();
    const r = await extractField(ctx(llm, "im_ex_c"), "country", ["subject-only", "no-text"]);
    expect(r.values.get("subject-only")).toBe("Norway");
    expect(prompts.at(-1)).toContain("Subject: Lockout");
    expect(r.unread).toBe(1);
  });
});
