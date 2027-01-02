import { describe, it, expect, vi, beforeEach } from "vitest";

import { encodeLocator } from "../imap/identity";

// Stand in for the network: withAccountConnection hands the callback a fake client we control.
const mocks = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../imap/connection", async (orig) => ({
  ...(await orig<typeof import("../imap/connection")>()),
  withAccountConnection: mocks.connect,
}));

import { ImapAuthError } from "../imap/connection";
import { imapProvider } from "./imap";

const loc = (uid: number) => encodeLocator({ accountId: "im_x", folder: "INBOX", uidValidity: 1, uid });

/** A client whose message `dieAt` kills the connection; every other message reads as "text <uid>". */
function client(opts: { dieAt?: number; badUid?: number } = {}) {
  const c = {
    usable: true,
    async mailboxOpen() { return { uidValidity: 1 }; },
    async fetchOne(uid: string, q: { bodyStructure?: boolean }) {
      const n = Number(uid);
      if (n === opts.dieAt) { c.usable = false; throw new Error("socket closed"); }
      if (n === opts.badUid) return false;
      if (q.bodyStructure) return { uid: n, bodyStructure: { type: "text/plain", encoding: "7bit" } };
      return { uid: n, bodyParts: new Map([["1", Buffer.from(`text ${n}`)]]) };
    },
  };
  return c;
}

function run(ids: string[], shouldCancel?: () => boolean) {
  const got = new Map<string, string | null>();
  const errors = new Map<string, string>();
  return imapProvider.fetchMessageBodies!(ids, (id, body, err) => { got.set(id, body); if (err) errors.set(id, err); }, shouldCancel)
    .then(() => ({ got, errors }));
}

beforeEach(() => { mocks.connect.mockReset(); });

describe("imapProvider.fetchMessageBodies", () => {
  it("reads every body over ONE connection", async () => {
    mocks.connect.mockImplementation((_a: string, fn: (c: unknown) => unknown) => fn(client()));
    const { got } = await run([loc(1), loc(2), loc(3)]);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect([...got.values()]).toEqual(["text 1", "text 2", "text 3"]);
  });

  it("reports a message that cannot be read and carries on with the rest", async () => {
    mocks.connect.mockImplementation((_a: string, fn: (c: unknown) => unknown) => fn(client({ badUid: 2 })));
    const { got, errors } = await run([loc(1), loc(2), loc(3)]);
    expect(got.get(loc(1))).toBe("text 1");
    expect(got.get(loc(2))).toBeNull();
    expect(errors.get(loc(2))).toContain("not found");
    expect(got.get(loc(3))).toBe("text 3");
  });

  it("continues on a fresh connection, from the message the old one died on", async () => {
    let calls = 0;
    mocks.connect.mockImplementation((_a: string, fn: (c: unknown) => unknown) => fn(client(++calls === 1 ? { dieAt: 2 } : {})));
    const { got } = await run([loc(1), loc(2), loc(3)]);
    expect(calls).toBe(2);
    expect([...got.values()]).toEqual(["text 1", "text 2", "text 3"]);
  });

  it("gives up after three connections and reports the rest as failed", async () => {
    mocks.connect.mockImplementation((_a: string, fn: (c: unknown) => unknown) => fn(client({ dieAt: 2 })));
    const { got, errors } = await run([loc(1), loc(2), loc(3)]);
    expect(mocks.connect).toHaveBeenCalledTimes(3);
    expect(got.get(loc(1))).toBe("text 1");
    expect(got.get(loc(2))).toBeNull();
    expect(errors.get(loc(3))).toContain("socket closed");
  });

  it("does not retry a rejected sign-in", async () => {
    mocks.connect.mockRejectedValue(new ImapAuthError("im_x", "a@b.com", "password"));
    const { got, errors } = await run([loc(1), loc(2)]);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect([...got.values()]).toEqual([null, null]);
    expect(errors.get(loc(1))).toContain("rejected");
  });

  it("an error while SAVING a body stops the batch with that error — it is not retried or recorded as a failed read", async () => {
    mocks.connect.mockImplementation((_a: string, fn: (c: unknown) => unknown) => fn(client()));
    const calls: string[] = [];
    await expect(imapProvider.fetchMessageBodies!([loc(1), loc(2), loc(3)], (id) => {
      calls.push(id);
      if (id === loc(2)) throw new Error("database is locked");
    })).rejects.toThrow("database is locked");
    expect(mocks.connect).toHaveBeenCalledTimes(1);   // not retried over new connections
    expect(calls).toEqual([loc(1), loc(2)]);          // loc(2) delivered once, never again as a failure
  });

  it("stops without error when cancelled", async () => {
    mocks.connect.mockImplementation((_a: string, fn: (c: unknown) => unknown) => fn(client()));
    let n = 0;
    const { got } = await run([loc(1), loc(2), loc(3), loc(4)], () => n++ >= 3);
    expect(got.size).toBeLessThan(4);
  });
});
