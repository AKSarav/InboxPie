/**
 * IMAP FETCH response → InboxPie's canonical `MessageRecord`.
 *
 * Everything downstream — SQLite, LanceDB, the graph extractor, every analytics view —
 * consumes `MessageRecord` and neither knows nor cares that IMAP exists. This file is
 * the only place that needs to.
 */
import type { FetchMessageObject, ListResponse } from "imapflow";
import type { MessageRecord } from "../../../shared/message-record";
import {
  decodeRfc2047,
  folderTypeFromName,
  parseDateString,
  parseSender,
} from "../mail/email-parser";
import { IMAP_PROVIDER_ID, encodeLocator, makeMailId, normalizeMessageId } from "./identity";
import { addressedTo } from "../analytics/dailypie";

/**
 * Map an IMAP special-use attribute to InboxPie's folder vocabulary.
 *
 * RFC 6154 special-use flags are what the server itself says a folder is for, which
 * beats guessing from the name — "[Gmail]/All Mail", "Papierkorb" and "已删除邮件" are
 * all unguessable, and all correctly flagged.
 *
 * `all` has no equivalent in `folderTypeFromName` because no local mail store has such
 * a concept; it exists so the deduper can recognise Gmail's catch-all mailbox.
 */
/** The Message-ID an email answers — its In-Reply-To header, first id, without <>. "" when it answers nothing. */
export function inReplyToOf(env: { inReplyTo?: string | null }): string {
  return normalizeMessageId(String(env.inReplyTo ?? "").trim().split(/\s+/)[0] ?? "");
}

export function specialUseToFolderType(specialUse?: string | null): string | null {
  switch ((specialUse || "").toLowerCase()) {
    case "\\inbox":   return "inbox";
    case "\\sent":    return "sent";
    case "\\drafts":  return "drafts";
    case "\\trash":   return "trash";
    case "\\junk":    return "junk";
    case "\\archive": return "archives";
    case "\\all":     return "all";
    default:          return null;
  }
}

/** Server-declared purpose when there is one, otherwise fall back to the name. */
export function folderTypeFor(folder: Pick<ListResponse, "path" | "specialUse">): string {
  return specialUseToFolderType(folder.specialUse) ?? folderTypeFromName(folder.path);
}

export interface NormalizeContext {
  accountId:   string;
  accountName: string;
  folder:      string;
  folderType:  string;
  uidValidity: number;
  /** The account's own addresses — what "Sent to: me / CC'd / other" is read against. Absent = not known. */
  myAddresses?: ReadonlySet<string>;
}

type EnvelopeAddress = { name?: string; address?: string };
/** How a message reached the user, from its envelope — or undefined when their address isn't known. */
export function addressedFromEnvelope(
  env: { from?: EnvelopeAddress[]; to?: EnvelopeAddress[]; cc?: EnvelopeAddress[] }, mine?: ReadonlySet<string>,
): MessageRecord["addressed"] {
  if (!mine?.size) return undefined;
  const a = (list?: EnvelopeAddress[]) => (list ?? []).map((x) => String(x.address ?? ""));
  return addressedTo({ from: a(env.from)[0], to: a(env.to), cc: a(env.cc) }, mine);
}

/**
 * Build one record. Returns null when the message has no usable UID, which would make
 * it impossible to fetch the body or act on it later.
 */
export function toMessageRecord(
  msg: FetchMessageObject,
  ctx: NormalizeContext,
): MessageRecord | null {
  const uid = Number(msg.uid);
  if (!Number.isFinite(uid) || uid <= 0) return null;

  const env = msg.envelope ?? ({} as NonNullable<FetchMessageObject["envelope"]>);

  // imapflow decodes envelope strings already; decodeRfc2047 is idempotent on text that
  // carries no encoded-word, so running it is a cheap guard against servers that do not.
  const subject = decodeRfc2047(String(env.subject ?? "")).trim() || "(no subject)";

  const fromAddr = env.from?.[0];
  const rawFrom = fromAddr
    ? (fromAddr.name ? `${fromAddr.name} <${fromAddr.address ?? ""}>` : String(fromAddr.address ?? ""))
    : "";
  const sender = parseSender(rawFrom);
  const domain = sender.email.includes("@")
    ? sender.email.slice(sender.email.lastIndexOf("@") + 1)
    : "";

  const dateParts = env.date
    ? parseDateString(new Date(env.date).toUTCString())
    : parseDateString("");

  // `\Seen` is the flag IMAP actually sets on a read message. `\Unseen` is a SEARCH
  // key and never appears in a FETCH response — testing for it marks everything read.
  const flags = msg.flags ?? new Set<string>();
  const read    = flags.has("\\Seen");
  const flagged = flags.has("\\Flagged");

  return {
    id: makeMailId(ctx.accountId, env.messageId, ctx.uidValidity, uid),
    subject,
    author:      sender.author,
    senderName:  sender.name,
    senderEmail: sender.email,
    domain,
    date:      dateParts.date,
    year:      dateParts.year,
    month:     dateParts.month,
    monthName: dateParts.monthName,
    read,
    flagged,
    // `headers` holds only the requested header lines, so any content means the mail came through a list.
    listMail: msg.headers ? msg.headers.toString("utf8").trim().length > 0 : undefined,
    addressed: addressedFromEnvelope(env, ctx.myAddresses),
    inReplyTo: inReplyToOf(env),
    folder:     ctx.folder,
    folderType: ctx.folderType,
    account:    ctx.accountName,
    accountId:  ctx.accountId,
    tags: [],
    size: Number(msg.size ?? 0) || 0,
    // Bodies are never read during a scan; they are fetched on demand (Browse, AgentChat).
    provider: IMAP_PROVIDER_ID,
    identifier_id: encodeLocator({
      accountId:   ctx.accountId,
      folder:      ctx.folder,
      uidValidity: ctx.uidValidity,
      uid,
    }),
  };
}
