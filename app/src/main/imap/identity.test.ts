import { describe, it, expect } from "vitest";
import { decodeLocator, encodeLocator, isImapAccountId, makeAccountId, makeMailId, normalizeMessageId } from "./identity";

describe("makeAccountId", () => {
  it("is stable for the same host+email", () => {
    const a = makeAccountId("imap.gmail.com", "user@gmail.com");
    const b = makeAccountId("imap.gmail.com", "user@gmail.com");
    expect(a).toBe(b);
  });

  it("is case-insensitive on both host and email", () => {
    const a = makeAccountId("IMAP.GMAIL.COM", "User@Gmail.com");
    const b = makeAccountId("imap.gmail.com", "user@gmail.com");
    expect(a).toBe(b);
  });

  it("differs for the same address on a different server", () => {
    const a = makeAccountId("imap.gmail.com", "user@example.com");
    const b = makeAccountId("outlook.office365.com", "user@example.com");
    expect(a).not.toBe(b);
  });

  it("carries the im_ prefix, matching the am_/tb_ convention", () => {
    expect(makeAccountId("imap.gmail.com", "a@b.com")).toMatch(/^im_[0-9a-f]{12}$/);
  });

  it("isImapAccountId recognises only that prefix", () => {
    const id = makeAccountId("imap.gmail.com", "a@b.com");
    expect(isImapAccountId(id)).toBe(true);
    expect(isImapAccountId("am_1234")).toBe(false);
    expect(isImapAccountId("tb_server1")).toBe(false);
  });
});

describe("normalizeMessageId", () => {
  it("strips angle brackets and whitespace", () => {
    expect(normalizeMessageId("  <abc123@mail.gmail.com>  ")).toBe("abc123@mail.gmail.com");
  });
  it("passes through a bare id unchanged", () => {
    expect(normalizeMessageId("abc123@mail.gmail.com")).toBe("abc123@mail.gmail.com");
  });
  it("is empty for null/undefined", () => {
    expect(normalizeMessageId(null)).toBe("");
    expect(normalizeMessageId(undefined)).toBe("");
  });
});

describe("makeMailId", () => {
  const accountId = "im_abc123456789";

  it("prefers the Message-ID when present", () => {
    const id = makeMailId(accountId, "<msg1@gmail.com>", 1001, 42);
    expect(id).toBe(`${accountId}:msg1@gmail.com`);
  });

  it("falls back to the UID coordinate when there is no Message-ID", () => {
    const id = makeMailId(accountId, null, 1001, 42);
    expect(id).toBe(`${accountId}:u1001.42`);
  });

  it("falls back for an empty-string Message-ID too", () => {
    const id = makeMailId(accountId, "", 1001, 42);
    expect(id).toBe(`${accountId}:u1001.42`);
  });

  it("is scoped by account — the same Message-ID on two accounts yields two ids", () => {
    const other = "im_ffffffffffff";
    const id1 = makeMailId(accountId, "<same@msg>", 1, 1);
    const id2 = makeMailId(other, "<same@msg>", 1, 1);
    expect(id1).not.toBe(id2);
  });
});

describe("locator encode/decode round-trip", () => {
  it("round-trips a well-formed locator", () => {
    const loc = { accountId: "im_abc", folder: "INBOX", uidValidity: 1001, uid: 55 };
    const decoded = decodeLocator(encodeLocator(loc));
    expect(decoded).toEqual(loc);
  });

  it("returns null for garbage input", () => {
    expect(decodeLocator("not json")).toBeNull();
    expect(decodeLocator("")).toBeNull();
    expect(decodeLocator(null)).toBeNull();
    expect(decodeLocator(undefined)).toBeNull();
  });

  it("returns null when a required field is missing", () => {
    expect(decodeLocator(JSON.stringify({ accountId: "im_abc", folder: "INBOX" }))).toBeNull();
  });

  it("returns null for a non-positive uid", () => {
    expect(decodeLocator(JSON.stringify({ accountId: "im_abc", folder: "INBOX", uidValidity: 1, uid: 0 }))).toBeNull();
  });
});
