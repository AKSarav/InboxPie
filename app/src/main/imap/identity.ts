/**
 * Stable identifiers for IMAP mail.
 *
 * Three different ids are in play and conflating them causes real bugs, so they are
 * all minted here:
 *
 *   accountId      `im_<hash>`  — goes in `mailboxes.id`, matching the existing
 *                  `am_<uuid>` / `tb_<serverKey>` convention so providers cannot
 *                  collide in a shared database.
 *
 *   mailId         `<accountId>:<message-id>` — the SQLite primary key. Preferring the
 *                  RFC Message-ID is what makes Gmail's one-message-in-many-labels
 *                  behaviour collapse to a single row.
 *                  Scoping it by account is deliberate: a bare Message-ID would also
 *                  merge the same message received by two different connected accounts.
 *
 *   identifier_id  JSON `{accountId, folder, uidValidity, uid}` — everything needed to
 *                  go back to the server for the body later. A bare UID is not enough:
 *                  UIDs are only unique within one folder, and only meaningful within
 *                  one UIDVALIDITY generation.
 */
import { createHash } from "node:crypto";

export const IMAP_PROVIDER_ID = "imap";
export const IMAP_ACCOUNT_PREFIX = "im_";

/**
 * Derived from host + email so it stays the same across restarts and re-adds, and so
 * the same address on two different servers stays two accounts.
 */
export function makeAccountId(host: string, email: string): string {
  const seed = `${(host || "").trim().toLowerCase()}|${(email || "").trim().toLowerCase()}`;
  return IMAP_ACCOUNT_PREFIX + createHash("sha256").update(seed).digest("hex").slice(0, 12);
}

export function isImapAccountId(id: string): boolean {
  return typeof id === "string" && id.startsWith(IMAP_ACCOUNT_PREFIX);
}

/** Strip the surrounding angle brackets and whitespace from a Message-ID header. */
export function normalizeMessageId(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^<+/, "").replace(/>+$/, "").trim();
}

/**
 * The SQLite/LanceDB primary key for one message.
 * Falls back to the UID coordinate when the server gives no Message-ID — rare, but it
 * happens with drafts and with some Exchange configurations.
 */
export function makeMailId(
  accountId: string,
  messageId: string | null | undefined,
  uidValidity: number,
  uid: number,
): string {
  const mid = normalizeMessageId(messageId);
  return mid ? `${accountId}:${mid}` : `${accountId}:u${uidValidity}.${uid}`;
}

export interface ImapLocator {
  accountId:   string;
  folder:      string;
  uidValidity: number;
  uid:         number;
}

export function encodeLocator(loc: ImapLocator): string {
  return JSON.stringify(loc);
}

/** Returns null rather than throwing — callers treat a bad locator as "cannot act on this". */
export function decodeLocator(raw: string | null | undefined): ImapLocator | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object") return null;
    const { accountId, folder, uidValidity, uid } = p as Record<string, unknown>;
    if (typeof accountId !== "string" || !accountId) return null;
    if (typeof folder !== "string" || !folder) return null;
    const uv = Number(uidValidity);
    const u  = Number(uid);
    if (!Number.isFinite(uv) || !Number.isFinite(u) || u <= 0) return null;
    return { accountId, folder, uidValidity: uv, uid: u };
  } catch {
    return null;
  }
}
