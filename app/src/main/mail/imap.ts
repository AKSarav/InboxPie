/**
 * IMAP — InboxPie's mail source. Everything comes from one or more configured accounts
 * (`src/main/imap/credential-store.ts`) over the network. All the IMAP-specific machinery
 * lives in `src/main/imap/*`; this file is the `MailProvider` adapter the rest of the app uses.
 */
import type {
  FetchMailOptions,
  FetchMailResult,
  FolderInfo,
  ImapSyncWatermark,
  MailAccount,
  MessageRecord,
  MoveDeleteResult,
  ScanBatchHandler,
} from "../../../shared/message-record";
import type { ImapFlow } from "imapflow";

import { inboxPieDb } from "../db/inboxpie-db";
import { beginImapScan, endImapScan } from "../imap/cancellation";
import { ImapAuthError, withAccountConnection } from "../imap/connection";
import { CredentialStore } from "../imap/credential-store";
import { dedupeByMailId, folderRank } from "../imap/dedupe";
import { decodeLocator, encodeLocator, IMAP_PROVIDER_ID } from "../imap/identity";
import { fetchBody, foldersToSync, listImapFolders, scanFolder, searchBodiesOnServer, toFolderInfo } from "../imap/fetch";
import type { MailProvider } from "./provider";

/** How long one body search may take on the server before it returns what it has. */
const BODY_SEARCH_MS = 20_000;

function toMailAccount(row: { id: string; displayName: string | null; email: string }): MailAccount {
  return { id: row.id, name: row.displayName || row.email, type: IMAP_PROVIDER_ID };
}

/** Accounts to operate on for a given (optional) accountId filter. */
function targetAccounts(accountId?: string | null) {
  const all = CredentialStore.list();
  if (!accountId) return all;
  return all.filter((a) => a.id === accountId);
}

export class ImapProvider implements MailProvider {
  readonly id = IMAP_PROVIDER_ID;
  readonly name = "IMAP";
  /** IMAP is the one provider that can move messages on the server (trash / folder). */
  readonly supportsMailActions = true;

  // ── Discovery ────────────────────────────────────────────────────────────────

  async getAccounts(): Promise<MailAccount[]> {
    return CredentialStore.list().map(toMailAccount);
  }

  async getFolders(accountId?: string | null): Promise<FolderInfo[]> {
    const accounts = targetAccounts(accountId);
    const out: FolderInfo[] = [];
    for (const account of accounts) {
      const folders = await withAccountConnection(account.id, (client) => listImapFolders(client));
      const name = account.displayName || account.email;
      out.push(...folders.map((f) => toFolderInfo(f, account.id, name)));
    }
    return out;
  }

  // ── Scan ─────────────────────────────────────────────────────────────────────

  async fetchMessages(
    options: FetchMailOptions,
    onProgress?: (count: number) => void,
    onBatch?: ScanBatchHandler,
  ): Promise<FetchMailResult> {
    const accounts = targetAccounts(options.accountId);
    const allRecords: MessageRecord[] = [];
    let fetchedSoFar = 0;
    const watermarks: ImapSyncWatermark[] = [];
    onProgress?.(0);

    // Registered for the whole multi-account scan so cancelBackgroundWork() (app quit,
    // window reload) can abort a sync that would otherwise keep running for minutes
    // against a window that no longer exists.
    const controller = beginImapScan();
    try {
      for (const account of accounts) {
        const accountName = account.displayName || account.email;

        // Folder selections are global across every account the wizard scanned, each
        // entry carrying its own accountId — so this account only honours its own.
        const wanted = options.folderSelections?.length
          ? new Set(
              options.folderSelections
                .filter((s) => s.accountId === account.id)
                .map((s) => s.path),
            )
          : null;
        // folderSelections was present but named nothing in this account — skip it,
        // rather than falling through to "scan everything" for an account the user
        // did not touch in the folder step.
        if (wanted && wanted.size === 0) continue;

        await withAccountConnection(
          account.id,
          async (client) => {
            const folders = await listImapFolders(client);
            // Best-ranked folder first (inbox before the Gmail catch-all, ties by name). When mail is stored
            // chunk by chunk the first copy of a message that sits in two folders wins (INSERT OR IGNORE),
            // so this order is what dedupeByMailId's ranking does for a scan collected in memory.
            // All of the account's mail by default (foldersToSync), plus anything picked explicitly.
            const all = foldersToSync(folders, new Set(inboxPieDb.getExcludedFolders(account.id)));
            const toScan = [...new Set([...all, ...(wanted ? folders.filter((f) => wanted.has(f.path)) : [])])]
              .sort((a, b) => folderRank(a.folderType) - folderRank(b.folderType) || a.path.localeCompare(b.path));

            for (const folder of toScan) {
              const result = await scanFolder(client, {
                accountId: account.id,
                accountName,
                folder: folder.path,
                folderType: folder.folderType,
                onProgress: (n) => onProgress?.(fetchedSoFar + n),
                onBatch: onBatch && ((records, p) => onBatch(records, { accountId: account.id, folder: folder.path, ...p })),
              });
              allRecords.push(...result.records);
              fetchedSoFar += result.fetched;
              // Reported, NOT committed: the watermark says "this mail is stored", and
              // it is not stored until the caller has written it. The caller commits
              // the watermarks after the mail is persisted — see FetchMailResult.
              watermarks.push({
                accountId: account.id,
                folder: folder.path,
                uidValidity: result.uidValidity,
                maxUid: result.maxUid,
              });
              onProgress?.(fetchedSoFar);
            }
          },
          controller.signal,
        );

        inboxPieDb.touchImapAccountSynced(account.id);
      }
    } finally {
      endImapScan(controller);
    }

    const { records } = dedupeByMailId(allRecords);
    const mailAccounts = accounts.map(toMailAccount);
    return { messages: records, total: records.length, accounts: mailAccounts, syncWatermarks: watermarks };
  }

