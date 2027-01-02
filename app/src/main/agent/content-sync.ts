/**
 * Content download — stores the text of every email of an account, in the background, newest first.
 *
 * The agentic search reads bodies locally (and `mails_body_fts` searches them) instead of asking the mail server one
 * question at a time. Uses the same reader as a question does (fetchContentForEmails: one connection per account,
 * text parts only, never attachments), in chunks, so a pause or quit loses nothing: what was read is already saved.
 * Trash and Junk are skipped. A body that can't be read is marked failed and not retried every run.
 */

import { inboxPieDb } from "../db/inboxpie-db";
import { fetchContentForEmails } from "./content-fetcher";

const CHUNK = 200;
const REST_MS = 250;
/** Runs in a row where a whole chunk failed before its mails are written off — one failed run is usually offline. */
const STRIKES_BEFORE_GIVING_UP = 3;
const strikes = new Map<string, number>();

export interface ContentSyncDeps {
  fetch?: typeof fetchContentForEmails;
  sleep?: (ms: number) => Promise<void>;
  /** AgentChat comes first: while a question runs, the download waits between chunks. */
  isChatBusy?: () => boolean;
  /** Called after each chunk is saved (the UI refreshes; Deep search picks up the new bodies). */
  onChunk?: (stored: number) => void | Promise<void>;
}

export async function syncAllContent(
  mailboxId: string,
  shouldCancel: () => boolean,
  deps: ContentSyncDeps = {},
): Promise<{ stored: number; failed: number; stopped?: string }> {
  const fetch = deps.fetch ?? fetchContentForEmails;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let stored = 0, failed = 0;
  while (!shouldCancel()) {
    while (deps.isChatBusy?.() && !shouldCancel()) await sleep(1000);
    const ids = inboxPieDb.getMailsMissingBody(mailboxId, CHUNK);
    if (!ids.length) break;
    // stop mid-chunk too when a question or a sync starts — what wasn't reached is simply read on the next pass
    const results = await fetch(ids, undefined, () => shouldCancel() || !!deps.isChatBusy?.());
    const ok = results.filter((r) => r.body_text).length;
    const bad = results.filter((r) => !r.body_text && r.error).map((r) => r.mailId);
    if (!ok && bad.length === ids.length) {
      // Nothing in the chunk could be read — most likely offline or signed out, not bad mail. Try again next run.
      const n = (strikes.get(mailboxId) ?? 0) + 1;
      strikes.set(mailboxId, n);
      if (n < STRIKES_BEFORE_GIVING_UP) return { stored, failed, stopped: results[0]?.error ?? "Couldn't read mail" };
    }
    strikes.delete(mailboxId);
    inboxPieDb.markBodiesFailed(mailboxId, bad);
    stored += ok; failed += bad.length;
    await deps.onChunk?.(stored);
    await sleep(REST_MS);
  }
  return { stored, failed };
}
