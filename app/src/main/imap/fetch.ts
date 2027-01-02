/**
 * The actual IMAP operations: list folders, scan metadata, fetch one body.
 *
 * A scan is metadata-only (`ENVELOPE`, `SIZE`, `FLAGS`). A body is read on demand, once, by
 * `fetchBody` — its text parts only, never an attachment (see `src/main/agent/content-fetcher.ts`).
 * `searchBodiesOnServer` finds mail by body text with the server's own search.
 */
import type { FetchMessageObject, ImapFlow, ListResponse, MessageStructureObject } from "imapflow";

import type { FolderInfo, MessageRecord } from "../../../shared/message-record";
import { inboxPieDb } from "../db/inboxpie-db";
import { decodeBodyPart, htmlToText, tidyBodyText } from "../mail/email-parser";
import { decodeLocator, encodeLocator, makeMailId } from "./identity";
import { reconcileAfterOpen } from "./sync";
import { addressedFromEnvelope, folderTypeFor, inReplyToOf, toMessageRecord } from "./normalize";

/** How many UIDs to request per FETCH. Keeps one ENVELOPE batch's memory bounded on a huge mailbox. */
const FETCH_CHUNK_SIZE = 2000;
/** Smaller batches for the header catch-up: it runs inside a normal sync and should report progress often. */
const BACKFILL_CHUNK_SIZE = 500;

export interface ImapFolder {
  path:        string;
  name:        string;
  depth:       number;
  folderType:  string;
  specialUse:  string | null;
  /** Gmail's "[Gmail]/All Mail" and similar — unticked by default in the folder picker. */
  isAllMail:   boolean;
}

function depthOf(folder: Pick<ListResponse, "path" | "delimiter">): number {
  if (!folder.delimiter) return 0;
  return folder.path.split(folder.delimiter).length - 1;
}

/**
 * The folders a sync reads by default — all of a person's mail, the way Gmail has no folder picker: everything except
 * Trash, Spam and Drafts, Gmail's Starred / Important views (copies of mail kept elsewhere), and folders the user removed
 * from InboxPie. Sent is included: it is how the app knows what was replied to. Duplicates across folders (Gmail's
 * All Mail) are stored once — the best-ranked copy wins (dedupe.ts).
 */
export function foldersToSync<F extends Pick<ImapFolder, "path" | "folderType" | "specialUse">>(folders: F[], excluded: ReadonlySet<string>): F[] {
  return folders.filter((f) => !["trash", "junk", "drafts"].includes(f.folderType)
    && !["\\flagged", "\\important"].includes((f.specialUse ?? "").toLowerCase())
    && !excluded.has(f.path));
}

