import { describe, it, expect } from "vitest";
import type { MessageRecord } from "../../../shared/message-record";
import { dedupeByMailId, folderRank } from "./dedupe";

function rec(id: string, folder: string, folderType: string): MessageRecord {
  return {
    id, subject: "s", author: "a", senderName: "a", senderEmail: "a@b.com", domain: "b.com",
    date: "2024-01-01T00:00:00.000Z", year: 2024, month: 1, monthName: "Jan",
    read: false, flagged: false, folder, folderType, account: "acct", accountId: "im_x",
    tags: [], size: 100,
  };
}

describe("folderRank", () => {
  it("ranks inbox first and trash last", () => {
    expect(folderRank("inbox")).toBeLessThan(folderRank("sent"));
    expect(folderRank("sent")).toBeLessThan(folderRank("archives"));
    expect(folderRank("archives")).toBeLessThan(folderRank("all"));
    expect(folderRank("all")).toBeLessThan(folderRank("junk"));
    expect(folderRank("junk")).toBeLessThan(folderRank("trash"));
  });

  it("treats an unknown folder type as custom", () => {
    expect(folderRank("some-weird-label")).toBe(folderRank("custom"));
  });
});

describe("dedupeByMailId", () => {
  it("keeps a message that appears once", () => {
    const { records, removed } = dedupeByMailId([rec("m1", "INBOX", "inbox")]);
    expect(records).toHaveLength(1);
    expect(removed).toBe(0);
  });

  it("the Gmail case: INBOX copy wins over the All Mail copy, regardless of scan order", () => {
    const inboxFirst = dedupeByMailId([
      rec("m1", "INBOX", "inbox"),
      rec("m1", "[Gmail]/All Mail", "all"),
    ]);
    expect(inboxFirst.records).toHaveLength(1);
    expect(inboxFirst.records[0]!.folder).toBe("INBOX");
    expect(inboxFirst.removed).toBe(1);

    const allMailFirst = dedupeByMailId([
      rec("m1", "[Gmail]/All Mail", "all"),
      rec("m1", "INBOX", "inbox"),
    ]);
    expect(allMailFirst.records).toHaveLength(1);
    expect(allMailFirst.records[0]!.folder).toBe("INBOX");
  });

  it("a Sent message also beats its All Mail copy", () => {
    const { records } = dedupeByMailId([
      rec("m1", "[Gmail]/All Mail", "all"),
      rec("m1", "[Gmail]/Sent Mail", "sent"),
    ]);
    expect(records[0]!.folder).toBe("[Gmail]/Sent Mail");
  });

  it("is stable under reordering: result does not depend on input order", () => {
    const a = [rec("m1", "Archive", "archives"), rec("m1", "Projects", "custom")];
    const b = [rec("m1", "Projects", "custom"), rec("m1", "Archive", "archives")];
    expect(dedupeByMailId(a).records[0]!.folder).toBe(dedupeByMailId(b).records[0]!.folder);
  });

  it("breaks a same-rank tie by folder name, deterministically either way round", () => {
    const a = [rec("m1", "Projects", "custom"), rec("m1", "Work", "custom")];
    const b = [rec("m1", "Work", "custom"), rec("m1", "Projects", "custom")];
    // "Projects" < "Work" lexicographically
    expect(dedupeByMailId(a).records[0]!.folder).toBe("Projects");
    expect(dedupeByMailId(b).records[0]!.folder).toBe("Projects");
  });

  it("leaves distinct messages alone", () => {
    const { records, removed } = dedupeByMailId([
      rec("m1", "INBOX", "inbox"),
      rec("m2", "INBOX", "inbox"),
    ]);
    expect(records).toHaveLength(2);
    expect(removed).toBe(0);
  });
});
