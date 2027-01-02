/**
 * The cheap "is there new mail?" check behind the New mail popup. One STATUS on INBOX per account (milliseconds), compared
 * with the stored sync watermark; only when the server is past it, one read-only UID search counts the new messages.
 * Nothing is downloaded — the user's Sync (or the popup's Show) does that.
 */
import type { ImapFlow } from "imapflow";

export interface InboxWatermark { uidValidity: number | null; lastUid: number }

/** Whether STATUS says INBOX is past the watermark. A changed UIDVALIDITY means the numbers don't compare: let the next sync sort it out. */
export function inboxMovedOn(mark: InboxWatermark, status: { uidNext?: number; uidValidity?: bigint | number }): boolean {
  if (mark.uidValidity != null && status.uidValidity != null && Number(status.uidValidity) !== mark.uidValidity) return false;
  return (status.uidNext ?? 0) - 1 > mark.lastUid;
}

/** New messages in INBOX since the last sync of it (0 when none, or when it can't tell). */
export async function countNewInInbox(client: ImapFlow, mark: InboxWatermark): Promise<number> {
  const status = await client.status("INBOX", { uidNext: true, uidValidity: true });
  if (!status || !inboxMovedOn(mark, status)) return 0;
  const lock = await client.getMailboxLock("INBOX", { readOnly: true });
  try {
    const uids = await client.search({ uid: `${mark.lastUid + 1}:*` }, { uid: true });
    return (uids || []).filter((u) => u > mark.lastUid).length;   // "n:*" always matches the last message, even an old one
  } finally {
    lock.release();
  }
}
