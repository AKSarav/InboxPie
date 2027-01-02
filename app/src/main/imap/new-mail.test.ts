import { describe, it, expect } from "vitest";
import { inboxMovedOn, countNewInInbox } from "./new-mail";

describe("new mail check", () => {
  it("is past the watermark only when the server's next UID moved on, with the same UIDVALIDITY", () => {
    expect(inboxMovedOn({ uidValidity: 5, lastUid: 100 }, { uidNext: 101, uidValidity: 5n })).toBe(false);
    expect(inboxMovedOn({ uidValidity: 5, lastUid: 100 }, { uidNext: 128, uidValidity: 5n })).toBe(true);
    expect(inboxMovedOn({ uidValidity: 5, lastUid: 100 }, { uidNext: 900, uidValidity: 6n })).toBe(false);   // renumbered: can't compare
  });

  it("counts only UIDs past the watermark, and opens the folder only when STATUS says there is something", async () => {
    let locked = 0;
    const client = (uidNext: number, found: number[]) => ({
      status: async () => ({ uidNext, uidValidity: 5n }),
      getMailboxLock: async () => { locked++; return { release() {} }; },
      search: async () => found,
    }) as any;
    expect(await countNewInInbox(client(101, []), { uidValidity: 5, lastUid: 100 })).toBe(0);
    expect(locked).toBe(0);
    expect(await countNewInInbox(client(104, [100, 101, 103]), { uidValidity: 5, lastUid: 100 })).toBe(2);   // "101:*" also returns the old last one
    expect(locked).toBe(1);
  });
});

describe("a dropped connection", () => {
  it("is handled on the client, not thrown as an uncaught exception (the crash dialog)", async () => {
    const { buildClient } = await import("./connection");
    const client = buildClient({ id: "a", email: "a@x.com", host: "127.0.0.1", port: 1, secure: false, password: "p" } as any);
    expect(() => client.emit("error", Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" }))).not.toThrow();
  });
});
