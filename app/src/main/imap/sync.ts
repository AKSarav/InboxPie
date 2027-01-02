/**
 * Incremental sync: decide what range of one folder actually needs fetching.
 *
 * UIDVALIDITY is the whole story. As long as it hasn't changed, UIDs are permanent and
 * monotonic, so "everything after the last one we saw" is always correct. The moment it
 * changes, every UID the server hands out is unrelated to the ones we stored — the
 * folder must be treated as never-before-seen, or sync would silently skip real mail
 * or map it to the wrong row.
 */
import { inboxPieDb } from "../db/inboxpie-db";

/**
 * Call once the folder is actually open and its current UIDVALIDITY is known.
 * Returns the UID to resume from — 0 forces a full re-scan when validity moved, or on
 * a folder that has never been synced.
 */
export function reconcileAfterOpen(
  accountId: string,
  folder: string,
  currentUidValidity: number,
): number {
  const stored = inboxPieDb.getImapSyncState(accountId, folder);
  // No stored watermark? The mail we hold still says where we got to — its locators
  // carry the UID and the UIDVALIDITY generation. Resuming from there turns a
  // re-download of the whole mailbox into a fetch of what is new. (The stored
  // watermark wins when it exists: it is the stronger claim, backed by the scan
  // that wrote it.)
  const state = stored ?? inboxPieDb.getDerivedImapSyncState(accountId, folder);
  if (!state || state.uidValidity == null) return 0;
  if (state.uidValidity !== currentUidValidity) {
    // Stale watermark — drop it rather than leave a wrong one lying around.
    console.warn(
      `[imap] ${accountId}/${folder}: the server renumbered this folder (UIDVALIDITY ${state.uidValidity} → ` +
      `${currentUidValidity}) — every stored UID is stale, so it has to be fetched in full`,
    );
    inboxPieDb.clearImapSyncState(accountId, folder);
    return 0;
  }
  // A watermark is a promise: "every message in this folder up to UID N is stored
  // locally". If the ACCOUNT holds no mail at all, that promise cannot be true for
  // any of its folders — the data was deleted without the watermark (an account
  // reset that forgot it, a restore from an older copy of the database). Resuming
  // from N would skip the folder and the account would come back with one or two
  // mails. A watermark without any mail behind it is meaningless: drop it and fetch
  // the folder from the beginning.
  //
  // The check is on the ACCOUNT's mail count, never the folder's: one message can
  // live in several folders at once (Gmail labels every copy) and the local rows are
  // deduplicated by message id, so a folder's own row count is legitimately zero
  // while the account holds thousands of mails.
  if (inboxPieDb.getMailCount(accountId) === 0) {
    inboxPieDb.clearImapSyncState(accountId, folder);
    return 0;
  }
  return state.lastUid;
}

/**
 * Persist a folder's watermark. Only call this after the folder's scan completed in
 * full — a partial scan (network drop, cancellation) must not advance it, or the
 * skipped remainder would never be fetched on the next run.
 */
export function commitFolderSync(
  accountId: string,
  folder: string,
  uidValidity: number,
  maxUid: number,
): void {
  inboxPieDb.saveImapSyncState(accountId, folder, uidValidity, maxUid);
}

/**
 * Store one chunk of a scan, THEN move the folder's watermark — in that order, always. `store` throwing
 * means the mail is not on disk, so the watermark must not move past it: a later sync would skip it and
 * the account would silently come back with one or two mails.
 */
export function storeBatchThenCommit<R>(
  records: R[],
  watermark: { accountId: string; folder: string; uidValidity: number; maxUid: number },
  store: (records: R[]) => void,
): void {
  store(records);
  commitFolderSync(watermark.accountId, watermark.folder, watermark.uidValidity, watermark.maxUid);
}
