/**
 * Cross-folder deduplication.
 *
 * Gmail (and anything else with a label model behind an IMAP façade) serves the same
 * message in several mailboxes at once: a message in your inbox also lives in
 * "[Gmail]/All Mail", and a sent message appears in both "[Gmail]/Sent Mail" and
 * "[Gmail]/All Mail". IMAP reports each copy as a separate message with its own UID.
 *
 * Left alone, a Gmail user scanning INBOX + All Mail would see roughly double the mail
 * they actually have, and every count in every analytics view would be wrong.
 *
 * `mails.id` is keyed on the Message-ID, so SQLite's INSERT OR IGNORE would already
 * collapse the duplicates — but it would keep whichever copy happened to be inserted
 * first, making the folder attribution depend on scan order. That is why the decision
 * is made here, deterministically, before anything reaches the database.
 */
import type { MessageRecord } from "../../../shared/message-record";

/**
 * Lower rank wins. The ordering answers "if this message is in several folders, which
 * one would the user say it is in?" — the inbox, before its archive copy, long before
 * the catch-all.
 */
const FOLDER_RANK: Record<string, number> = {
  inbox:    0,
  sent:     1,
  drafts:   2,
  archives: 3,
  custom:   4,   // the user's own labels and folders
  all:      5,   // Gmail's "All Mail" — a copy of nearly everything
  junk:     6,
  trash:    7,
};

export function folderRank(folderType: string): number {
  return FOLDER_RANK[folderType] ?? FOLDER_RANK.custom!;
}

/**
 * Keep one record per id, preferring the copy in the most meaningful folder.
 *
 * Ties (the same message in two custom folders) are broken by folder name so the result
 * does not depend on the order the server listed the folders in — a scan re-run must
 * produce byte-identical output, or re-scans would churn rows for no reason.
 */
export function dedupeByMailId(records: MessageRecord[]): {
  records: MessageRecord[];
  removed: number;
} {
  const best = new Map<string, MessageRecord>();

  for (const rec of records) {
    const key = String(rec.id);
    const existing = best.get(key);
    if (!existing) {
      best.set(key, rec);
      continue;
    }

    const a = folderRank(rec.folderType);
    const b = folderRank(existing.folderType);
    if (a < b || (a === b && rec.folder < existing.folder)) best.set(key, rec);
  }

  return { records: [...best.values()], removed: records.length - best.size };
}