  /**
   * Re-fetch specific named folders, optionally with bodies — the path content-mode
   * folder re-indexing uses (`folders.read_mode = 'content'`), distinct from the
   * Virtual Box's per-message `fetchMessageBody`. Folder names are matched across every
   * configured account, same as the metadata-only scan has no single-account bias.
   *
   * Fetching every body here is one network round trip per message — costly for a
   * large folder. That cost is inherent to IMAP; this path exists for parity with the
   * other two providers, and most content indexing goes through the cheaper per-message
   * Virtual Box flow instead.
   */
  async fetchMessagesForFolders(folderNames: string[], includeBody: boolean): Promise<MessageRecord[]> {
    const wanted = new Set(folderNames.map((f) => f.toLowerCase()));
    const accounts = CredentialStore.list();
    const records: MessageRecord[] = [];

    for (const account of accounts) {
      const accountName = account.displayName || account.email;
      await withAccountConnection(account.id, async (client) => {
        const folders = await listImapFolders(client);
        const matches = folders.filter(
          (f) => wanted.has(f.path.toLowerCase()) || wanted.has(f.name.toLowerCase()),
        );

        for (const folder of matches) {
          const result = await scanFolder(client, {
            accountId: account.id,
            accountName,
            folder: folder.path,
            folderType: folder.folderType,
            fullResync: true, // an ad hoc re-index pass; must not disturb the main sync watermark
          });

          if (!includeBody) {
            records.push(...result.records);
            continue;
          }

          for (const rec of result.records) {
            try {
              const body = await fetchBody(client, String(rec.identifier_id));
              records.push({
                ...rec,
                body_preview: body.slice(0, 4000),
                body_display: body.slice(0, 50_000),
              });
            } catch {
              // One unreadable message should not drop the rest of the folder's content.
              records.push(rec);
            }
          }
        }
      });
    }

    return dedupeByMailId(records).records;
  }

  // ── Content fetching ────────────────────────────────────────────────────────

  /** Body search on the account's own server (Gmail search / SEARCH BODY), within a time budget. */
  async searchBodies(accountId: string, terms: string[], opts: { yearFrom?: number; yearTo?: number; limit?: number }): Promise<string[]> {
    try {
      return await withAccountConnection(accountId, (client) => searchBodiesOnServer(
        client, accountId, inboxPieDb.getFolderNamesForMailbox(accountId), terms,
        { ...opts, limit: opts.limit ?? 2000, deadline: Date.now() + BODY_SEARCH_MS },
      ));
    } catch (e) {
      console.warn(`[imap] body search on ${accountId} failed: ${(e as Error).message}`);
      return [];
    }
  }


  async fetchMessageBody(identifier_id: string): Promise<string | null> {
    const loc = decodeLocator(identifier_id);
    if (!loc) throw new Error("Malformed IMAP message locator — this mail cannot be re-fetched.");
    return withAccountConnection(loc.accountId, (client) => fetchBody(client, identifier_id));
  }

