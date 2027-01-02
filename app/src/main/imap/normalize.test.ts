import { describe, it, expect } from "vitest";
import type { FetchMessageObject } from "imapflow";
import { folderTypeFor, specialUseToFolderType, toMessageRecord } from "./normalize";

const ctx = {
  accountId: "im_abc123456789",
  accountName: "Test Account",
  folder: "INBOX",
  folderType: "inbox",
  uidValidity: 1001,
};

function msg(overrides: Partial<FetchMessageObject> = {}): FetchMessageObject {
  return {
    seq: 1,
    uid: 42,
    flags: new Set<string>(),
    envelope: {
      subject: "Hello",
      messageId: "<abc123@mail.gmail.com>",
      date: new Date("2024-03-15T10:00:00Z"),
      from: [{ name: "Jane Doe", address: "jane@example.com" }],
    },
    size: 1234,
    ...overrides,
  };
}

describe("specialUseToFolderType / folderTypeFor", () => {
  it("maps every special-use flag InboxPie knows about", () => {
    expect(specialUseToFolderType("\\Inbox")).toBe("inbox");
    expect(specialUseToFolderType("\\Sent")).toBe("sent");
    expect(specialUseToFolderType("\\Drafts")).toBe("drafts");
    expect(specialUseToFolderType("\\Trash")).toBe("trash");
    expect(specialUseToFolderType("\\Junk")).toBe("junk");
    expect(specialUseToFolderType("\\Archive")).toBe("archives");
    expect(specialUseToFolderType("\\All")).toBe("all");
  });

  it("is case-insensitive and returns null for an unknown flag", () => {
    expect(specialUseToFolderType("\\INBOX")).toBe("inbox");
    expect(specialUseToFolderType("\\Flagged")).toBeNull();
    expect(specialUseToFolderType(undefined)).toBeNull();
  });

  it("folderTypeFor prefers the server's special-use flag over guessing the name", () => {
    expect(folderTypeFor({ path: "Some Random Name", specialUse: "\\All" })).toBe("all");
  });

  it("folderTypeFor falls back to name-guessing with no special-use flag", () => {
    expect(folderTypeFor({ path: "My Archive", specialUse: undefined })).toBe("archives");
  });
});

describe("toMessageRecord", () => {
  it("flags mail that came through a mailing list from the requested list headers", () => {
    expect(toMessageRecord(msg({ headers: Buffer.from("List-Unsubscribe: <mailto:u@x.com>\r\n\r\n") }), ctx)!.listMail).toBe(true);
    expect(toMessageRecord(msg({ headers: Buffer.from("\r\n") }), ctx)!.listMail).toBe(false);
    expect(toMessageRecord(msg(), ctx)!.listMail).toBeUndefined();
  });

  it("builds a complete record from a normal message", () => {
    const rec = toMessageRecord(msg(), ctx);
    expect(rec).not.toBeNull();
    expect(rec!.subject).toBe("Hello");
    expect(rec!.senderEmail).toBe("jane@example.com");
    expect(rec!.senderName).toBe("Jane Doe");
    expect(rec!.domain).toBe("example.com");
    expect(rec!.accountId).toBe(ctx.accountId);
    expect(rec!.folder).toBe("INBOX");
    expect(rec!.folderType).toBe("inbox");
    expect(rec!.provider).toBe("imap");
    expect(rec!.size).toBe(1234);
    expect(rec!.id).toBe(`${ctx.accountId}:abc123@mail.gmail.com`);
  });

  it("never populates body fields at scan time", () => {
    const rec = toMessageRecord(msg(), ctx)!;
    expect(rec.body_preview).toBeUndefined();
    expect(rec.body_display).toBeUndefined();
  });

  it("reads \\Seen as read — \\Unseen (a SEARCH key, never a FETCH flag) must not be checked", () => {
    const seen = toMessageRecord(msg({ flags: new Set(["\\Seen"]) }), ctx)!;
    expect(seen.read).toBe(true);

    const unseen = toMessageRecord(msg({ flags: new Set() }), ctx)!;
    expect(unseen.read).toBe(false);

    // The literal bug from the IMAP plan doc: testing for the absence of "\Unseen"
    // instead of the presence of "\Seen" would mark this message read. It must not.
    const withBogusFlag = toMessageRecord(msg({ flags: new Set(["\\Flagged"]) }), ctx)!;
    expect(withBogusFlag.read).toBe(false);
  });

  it("reads \\Flagged as starred", () => {
    const rec = toMessageRecord(msg({ flags: new Set(["\\Flagged"]) }), ctx)!;
    expect(rec.flagged).toBe(true);
  });

  it("falls back to the UID coordinate when there is no Message-ID", () => {
    const rec = toMessageRecord(msg({ envelope: { subject: "No ID", from: [{ address: "a@b.com" }] } }), ctx)!;
    expect(rec.id).toBe(`${ctx.accountId}:u${ctx.uidValidity}.42`);
  });

  it("falls back to a placeholder subject when the header is empty", () => {
    const rec = toMessageRecord(msg({ envelope: { from: [{ address: "a@b.com" }] } }), ctx)!;
    expect(rec.subject).toBe("(no subject)");
  });

  it("returns null when the UID is missing or invalid", () => {
    expect(toMessageRecord(msg({ uid: 0 }), ctx)).toBeNull();
    expect(toMessageRecord(msg({ uid: undefined as unknown as number }), ctx)).toBeNull();
  });

  it("handles a sender with no display name", () => {
    const rec = toMessageRecord(
      msg({ envelope: { subject: "s", from: [{ address: "bare@example.com" }] } }),
      ctx,
    )!;
    expect(rec.senderEmail).toBe("bare@example.com");
  });

  it("handles a missing From header without throwing, falling back like the other providers do", () => {
    const rec = toMessageRecord(msg({ envelope: { subject: "s" } }), ctx)!;
    // parseSender("") → "unknown@local", the same fallback Apple Mail and Thunderbird
    // already rely on for a message with no usable sender.
    expect(rec.senderEmail).toBe("unknown@local");
    expect(rec.domain).toBe("local");
  });

  it("decodes an RFC 2047 encoded-word subject", () => {
    const rec = toMessageRecord(
      msg({ envelope: { subject: "=?UTF-8?B?SGVsbG8gV29ybGQ=?=", from: [{ address: "a@b.com" }] } }),
      ctx,
    )!;
    expect(rec.subject).toBe("Hello World");
  });
});