export async function listImapFolders(client: ImapFlow): Promise<ImapFolder[]> {
  const raw = await client.list();
  return raw
    .filter((f) => !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent"))
    .map((f) => {
      const folderType = folderTypeFor(f);
      return {
        path: f.path,
        name: f.name,
        depth: depthOf(f),
        folderType,
        specialUse: f.specialUse ?? null,
        isAllMail: folderType === "all",
      };
    });
}

/** `FolderInfo` shape for the existing account/folder picker UI. */
export function toFolderInfo(f: ImapFolder, accountId: string, accountName: string): FolderInfo {
  return {
    path: f.path,
    name: f.name,
    type: f.folderType,
    accountId,
    accountName,
    depth: f.depth,
  };
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export interface ScanFolderOptions {
  accountId:   string;
  accountName: string;
  folder:      string;
  folderType:  string;
  /** Ignore any stored watermark and fetch the whole folder from UID 1. */
  fullResync?: boolean;
  onProgress?: (fetched: number) => void;
  /**
   * Called after every chunk with that chunk's records and the folder's position so far. When given,
   * the records are handed over here instead of being collected in the result — the caller stores them
   * and moves the watermark, so a dropped connection loses one chunk, not the whole scan. If it throws,
   * the scan stops and the position stays where it was.
   */
  onBatch?: (records: MessageRecord[], progress: { uidValidity: number; maxUid: number }) => void;
}

export interface ScanFolderResult {
  /** Empty when `onBatch` took them. */
  records:     MessageRecord[];
  /** How many messages came back from the server. */
  fetched:     number;
  uidValidity: number;
  /** Highest UID actually seen — the next watermark. Caller persists this. */
  maxUid:      number;
}

/**
 * Metadata-only scan of one open folder. Opens the mailbox read-only (a scan must
 * never mark mail as read), fetches ENVELOPE/SIZE/FLAGS in UID chunks, and returns
 * everything needed to persist both the records and the next sync watermark.
 */
export async function scanFolder(
  client: ImapFlow,
  opts: ScanFolderOptions,
): Promise<ScanFolderResult> {
  const mailbox = await client.mailboxOpen(opts.folder, { readOnly: true });
  const uidValidity = Number(mailbox.uidValidity);

  // Resolved here, not by the caller: UIDVALIDITY is only known once the mailbox is
  // actually open, and that is also exactly when a changed value must force a full
  // re-scan rather than resuming from a watermark that no longer means anything.
  let sinceUid = opts.fullResync ? 0 : reconcileAfterOpen(opts.accountId, opts.folder, uidValidity);

  const records: MessageRecord[] = [];
  const myAddresses = accountAddresses(opts.accountId);
  let maxUid = 0;
  let fetched = 0;

  if (mailbox.exists === 0) {
    return { records, fetched, uidValidity, maxUid: sinceUid };
  }

  // search() rather than guessing the top of the range — the exists count and the
  // highest UID are not the same number once anything has ever been deleted.
  const lowWater = sinceUid + 1;
  // "N:*" always includes the highest message, even when its UID is below N (RFC 3501) — so an
  // up-to-date folder would re-fetch its newest mail on every sync and report it as new.
  let uids = ((await client.search({ uid: `${lowWater}:*` }, { uid: true })) || []).filter((u) => u >= lowWater);

  // Is the watermark still backed by our own data?
  //
  // The server knows exactly how many messages the folder holds; `uids` is how many of
  // them are newer than the watermark. The difference is how many messages the server
  // has at or below the watermark — and we are claiming to have all of them. If the
  // whole ACCOUNT holds fewer messages than that, we cannot possibly have them:
  // something deleted the mail behind our back (an account reset that forgot the
  // watermark, a scan interrupted after the watermark was written but before the mail
  // was stored, a database restored from an older copy). Resuming from the watermark
  // would skip the folder, and the account would show one or two mails forever.
  //
  // The comparison is against the ACCOUNT's mail count, not the folder's: a message
  // can live in several folders at once (Gmail labels every copy), and the local rows
  // are deduplicated by message id — so a folder's own row count undercounts, while
  // the account's total can never be smaller than the number of distinct messages the
  // folder holds. Mail deleted on the server lowers the server's count, so it can never
  // trigger this.
  //
  // It still must not be exact: the local rows are keyed on the Message-ID, so copies of
  // one message inside the SAME folder (Outlook keeps duplicates) collapse into one row —
  // the local count is legitimately a little below the server's, and an exact comparison
  // threw the watermark away on every sync and re-downloaded the whole mailbox. The case
  // this exists for is mail that is GONE (a wiped database leaves ~nothing), so it only
  // fires when we hold less than half of what the server says is below the watermark.
  if (sinceUid > 0) {
    const serverBelowWatermark = Math.max(0, mailbox.exists - uids.length);
    const localAccount = inboxPieDb.getMailCount(opts.accountId);
    if (serverBelowWatermark > localAccount * 2) {
      console.warn(
        `[imap] ${opts.accountId}/${opts.folder}: watermark UID ${sinceUid} claims ${serverBelowWatermark} stored message(s) ` +
        `but the account only holds ${localAccount} — dropping the watermark and refetching the folder`,
      );
      inboxPieDb.clearImapSyncState(opts.accountId, opts.folder);
      sinceUid = 0;
      uids = (await client.search({ uid: "1:*" }, { uid: true })) || [];
    }
  }

  console.log(
    `[imap] ${opts.accountId}/${opts.folder}: ` +
    (sinceUid > 0 ? `resuming after UID ${sinceUid}` : "fetching the whole folder") +
    ` — server holds ${mailbox.exists}, ${uids.length} to fetch`,
  );

  if (uids.length === 0) {
    return { records, fetched, uidValidity, maxUid: sinceUid };
  }

  // Ascending, so the position reached after each chunk is a true watermark ("everything up to here is stored").
  uids.sort((a, b) => a - b);
  for (const batch of chunk(uids, FETCH_CHUNK_SIZE)) {
    const range = batch.join(",");
    const got: MessageRecord[] = [];
    for await (const msg of client.fetch(
      range,
      { uid: true, envelope: true, size: true, flags: true, headers: ["list-unsubscribe", "list-id"] },
      { uid: true },
    )) {
      if (Number(msg.uid) > maxUid) maxUid = Number(msg.uid);
      const rec = toMessageRecord(msg as FetchMessageObject, {
        accountId:   opts.accountId,
        accountName: opts.accountName,
        folder:      opts.folder,
        folderType:  opts.folderType,
        uidValidity,
        myAddresses,
      });
      if (rec) got.push(rec);
      fetched++;
    }
    if (opts.onBatch) opts.onBatch(got, { uidValidity, maxUid: Math.max(maxUid, sinceUid) });
    else records.push(...got);
    opts.onProgress?.(fetched);
  }

  // After the new mail is stored, never before it: a slow or failing catch-up must not hold up the sync.
  if (sinceUid > 0) {
    try { await backfillListHeaders(client, opts.accountId, opts.folder, uidValidity); }
    catch (e) { console.warn(`[imap] ${opts.accountId}/${opts.folder}: mailing-list header catch-up skipped —`, (e as Error).message); }
    try { await backfillEnvelopeFacts(client, opts.accountId, opts.folder, uidValidity, myAddresses); }
    catch (e) { console.warn(`[imap] ${opts.accountId}/${opts.folder}: "Sent to" catch-up skipped —`, (e as Error).message); }
  }

  return { records, fetched, uidValidity, maxUid: Math.max(maxUid, sinceUid) };
}

/**
 * Mail stored before the scan read the mailing-list headers has `list_mail` unknown. An incremental sync never
 * re-reads it, so fetch just those two headers for it (a few bytes per message) and record the flag. Runs once per
 * folder in practice: afterwards nothing in the folder is unknown.
 */
export async function backfillListHeaders(client: ImapFlow, accountId: string, folder: string, uidValidity: number): Promise<number> {
  const wanted = new Set<number>();
  for (const raw of inboxPieDb.getUnknownListMailLocators(accountId)) {
    const loc = decodeLocator(raw);
    if (loc && loc.folder === folder && loc.uidValidity === uidValidity) wanted.add(loc.uid);
  }
  if (!wanted.size) return 0;
  // Only ask for messages the server still has. Mail deleted or moved elsewhere keeps its stale local row; asking
  // the server for thousands of UIDs it no longer holds, on every sync, is what stalled syncs here.
  const onServer = ((await client.search({ uid: "1:*" }, { uid: true })) || []) as number[];
  const uids = onServer.filter((u) => wanted.has(u)).sort((a, b) => a - b);
  if (!uids.length) return 0;
  console.log(`[imap] ${accountId}/${folder}: reading the mailing-list headers of ${uids.length} stored message(s)…`);
  let done = 0;
  for (const batch of chunk(uids, BACKFILL_CHUNK_SIZE)) {
    const rows: Array<{ locator: string; listMail: boolean }> = [];
    for await (const msg of client.fetch(batch.join(","), { uid: true, headers: ["list-unsubscribe", "list-id"] }, { uid: true })) {
      rows.push({
        locator: encodeLocator({ accountId, folder, uidValidity, uid: Number(msg.uid) }),
        listMail: !!msg.headers && msg.headers.toString("utf8").trim().length > 0,
      });
    }
    inboxPieDb.setListMailByLocator(rows);
    done += rows.length;
  }
  console.log(`[imap] ${accountId}/${folder}: read the mailing-list headers of ${done} stored message(s)`);
  return done;
}

/** The account's own address, for "Sent to: me / CC'd / other". Empty when the account isn't known. */
export function accountAddresses(accountId: string): ReadonlySet<string> {
  const email = inboxPieDb.getImapAccount(accountId)?.email?.trim().toLowerCase();
  return new Set(email ? [email] : []);
}

/**
 * Envelope facts for mail stored before they were recorded — "Sent to" and the In-Reply-To header (reply status): one
 * ENVELOPE fetch per stored message the server still has, folder by folder during the normal sync — the same catch-up
 * as backfillListHeaders.
 */
export async function backfillEnvelopeFacts(
  client: ImapFlow, accountId: string, folder: string, uidValidity: number, mine: ReadonlySet<string>,
): Promise<number> {
  const wanted = new Set<number>();
  for (const raw of inboxPieDb.getUnknownEnvelopeLocators(accountId)) {
    const loc = decodeLocator(raw);
    if (loc && loc.folder === folder && loc.uidValidity === uidValidity) wanted.add(loc.uid);
  }
  if (!wanted.size) return 0;
  const onServer = ((await client.search({ uid: "1:*" }, { uid: true })) || []) as number[];
  const uids = onServer.filter((u) => wanted.has(u)).sort((a, b) => a - b);
  if (!uids.length) return 0;
  let done = 0;
  for (const batch of chunk(uids, BACKFILL_CHUNK_SIZE)) {
    const rows: Array<{ locator: string; addressed: string | null; inReplyTo: string }> = [];
    for await (const msg of client.fetch(batch.join(","), { uid: true, envelope: true }, { uid: true })) {
      const env = msg.envelope ?? {};
      rows.push({ locator: encodeLocator({ accountId, folder, uidValidity, uid: Number(msg.uid) }),
        addressed: (mine.size ? addressedFromEnvelope(env, mine) : undefined) ?? null, inReplyTo: inReplyToOf(env) });
    }
    inboxPieDb.setEnvelopeFactsByLocator(rows);
    done += rows.length;
  }
  console.log(`[imap] ${accountId}/${folder}: recorded envelope facts for ${done} stored message(s)`);
  return done;
}

/**
 * Fetch one message's body on demand. `identifier_id` is the JSON locator written at
 * scan time; a locator that fails to parse is a caller bug, not a transient fetch
 * failure, so it throws rather than returning null — the Virtual Box indexer surfaces
 * the thrown reason to the user (see `src/main/agent/index-run.ts`).
 */
export async function fetchBody(client: ImapFlow, identifierId: string): Promise<string> {
  const loc = decodeLocator(identifierId);
  if (!loc) throw new Error("Malformed IMAP message locator — this mail cannot be re-fetched.");

  // Bulk reads come folder by folder: reuse the folder already selected instead of a round trip per message.
  const open = client.mailbox;
  const mailbox = open && open.path === loc.folder && open.readOnly ? open : await client.mailboxOpen(loc.folder, { readOnly: true });
  if (Number(mailbox.uidValidity) !== loc.uidValidity) {
    throw new Error(
      `"${loc.folder}" was reorganised on the server since this mail was scanned — rescan to refresh it.`,
    );
  }

  // Two small requests instead of the whole message: the message's STRUCTURE (a few hundred bytes — it
  // says which part is text and which is a 20 MB PDF), then only the text parts. Attachments are never
  // downloaded. imapflow always uses BODY.PEEK, so none of this marks the message as read on the server.
  // (Not `bodyParts: [""]` for the whole message: imapflow drops an empty part name and sends nothing.)
  const outline = await client.fetchOne(String(loc.uid), { bodyStructure: true }, { uid: true });
  if (!outline) throw new Error("Message not found — it may have been moved or deleted on the server.");

  const { plain, html } = pickTextParts((outline as FetchMessageObject).bodyStructure);
  const wanted = [plain, html].filter((p): p is TextPart => !!p);
  if (!wanted.length) return "";   // no text part at all (an image-only mail) — nothing to read

  const msg = await client.fetchOne(
    String(loc.uid),
    { bodyParts: wanted.map((p) => ({ key: p.part, maxLength: MAX_TEXT_PART_BYTES })) },
    { uid: true },
  ) as FetchMessageObject | false;
  if (!msg) throw new Error("Message not found — it may have been moved or deleted on the server.");

  const textOf = (p?: TextPart): string => {
    const bytes = p && msg.bodyParts?.get(p.part);
    // A part the server sent through FETCH BINARY has had its transfer encoding removed already.
    return p && bytes ? decodeBodyPart(bytes, msg.binaryParts?.has(p.part) ? "" : p.encoding, p.charset) : "";
  };
  const text = textOf(plain).trim() || htmlToText(textOf(html));
  if (!text && !msg.bodyParts?.size) throw new Error("Message body could not be read.");
  return tidyBodyText(text);
}

/** A text part of a message: where it is, and how to turn its bytes into text. */
interface TextPart { part: string; encoding: string; charset: string }

/** The most one text part is allowed to cost. Real mail text is a few KB; this only stops a freak message. */
const MAX_TEXT_PART_BYTES = 500_000;

/**
 * The readable parts of a message — the first text/plain and the first text/html that are not
 * attachments. This is how a body is read without touching anything else in the message.
 */
export function pickTextParts(root: MessageStructureObject | undefined): { plain?: TextPart; html?: TextPart } {
  const found: { plain?: TextPart; html?: TextPart } = {};
  const walk = (node: MessageStructureObject): void => {
    if (node.disposition?.toLowerCase() === "attachment") return;   // a .txt attachment is still an attachment
    if (node.childNodes?.length) { node.childNodes.forEach(walk); return; }
    const type = node.type.toLowerCase();
    // A message with no multipart wrapper has no part number — its one body is part "1".
    const part: TextPart = { part: node.part ?? "1", encoding: node.encoding ?? "", charset: node.parameters?.charset ?? "" };
    if (type === "text/plain" && !found.plain) found.plain = part;
    else if (type === "text/html" && !found.html) found.html = part;
  };
  if (root) walk(root);
  return found;
}

/**
 * Body search on the server, so mail is found by text only its body has. Gmail runs its own search (X-GM-RAW — the
 * same as the Gmail search box) once over All Mail; any other server gets SEARCH BODY in each folder the account syncs.
 * Matches come back as app mail ids through each message's Message-ID (UIDs differ between folders, ids don't).
 * Stops at `deadline` (ms timestamp) or `limit` ids, keeping the newest matches.
 */
export async function searchBodiesOnServer(
  client: ImapFlow,
  accountId: string,
  syncedFolders: string[],
  terms: string[],
  opts: { yearFrom?: number; yearTo?: number; limit: number; deadline: number },
): Promise<string[]> {
  const clean = [...new Set(terms.map((t) => t.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim()).filter((t) => t.length >= 2))].slice(0, 10);
  if (!clean.length) return [];
  const folders = await listImapFolders(client);
  const gmail = !!client.capabilities?.has?.("X-GM-EXT-1");
  const allMail = gmail ? folders.find((f) => f.isAllMail) : undefined;
  const targets = allMail ? [allMail.path] : syncedFolders.filter((p) => folders.some((f) => f.path === p));

  const since = opts.yearFrom ? new Date(Date.UTC(opts.yearFrom, 0, 1)) : undefined;
  const before = opts.yearTo ? new Date(Date.UTC(opts.yearTo + 1, 0, 1)) : undefined;
  const day = (d: Date) => `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  const query: Record<string, unknown> = allMail
    ? { gmraw: [`(${clean.map((t) => `"${t}"`).join(" OR ")})`, since && `after:${day(since)}`, before && `before:${day(before)}`].filter(Boolean).join(" ") }
    : { ...(clean.length === 1 ? { body: clean[0] } : { or: clean.map((t) => ({ body: t })) }), ...(since ? { since } : {}), ...(before ? { before } : {}) };

  const ids = new Set<string>();
  for (const path of targets) {
    if (Date.now() > opts.deadline || ids.size >= opts.limit) break;
    const box = await client.mailboxOpen(path, { readOnly: true });
    const uids = ((await client.search(query as never, { uid: true })) || []) as number[];
    // UIDs grow with arrival: the last ones are the newest.
    const wanted = uids.slice(-(opts.limit - ids.size));
    for (const part of chunk(wanted, 500)) {
      if (Date.now() > opts.deadline) break;
      for await (const msg of client.fetch(part.join(","), { envelope: true }, { uid: true })) {
        ids.add(makeMailId(accountId, msg.envelope?.messageId, Number(box.uidValidity), msg.uid));
      }
    }
  }
  return [...ids];
}