  /**
   * Many bodies over ONE connection per account. `fetchMessageBody` opens a whole new connection (TLS, sign-in,
   * select) per call — 517 emails meant 517 logins in a row, minutes of nothing on screen, and Gmail throttles
   * exactly that. A dropped connection gets a couple of fresh ones for what is left before the rest is reported failed.
   */
  async fetchMessageBodies(
    identifiers: string[],
    onBody: (identifier: string, body: string | null, error?: string) => void,
    shouldCancel?: () => boolean,
  ): Promise<void> {
    const byAccount = new Map<string, string[]>();
    for (const id of identifiers) {
      const loc = decodeLocator(id);
      if (!loc) { onBody(id, null, "Malformed IMAP message locator — this mail cannot be re-fetched."); continue; }
      const list = byAccount.get(loc.accountId) ?? [];
      list.push(id);
      byAccount.set(loc.accountId, list);
    }

    // An error from `onBody` itself (the caller could not SAVE a body) is not a connection problem and must not be
    // retried or reported as a failed read: it stops the whole batch with the caller's own error.
    let saveError: unknown;
    const deliver = (id: string, body: string | null, error?: string) => {
      try { onBody(id, body, error); } catch (e) { saveError = e; throw e; }
    };

    const MAX_CONNECTIONS = 3;
    for (const [accountId, ids] of byAccount) {
      // Folder by folder, so fetchBody keeps the selected folder instead of reopening it per message.
      let pending = ids.sort((a, b) => (decodeLocator(a)?.folder ?? "").localeCompare(decodeLocator(b)?.folder ?? ""));
      for (let attempt = 1; pending.length && !shouldCancel?.(); attempt++) {
        let next = 0;
        try {
          await withAccountConnection(accountId, async (client) => {
            for (; next < pending.length; next++) {
              if (shouldCancel?.()) return;
              const id = pending[next]!;
              let body: string;
              try {
                body = await fetchBody(client, id);
              } catch (e) {
                if (!client.usable) throw e;           // the connection died — carry on over a fresh one
                deliver(id, null, (e as Error).message); // just this message (moved, renumbered folder, …)
                continue;
              }
              deliver(id, body);  // outside the try: an error SAVING the body is not a failed read of it
            }
          });
          pending = [];
        } catch (e) {
          if (saveError) throw saveError;
          pending = pending.slice(next);              // from the message the connection died on
          if (e instanceof ImapAuthError || attempt >= MAX_CONNECTIONS) {
            for (const id of pending) deliver(id, null, (e as Error).message);
            pending = [];
          }
        }
        if (shouldCancel?.()) break;
      }
    }
  }

  // ── Actions ──────────────────────────────────────────────────────────────────

  /**
   * Resolves the account's `\Trash` folder and moves there — never a bare `\Deleted` +
   * EXPUNGE. The confirmation dialog already shown to the user promises the message is
   * "moved to Trash — not permanently deleted"; this keeps that true for IMAP too.
   */
  async deleteMessages(messageIds: Array<string | number>): Promise<MoveDeleteResult> {
    return this.moveToSpecialUse(messageIds, "\\Trash", "Trash");
  }

  async moveMessagesToFolder(
    messageIds: Array<string | number>,
    _accountId: string,
    folderPath: string,
    onProgress?: (moved: number, total: number) => void,
  ): Promise<MoveDeleteResult> {
    return this.moveMany(messageIds, folderPath, onProgress);
  }

  // ── Move helpers ─────────────────────────────────────────────────────────────

  private async moveToSpecialUse(
    messageIds: Array<string | number>,
    specialUse: string,
    fallbackName: string,
  ): Promise<MoveDeleteResult> {
    const byAccount = this.groupLocatorsByAccount(messageIds);
    const errors: string[] = [];
    let moved = 0;
    const movedIds: Array<string | number> = [];

    for (const [accountId, entries] of byAccount) {
      try {
        await withAccountConnection(accountId, async (client) => {
          const folders = await listImapFolders(client);
          const trash = folders.find((f) => f.specialUse === specialUse) ?? folders.find(
            (f) => f.name.toLowerCase() === fallbackName.toLowerCase(),
          );
          if (!trash) throw new Error(`Could not find a ${fallbackName} folder for this account.`);
          const r = await this.moveWithinAccount(client, accountId, entries, trash.path);
          moved += r.moved;
          movedIds.push(...r.movedIds);
          this.relocateInDb(accountId, r.movedIds, trash.path, r.newLocators);
        });
      } catch (e) {
        errors.push((e as Error).message);
      }
    }

    return { success: errors.length === 0, count: moved, total: messageIds.length, movedIds, errors: errors.length ? errors : undefined };
  }

