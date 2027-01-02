import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// inboxpie-db resolves ~/.inboxpie at import time — point HOME at a throwaway dir first.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-chats-"));
const realHome = process.env.HOME;
process.env.HOME = tmpHome;

let db: import("./inboxpie-db").InboxPieDB;
const A = "im_a";
const B = "im_b";
const S1 = "11111111-1111-1111-1111-111111111111";
const S2 = "22222222-2222-2222-2222-222222222222";

const turn = (user: string, answer = `answer to ${user}`) => ({
  title: user.slice(0, 20), user, assistant: { content: answer, meta: { thinking: "hm", steps: [{ label: "Searching emails" }], responseType: "text", widgetHtml: "", htmlWidget: "" } },
});

beforeAll(async () => {
  db = (await import("./inboxpie-db")).inboxPieDb;
  db.upsertMailbox(A, "a@example.com", undefined, "imap");
  db.upsertMailbox(B, "b@example.com", undefined, "imap");
});

afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("chat sessions", () => {
  it("a session is created by its first turn and grows with the next ones, keeping what is needed to redraw it", () => {
    db.saveChatTurn(A, S1, turn("How many Amazon emails?"));
    db.saveChatTurn(A, S1, { ...turn("And in 2025?"), tags: ["Shopping"], agentId: "builtin:finance" });

    const s = db.getChatSession(A, S1)!;
    expect(s.title).toBe("How many Amazon emai");               // the title comes from the FIRST question and stays
    expect(s.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(s.messages[1]!.meta).toMatchObject({ thinking: "hm", responseType: "text" });
    expect(s.tags).toEqual(["Shopping"]);
    expect(s.agentId).toBe("builtin:finance");
  });

  it("lists an account's sessions newest first, with message counts", () => {
    db.saveChatTurn(A, S2, turn("Second chat"));
    db.saveChatTurn(A, S1, turn("Back to the first"));
    const list = db.listChatSessions(A);
    expect(list.map((s) => s.id)).toEqual([S1, S2]);            // S1 was touched last
    expect(list.map((s) => s.messageCount)).toEqual([6, 2]);
  });

  it("never shows, renames, deletes or writes into another account's session", () => {
    expect(db.listChatSessions(B)).toEqual([]);
    expect(db.getChatSession(B, S1)).toBeNull();
    expect(db.renameChatSession(B, S1, "mine now")).toBe(false);
    expect(db.deleteChatSession(B, S1)).toBe(false);
    expect(() => db.saveChatTurn(B, S1, turn("sneaky"))).toThrow(/isn't available/);
    expect(db.getChatSession(A, S1)!.messages).toHaveLength(6);   // untouched
  });

  it("renames and deletes its own; deleting takes the messages with it", () => {
    expect(db.renameChatSession(A, S2, "Renamed")).toBe(true);
    expect(db.getChatSession(A, S2)!.title).toBe("Renamed");
    expect(db.deleteChatSession(A, S2)).toBe(true);
    expect(db.getChatSession(A, S2)).toBeNull();
    expect((db as any).get().prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?").get(S2).n).toBe(0);
  });

  it("deleteAllChatSessions clears one account and reports the ids; resetting or removing an account does too", () => {
    db.saveChatTurn(B, S2, turn("B's chat"));
    expect(db.deleteAllChatSessions(A)).toEqual([S1]);
    expect(db.listChatSessions(B)).toHaveLength(1);                 // B untouched

    db.saveChatTurn(A, S1, turn("again"));
    db.resetAccountData(A);
    expect(db.listChatSessions(A)).toEqual([]);

    db.upsertMailbox(A, "a@example.com", undefined, "imap");
    db.saveChatTurn(A, S1, turn("once more"));
    db.deleteImapAccount(A);
    expect(db.listChatSessions(A)).toEqual([]);
    expect(db.listChatSessions(B)).toHaveLength(1);
  });
});
