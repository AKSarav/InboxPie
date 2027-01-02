/**
 * Content Fetcher — reads email bodies on demand and keeps them.
 *
 * A scan stores metadata only, with (provider, identifier_id) for each mail. When an AgentChat question needs the text
 * of the emails it picked, fetchContentForEmails() reads those bodies from the IMAP server (text parts only, never
 * attachments) and stores them in mails.body_text, so the next question reads them locally.
 */

import { span } from "../tracing";
import { mailProviders } from "../mail";
import { inboxPieDb } from "../db/inboxpie-db";

interface ContentFetchTask {
  mailId: string;
  provider: string;
  identifier_id: string | null;
}

interface FetchedContent {
  mailId: string;
  body_text: string | null;
  error?: string;
}

/**
 * Fetch email body content for a list of mails.
 * For each mail, uses provider-native identifier to retrieve content, then persists.
 *
 * @param mailIds List of mail IDs to fetch content for
 * @param onProgress Optional callback for progress tracking (done, total)
 * @param shouldCancel Checked between mails; the mails read so far are kept and saved
 * @returns Array of fetched content; null body indicates fetch failed
 */
/** Reads bodies from the mail source (IMAP / local files) and stores them — one span per call when tracing. */
export const fetchContentForEmails = (...a: Parameters<typeof fetchContent>) =>
  span("fetchContentForEmails", () => fetchContent(...a), { "mails": a[0].length });

async function fetchContent(
  mailIds: string[],
  onProgress?: (done: number, total: number) => void,
  shouldCancel?: () => boolean,
): Promise<FetchedContent[]> {
  if (!mailIds.length) return [];

  const results: FetchedContent[] = [];
  const providerInfo = inboxPieDb.getMailsProviderInfo(mailIds);
  const tasksByProvider = new Map<string, ContentFetchTask[]>();

  // Group tasks by provider so we fetch from the right place
  for (const mailId of mailIds) {
    const info = providerInfo[mailId];
    if (!info) {
      results.push({ mailId, body_text: null, error: "Mail not found in DB" });
      continue;
    }

    const provider = info.provider || "imap";
    if (!tasksByProvider.has(provider)) tasksByProvider.set(provider, []);
    tasksByProvider.get(provider)!.push({
      mailId,
      provider,
      identifier_id: info.identifier_id,
    });
  }

  let processed = 0;
  const total = mailIds.length;

  // Bodies are saved as they arrive (in batches), not once at the very end — an interrupted run keeps what it read.
  let unsaved: Array<{ id: string; body_text: string }> = [];
  const flush = () => {
    if (!unsaved.length) return;
    inboxPieDb.saveBodyTexts(unsaved);
    unsaved = [];
  };
  const record = (r: FetchedContent) => {
    results.push(r);
    if (r.body_text) unsaved.push({ id: r.mailId, body_text: r.body_text });
    processed++;
    onProgress?.(processed, total);
    if (unsaved.length >= 50) flush();
  };

  // For each provider, fetch content using its native API
  for (const [providerName, tasks] of tasksByProvider) {
    const mailProvider = mailProviders.get(providerName);
    if (!mailProvider) {
      // No provider implementation; mark as failed
      for (const task of tasks) {
        results.push({
          mailId: task.mailId,
          body_text: null,
          error: `Provider '${providerName}' not found`,
        });
        processed++;
        onProgress?.(processed, total);
      }
      continue;
    }

    const readable: ContentFetchTask[] = [];
    for (const task of tasks) {
      if (task.identifier_id) readable.push(task);
      else record({ mailId: task.mailId, body_text: null, error: "No server location is stored for this email — sync the account again" });
    }

    if (mailProvider.fetchMessageBodies) {
      // The provider shares one connection (or file handle) across the whole batch.
      const mailIdOf = new Map(readable.map((t) => [t.identifier_id!, t.mailId]));
      const reported = new Set<string>();
      try {
        await mailProvider.fetchMessageBodies(readable.map((t) => t.identifier_id!), (identifier, body, error) => {
          reported.add(identifier);
          record({
            mailId: mailIdOf.get(identifier)!,
            body_text: body,
            ...(body === null ? { error: `Fetch failed: ${error ?? "no body returned"}` } : {}),
          });
        }, shouldCancel);
      } catch (e) {
        // Nothing more can be read from this server right now (offline, signed out) — report the rest as not read.
        const why = `Fetch failed: ${(e as Error).message}`;
        for (const t of readable) if (!reported.has(t.identifier_id!) && !shouldCancel?.()) record({ mailId: t.mailId, body_text: null, error: why });
      }
      continue;
    }

    // Fetch from each mail's native identifier
    for (const task of readable) {
      if (shouldCancel?.()) break;
      try {
        record({ mailId: task.mailId, body_text: await mailProvider.fetchMessageBody(task.identifier_id!) });
      } catch (err) {
        record({ mailId: task.mailId, body_text: null, error: `Fetch failed: ${(err as Error).message}` });
      }
    }
  }

  flush();
  return results;
}

/**
 * Mail of one account whose body has any of `terms`, searched on the IMAP server itself — so InboxPie never has to
 * read every body to find one. Only this account's mail ids
 * come back. Never throws.
 */
export async function searchBodiesAtSource(
  mailboxId: string,
  terms: string[],
  opts: { yearFrom?: number; yearTo?: number; limit?: number } = {},
): Promise<string[]> {
  const mb = inboxPieDb.getMailboxes().find((m) => m.id === mailboxId);
  const provider = mb ? mailProviders.get(mb.mailProvider) : undefined;
  if (!provider?.searchBodies) return [];
  try {
    // received mail only, like the other searches: the user's own Sent mail is for reply status, not for answers
    return inboxPieDb.filterMailIdsToMailbox(mailboxId, await span("searchBodiesAtSource", () => provider.searchBodies!(mailboxId, terms, opts), { "provider": provider.id }), { receivedOnly: true });
  } catch (e) {
    console.warn(`[content] body search at the source failed: ${(e as Error).message}`);
    return [];
  }
}
