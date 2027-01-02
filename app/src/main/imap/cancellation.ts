/**
 * Scan cancellation for IMAP.
 *
 * An IMAP sync is a network operation that can run for many minutes on a large mailbox, and it has to be
 * abortable on window reload or app quit — otherwise `cancelBackgroundWork()` returns
 * immediately while a scan keeps running against a window that no longer exists.
 *
 * This lives outside `MailProvider` deliberately: only IMAP needs it, and adding a
 * `signal` parameter to the shared interface would force every provider to accept one
 * it has no use for. `ImapProvider.fetchMessages` registers a controller for the
 * duration of its scan; `cancelBackgroundWork()` (src/main/ipc/handlers.ts) calls
 * `cancelImapScans()` alongside its existing cancellation of chat and indexing.
 */

let active: AbortController | null = null;

/** Call at the start of a scan. Aborts any previous one still registered — there should only ever be one. */
export function beginImapScan(): AbortController {
  active?.abort();
  const controller = new AbortController();
  active = controller;
  return controller;
}

/** Call in a `finally` once the scan this controller belongs to has ended, successfully or not. */
export function endImapScan(controller: AbortController): void {
  if (active === controller) active = null;
}

export function cancelImapScans(): void {
  active?.abort();
}
