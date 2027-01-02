/**
 * Connection status for remote (IMAP) accounts.
 *
 * The status is written wherever the app actually talks to an account's server, so it always
 * describes the LAST real contact — never a guess. That is what lets the account switcher show
 * "Connected · 2 min ago" or "Sign-in expired" as subtext, so the user can see which of their
 * accounts will fail before pressing Scan rather than after.
 *
 * The last failure's message is kept alongside it (short, human-readable, never a credential)
 * so the UI can say what went wrong without the user having to reproduce it.
 */
import { inboxPieDb } from "../db/inboxpie-db";
import type { ImapSyncStatus } from "../../../shared/message-record";

/**
 * Record the outcome of a server contact.
 *
 * Never throws: a failed status write must not break the operation it describes — the mail
 * still synced, and losing the status note is strictly better than losing the sync.
 */
export function markImapStatus(accountId: string, status: ImapSyncStatus, error?: string | null): void {
  try {
    inboxPieDb.setImapAccountStatus(accountId, status, error ?? null);
  } catch (e) {
    console.warn("[imap] could not record connection status:", (e as Error).message);
  }
}

/**
 * A short, human-readable summary of a failure.
 *
 * The raw protocol text ("Invalid credentials (Failure)") sends users down the wrong path, so
 * the first line only, trimmed — enough to recognise, not a wall of protocol noise.
 */
export function shortError(e: unknown): string {
  const message = (e as { message?: string })?.message;
  return (message ? String(message) : "Connection failed").split("\n")[0].slice(0, 140);
}