  private async moveMany(
    messageIds: Array<string | number>,
    destinationPath: string,
    onProgress?: (moved: number, total: number) => void,
  ): Promise<MoveDeleteResult> {
    const byAccount = this.groupLocatorsByAccount(messageIds);
    const errors: string[] = [];
    let moved = 0;
    const movedIds: Array<string | number> = [];

    for (const [accountId, entries] of byAccount) {
      try {
        await withAccountConnection(accountId, async (client) => {
          const folders = await listImapFolders(client);
          const dest = folders.find((f) => f.path === destinationPath);
          if (!dest) throw new Error(`"${destinationPath}" was not found on this account.`);
          const r = await this.moveWithinAccount(client, accountId, entries, dest.path);
          moved += r.moved;
          movedIds.push(...r.movedIds);
          onProgress?.(moved, messageIds.length);
          this.relocateInDb(accountId, r.movedIds, dest.path, r.newLocators);
        });
      } catch (e) {
        errors.push((e as Error).message);
      }
    }

    return { success: errors.length === 0, count: moved, total: messageIds.length, movedIds, errors: errors.length ? errors : undefined };
  }

  /** Group ids sharing a source account, each carrying its locator and parsed folder/uid. */
  private groupLocatorsByAccount(
    messageIds: Array<string | number>,
  ): Map<string, Array<{ mailId: string; folder: string; uid: number }>> {
    const infos = inboxPieDb.getMailsProviderInfo(messageIds.map(String));
    const byAccount = new Map<string, Array<{ mailId: string; folder: string; uid: number }>>();

    for (const id of messageIds) {
      const mailId = String(id);
      const info = infos[mailId];
      if (!info || info.provider !== IMAP_PROVIDER_ID) continue;
      const loc = decodeLocator(info.identifier_id);
      if (!loc) continue;
      const list = byAccount.get(loc.accountId) ?? [];
      list.push({ mailId, folder: loc.folder, uid: loc.uid });
      byAccount.set(loc.accountId, list);
    }
    return byAccount;
  }

  /** Move, grouped by source folder (a single IMAP MOVE only ever addresses one mailbox). */
  private async moveWithinAccount(
    client: ImapFlow,
    accountId: string,
    entries: Array<{ mailId: string; folder: string; uid: number }>,
    destinationPath: string,
  ): Promise<{ moved: number; movedIds: Array<string | number>; newLocators: Map<string, string> }> {
    const bySourceFolder = new Map<string, Array<{ mailId: string; uid: number }>>();
    for (const e of entries) {
      const list = bySourceFolder.get(e.folder) ?? [];
      list.push(e);
      bySourceFolder.set(e.folder, list);
    }

    let moved = 0;
    const movedIds: Array<string | number> = [];
    // A moved message gets a NEW uid (and possibly uidvalidity) in the destination. The stored locator still
    // points at the old folder/uid, so every later action or body fetch on this mail would target nothing.
    const newLocators = new Map<string, string>();
    for (const [folder, list] of bySourceFolder) {
      if (folder === destinationPath) continue; // already there
      await client.mailboxOpen(folder);
      const uids = list.map((e) => e.uid);
      const result = await client.messageMove(uids, destinationPath, { uid: true });
      if (result) {
        moved += list.length;
        movedIds.push(...list.map((e) => e.mailId));
        if (result.uidMap && result.uidValidity != null) {
          for (const e of list) {
            const newUid = result.uidMap.get(e.uid);
            if (newUid) {
              newLocators.set(e.mailId, encodeLocator({
                accountId, folder: destinationPath, uidValidity: Number(result.uidValidity), uid: newUid,
              }));
            }
          }
        }
      }
    }
    return { moved, movedIds, newLocators };
  }

  /**
   * After a confirmed server-side move, re-home the rows in SQLite and flag them for
   * re-indexing — LanceDB's `folder` column would otherwise go stale, and the existing
   * index machinery is what refreshes it, rather than a bespoke vector-mutation path.
   */
  private relocateInDb(accountId: string, movedIds: Array<string | number>, destPath: string, newLocators: Map<string, string>): void {
    const ids = movedIds.map(String);
    if (!ids.length) return;
    const folderId = inboxPieDb.upsertFolder(accountId, destPath);
    inboxPieDb.relocateMails(ids, folderId, newLocators);
  }
}

export const imapProvider = new ImapProvider();
