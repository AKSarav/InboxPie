/**
 * InboxPieDB — unified persistent store for InboxPie Desktop.
 *
 * Single SQLite file at ~/.inboxpie/inboxpie.db that tracks every mail
 * account, folder, and message scanned on this device. Entity extraction
 * (LLM NER) results are written back into this same DB so the graph layer
 * (FalkorDB Lite) can be rebuilt from it at any time.
 *
 * Tables:
 *   mailboxes   — connected accounts (IMAP: im_<hash>)
 *   folders     — Folders per account, with indexing status
 *   mails       — One row per message; NER entities written by indexer (body never stored)
 *   preferences — User settings (read_content, read_subject)
 *   scan_audit  — History of scan operations
 *   index_audit — History of entity-extraction (indexing) operations
 */

import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import type { ImapSyncStatus, MessageRecord } from "../../../shared/message-record";

// ── Paths ──────────────────────────────────────────────────────────────────────

const DB_DIR  = path.join(os.homedir(), ".inboxpie");
const DB_PATH = path.join(DB_DIR, "inboxpie.db");

// ── Types ──────────────────────────────────────────────────────────────────────

/** One received mail as the analytics see it (getMailFacts). `time` is ms since the epoch. */
export interface MailFact {
  id: string; senderEmail: string; senderName: string; domain: string; subject: string;
  time: number; read: boolean; size: number; listMail: boolean | null;
  addressed: "self" | "to" | "cc" | "other" | null;
}

export type FolderIndexStatus = "todo" | "inprogress" | "complete" | "failed";
export type MailIndexStatus   = "todo" | "inprogress" | "complete";
export type AuditStatus       = "inprogress" | "success" | "failed";

/**
 * Mail that came IN, and is still around: not Trash, Junk, Sent or Drafts. The analytics, the agent's searches and the
 * counting all read only this — Sent mail is synced too, but only reply status looks at it.
 */
/** Mailing-list senders that flood an account (automated notifications): more than this many list emails in 30 days. */
export const NOISY_LIST_SENDER_PER_30D = 100;
/** The noisy list senders of one account — binds its mailbox id. Used as a CTE named `noisy`. */
const NOISY_LIST_SENDERS_SQL = `SELECT sender FROM mails WHERE mailbox_id = ? AND list_mail = 1
  AND created_at >= strftime('%Y-%m-%dT%H:%M:%S', 'now', '-30 days') GROUP BY sender HAVING COUNT(*) > ${NOISY_LIST_SENDER_PER_30D}`;
/** A mail from one of them, unless the user added it to Deep search. */
const NOISY_MAIL_SQL = `list_mail = 1 AND include_for_index IS NOT 'yes' AND sender IN (SELECT sender FROM noisy)`;

const RECEIVED_SQL = "COALESCE(m.folder_type, '') NOT IN ('trash', 'junk', 'sent', 'drafts')";

/** One mail as reply status sees it: who, what, when, what it answers, and whether the user sent it. */
export interface ReplyLinkRow { id: string; sender: string; senderName: string; subject: string; time: number; inReplyTo: string; sent: boolean }

export interface MailInsert {
  id:            string;
  mailboxId:     string;
  folderId:      number;
  sender:        string;
  domain:        string;
  size:          number;
  subject:       string;
  date:          string;
  provider?:     string;        // mail provider ('imap')
  identifier_id?: string | null; // NEW: provider-native ID (ROWID for Apple, message key for TB)
  // Display fields a scan used to throw away — stored so a mail list can be rebuilt from the DB alone.
  senderName?:   string;
  author?:       string;
  read?:         boolean;
  flagged?:      boolean;
  listMail?:     boolean;
  addressed?:    string;
  inReplyTo?:    string;
  folderType?:   string;
}

/** An IMAP account as the renderer may see it — credentials deliberately absent. */
export interface ImapAccountRow {
  id:              string;
  email:           string;
  host:            string;
  port:            number;
  secure:          boolean;
  providerId:      string | null;
  displayName:     string | null;
  /** 'password' (safeStorage-encrypted password/app password) or 'oauth_microsoft' (MSAL). */
  authType:        "password" | "oauth_microsoft";
  /** MSAL AccountInfo.homeAccountId — set only when authType is 'oauth_microsoft'. */
  oauthAccountId:  string | null;
  createdAt?:      string | null;
  lastSyncedAt?:   string | null;
  /** How the last contact with this account's server went — see ImapSyncStatus. */
  syncStatus?:     ImapSyncStatus;
  /** The last failure's message (never a credential) — set only while the status is not 'ok'. */
  lastError?:      string | null;
  /** When syncStatus was last written. */
  statusCheckedAt?: string | null;
}

export interface PendingMail {
  id:        string;
  subject:   string;
  mailboxId: string;
  folderId:  number;
  sender:    string;
  bodyText:  string | null;
}

/**
 * Extra rule columns kept on `categories` from an earlier design. Nothing reads them now — a category is
 * a keyword bucket for the By Category chart, and categorising uses its own fixed list instead. The
 * columns stay because SQLite migrations here are one-way; the type is narrowed to what is actually used.
 */
export interface GroupRuleLists {
  phrases: string[];
  senders: string[];
  domains: string[];
}

export interface CategoryRow extends GroupRuleLists {
  name: string;
  keywords: string[];
  icon: string;
  builtin: boolean;
}

export interface NamedEntity {
  text:  string;
  label: string; // PER | ORG | LOC | MISC
}

export interface IndexStats {
  total:    number;
  todo:     number;
  inprogress: number;
  complete: number;
}

export interface SenderRow {
  sender: string;
  domain: string;
  count:  number;
  size:   number;
}

export interface DomainRow {
  domain: string;
  senders: number;
  count:   number;
  size:    number;
}

/**
 * The setup an account owns: its Groups (keyword categories) and its Agent Hub
 * personas. One set PER ACCOUNT (`mailbox_id`) — a Group or persona made in one account is not in another.
 * No foreign key to `mailboxes` on purpose: "reset account" deletes the mailbox row and re-creates it on the next
 * scan, and the account's setup must survive that. Removing the account itself deletes these rows (deleteImapAccount).
 */
const SETUP_TABLES_SQL = `
-- Groups: name → keywords/phrases/senders/domains used for By Category and tagging.
-- Built-in defaults are seeded with builtin=1 (editable); user categories are builtin=0.
CREATE TABLE IF NOT EXISTS categories (
  mailbox_id TEXT NOT NULL,
  name       TEXT NOT NULL,
  keywords   TEXT NOT NULL DEFAULT '[]',
  phrases    TEXT NOT NULL DEFAULT '[]',
  senders    TEXT NOT NULL DEFAULT '[]',
  domains    TEXT NOT NULL DEFAULT '[]',
  icon       TEXT NOT NULL DEFAULT '🏷️',
  builtin    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (mailbox_id, name)
);

-- User-authored AgentChat personas (Agent Hub). Built-in agents live in code (agent/agent-store.ts).
CREATE TABLE IF NOT EXISTS agents (
  mailbox_id   TEXT NOT NULL,
  id           TEXT NOT NULL,
  slug         TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  icon         TEXT NOT NULL DEFAULT '🤖',
  instructions TEXT NOT NULL DEFAULT '',
  pipeline     TEXT NOT NULL DEFAULT 'auto',
  prompt       TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (mailbox_id, id),
  UNIQUE (mailbox_id, slug)
);
`;

function safeJsonArray(v: unknown): string[] {
  try { const p = JSON.parse(String(v ?? "[]")); return Array.isArray(p) ? p.map(String) : []; } catch { return []; }
}
function safeJsonObject(v: unknown): Record<string, unknown> {
  try { const p = JSON.parse(String(v ?? "{}")); return p && typeof p === "object" && !Array.isArray(p) ? p : {}; } catch { return {}; }
}

// ── Schema ─────────────────────────────────────────────────────────────────────

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS mailboxes (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  source_db_path TEXT,
  apple_id       TEXT UNIQUE,
  mail_provider  TEXT NOT NULL DEFAULT 'imap',
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS folders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  indexed    TEXT NOT NULL DEFAULT 'todo'
             CHECK (indexed IN ('todo','inprogress','complete','failed')),
  read_mode  TEXT NOT NULL DEFAULT 'metadata'
             CHECK (read_mode IN ('metadata','content')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (mailbox_id, name)
);

CREATE TABLE IF NOT EXISTS mails (
  id               TEXT PRIMARY KEY,
  mailbox_id       TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  folder_id        INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  sender           TEXT,
  domain           TEXT,
  size             INTEGER DEFAULT 0,
  subject          TEXT,
  indexed          TEXT NOT NULL DEFAULT 'todo'
                   CHECK (indexed IN ('todo','inprogress','complete')),
  indexed_meta     TEXT NOT NULL DEFAULT 'no',  -- 'yes' once subject/sender/domain embedded
  indexed_body     TEXT NOT NULL DEFAULT 'no',  -- 'yes' once email body text embedded
  graph_indexed    TEXT NOT NULL DEFAULT 'todo'
                   CHECK (graph_indexed IN ('todo','inprogress','complete')),
  category         TEXT,
  created_at       TEXT,
  sender_name      TEXT,
  author           TEXT,
  is_read          INTEGER NOT NULL DEFAULT 0,
  flagged          INTEGER NOT NULL DEFAULT 0,
  list_mail        INTEGER,
  addressed        TEXT,
  folder_type      TEXT,
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS preferences (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);


${SETUP_TABLES_SQL}

-- AgentChat sessions, one list per account. A session is one conversation (one LangGraph thread, thread_id = id);
-- its messages keep what is needed to re-draw the bubbles (meta: thinking, steps, widget HTML). No foreign key to
-- mailboxes — "reset account" deletes and re-creates that row; chats are removed explicitly with the account's data.
CREATE TABLE IF NOT EXISTS chat_sessions (
  id         TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  agent_id   TEXT,
  model_chip TEXT,
  tags       TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_mailbox ON chat_sessions(mailbox_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content    TEXT NOT NULL,
  meta       TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, id);

-- Values pulled out of a mail's own text for a question's grouping field ("country", "payment amount").
-- value '' = looked and the mail has none (so it is not asked about again). source: 'rule' (a stored
-- pattern run locally) or 'llm' (read from a short snippet). No FK: a mail that is deleted leaves a row
-- that nothing reads, because every read starts from a list of the account's mail ids.
CREATE TABLE IF NOT EXISTS mail_fields (
  mailbox_id TEXT NOT NULL,
  mail_id    TEXT NOT NULL,
  field      TEXT NOT NULL,
  value      TEXT NOT NULL,
  source     TEXT NOT NULL,
  PRIMARY KEY (mailbox_id, mail_id, field)
);

-- The cloud models the user added: each its own provider, model name, optional base URL (OpenAI-compatible
-- endpoints) and its own key, encrypted (security/secret-box). Global, not per account. The active model is the
-- ai_active_model preference: 'ollama' or one of these ids.
CREATE TABLE IF NOT EXISTS ai_models (
  id         TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,
  model      TEXT NOT NULL,
  base_url   TEXT,
  api_key    TEXT NOT NULL,
  options    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What the user did to an account that the scan audits don't record: trash, move, reset. Shown in Activity alongside scan_audit and index_audit. status: 'success' | 'partial' | 'failed'.
CREATE TABLE IF NOT EXISTS action_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox_id TEXT NOT NULL,
  action     TEXT NOT NULL,
  summary    TEXT NOT NULL,
  count      INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'success',
  error      TEXT,
  mail_ids   TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_action_log_mailbox ON action_log(mailbox_id, id);

CREATE TABLE IF NOT EXISTS scan_audit (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox_id   TEXT    REFERENCES mailboxes(id) ON DELETE SET NULL,
  folder_id    INTEGER REFERENCES folders(id)   ON DELETE SET NULL,
  status       TEXT NOT NULL CHECK (status IN ('inprogress','success','failed')),
  mail_count   INTEGER DEFAULT 0,
  error        TEXT,
  started_at   TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_scan_audit_folder ON scan_audit(folder_id);

CREATE TABLE IF NOT EXISTS index_audit (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  mailbox_id    TEXT REFERENCES mailboxes(id),
  folders       TEXT,
  status        TEXT NOT NULL CHECK (status IN ('inprogress','success','failed')),
  indexed_count INTEGER DEFAULT 0,
  failed_count  INTEGER DEFAULT 0,
  error         TEXT,
  started_at    TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at  TEXT
);

CREATE TABLE IF NOT EXISTS imap_accounts (
  id               TEXT PRIMARY KEY,        -- im_<sha256(host|email)[0:12]>, same value as mailboxes.id
  email            TEXT NOT NULL,
  host             TEXT NOT NULL,
  port             INTEGER NOT NULL,
  secure           INTEGER NOT NULL DEFAULT 1,
  provider_id      TEXT,                    -- preset key: 'gmail' | 'outlook' | 'custom' | ...
  display_name     TEXT,
  password_enc     TEXT,                    -- safeStorage ciphertext (base64), password auth only. NEVER plaintext, never leaves main.
  auth_type        TEXT NOT NULL DEFAULT 'password' CHECK (auth_type IN ('password','oauth_microsoft')),
  oauth_account_id TEXT,                    -- MSAL AccountInfo.homeAccountId, oauth_microsoft only — looks the account up in the shared token cache
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  last_synced_at   TEXT,
  sync_status      TEXT NOT NULL DEFAULT 'unknown' CHECK (sync_status IN ('unknown','ok','auth_required','error')),
  last_error       TEXT,                    -- short message from the last failed contact (never a credential)
  status_checked_at TEXT                    -- when this status was established
);

-- Per-folder incremental sync watermark. UIDs are only meaningful within one
-- UIDVALIDITY generation: when the server changes it, every stored UID is void and
-- that folder must be resynced from scratch.
CREATE TABLE IF NOT EXISTS imap_sync_state (
  account_id     TEXT NOT NULL,
  folder         TEXT NOT NULL,
  uid_validity   INTEGER,
  last_uid       INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  PRIMARY KEY (account_id, folder)
);

CREATE INDEX IF NOT EXISTS idx_mails_mailbox ON mails(mailbox_id);
CREATE INDEX IF NOT EXISTS idx_mails_folder  ON mails(folder_id);
CREATE INDEX IF NOT EXISTS idx_mails_indexed ON mails(indexed);
CREATE INDEX IF NOT EXISTS idx_mails_sender  ON mails(sender);
CREATE INDEX IF NOT EXISTS idx_mails_domain  ON mails(domain);
CREATE INDEX IF NOT EXISTS idx_folders_mb    ON folders(mailbox_id);
`;

// ── DB class ───────────────────────────────────────────────────────────────────

export class InboxPieDB {
  private db: Database | null = null;
  private hasFts = false;
  private hasBodyFts = false;

  open(): void {
    if (this.db) return;
    fs.mkdirSync(DB_DIR, { recursive: true });
    this.db = new Database(DB_PATH) as Database;
    // Migrate: drop old scan_audit that used a JSON `folders` TEXT column
    // (it was never populated so there is no history to preserve)
    try {
      const cols = this.db.prepare("PRAGMA table_info(scan_audit)").all() as Array<{ name: string }>;
      if (cols.some((c) => c.name === "folders") && !cols.some((c) => c.name === "folder_id")) {
        this.db.exec("DROP TABLE IF EXISTS scan_audit");
      }
    } catch { /* table may not exist yet — SCHEMA will create it */ }
    this.db.exec(SCHEMA);
    // Add indexed_meta / indexed_body tracking columns to existing mails tables
    try {
      const mailCols = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailCols.some((c) => c.name === "indexed_meta")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN indexed_meta TEXT NOT NULL DEFAULT 'no'");
      }
      if (!mailCols.some((c) => c.name === "indexed_body")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN indexed_body TEXT NOT NULL DEFAULT 'no'");
      }
    } catch { /* ignore — fresh install gets the columns from SCHEMA */ }
    // Add per-folder read_mode to existing folders tables
    try {
      const folderCols = this.db.prepare("PRAGMA table_info(folders)").all() as Array<{ name: string }>;
      if (!folderCols.some((c) => c.name === "read_mode")) {
        this.db.exec("ALTER TABLE folders ADD COLUMN read_mode TEXT NOT NULL DEFAULT 'metadata'");
      }
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // Add mail_provider column to existing mailboxes tables
    try {
      const mbCols = this.db.prepare("PRAGMA table_info(mailboxes)").all() as Array<{ name: string }>;
      if (!mbCols.some((c) => c.name === "mail_provider")) {
        this.db.exec("ALTER TABLE mailboxes ADD COLUMN mail_provider TEXT NOT NULL DEFAULT 'apple-mail'");
      }
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // Add icon / builtin columns to an existing categories table
    try {
      const catCols = this.db.prepare("PRAGMA table_info(categories)").all() as Array<{ name: string }>;
      if (catCols.length) {
        if (!catCols.some((c) => c.name === "icon"))    this.db.exec("ALTER TABLE categories ADD COLUMN icon TEXT NOT NULL DEFAULT '🏷️'");
        if (!catCols.some((c) => c.name === "builtin")) this.db.exec("ALTER TABLE categories ADD COLUMN builtin INTEGER NOT NULL DEFAULT 0");
        // Typed rules beyond bare keywords. A sender glob is exact and cannot collide with the same word
        // sitting in a body — which is how "linkedin" as a Social keyword captured job-application mail.
        for (const col of ["phrases", "senders", "domains"]) {
          if (!catCols.some((c) => c.name === col)) {
            this.db.exec(`ALTER TABLE categories ADD COLUMN ${col} TEXT NOT NULL DEFAULT '[]'`);
          }
        }
      }
    } catch { /* ignore — fresh install gets columns from SCHEMA */ }
    // The knowledge graph and the editable extraction ontologies are gone (counting questions read the mail's own
    // text; categorising uses a fixed list). Their tables go with them.
    for (const t of ["graph_mail_edges", "graph_mail_nodes", "graph_edges", "graph_nodes", "ontologies", "ontologies_legacy"]) {
      try { this.db.exec(`DROP TABLE IF EXISTS ${t}`); } catch (e) { console.warn(`[inboxpie-db] could not drop ${t}:`, (e as Error).message); }
    }
    // Groups and personas used to be one shared set; they are per account now.
    try { this.migrateSetupToPerAccount(); } catch (e) { console.error("[inboxpie-db] per-account setup migration failed:", e); }
    // Add graph_indexed tracking column to existing mails tables.
    // NOTE: idx_mails_graph_indexed is intentionally NOT in SCHEMA because for existing
    // installs the mails table already exists without the column; running CREATE INDEX
    // before ALTER TABLE would throw "no such column" and abort db.exec(SCHEMA).
    try {
      const mailColsG = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailColsG.some((c) => c.name === "graph_indexed")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN graph_indexed TEXT NOT NULL DEFAULT 'todo'");
      }
      // Always create the index (IF NOT EXISTS handles both new and existing installs)
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_mails_graph_indexed ON mails(graph_indexed)");
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // Drop subject_entities / body_entities — no longer stored
    try {
      const mailColsDrop = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (mailColsDrop.some((c) => c.name === "subject_entities")) {
        this.db.exec("ALTER TABLE mails DROP COLUMN subject_entities");
      }
      if (mailColsDrop.some((c) => c.name === "body_entities")) {
        this.db.exec("ALTER TABLE mails DROP COLUMN body_entities");
      }
    } catch { /* ignore — column may not exist or SQLite version too old */ }
    // Add include_for_index column for Virtual Box selective indexing
    try {
      const mailColsV = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailColsV.some((c) => c.name === "include_for_index")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN include_for_index TEXT NOT NULL DEFAULT 'no'");
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_mails_include ON mails(include_for_index)");
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // Add body_text column for Virtual Box content display
    try {
      const mailColsB = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailColsB.some((c) => c.name === "body_text")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN body_text TEXT");
      }
      // 'failed' = the background content download could not read this body; it isn't retried every run
      if (!mailColsB.some((c) => c.name === "body_status")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN body_status TEXT");
      }
      // One-time: the removed vector index left indexed_meta/indexed_body = 'yes' behind with no vectors. Deep search
      // would skip those mails and treat them as searchable — forget the flags so it embeds them.
      if (this.getPreference("deep_search_flags_reset") !== "yes") {
        this.db.exec("UPDATE mails SET indexed_meta = 'no', indexed_body = 'no' WHERE indexed_meta <> 'no' OR indexed_body <> 'no'");
        this.setPreference("deep_search_flags_reset", "yes");
      }
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // One-time: bodies stored before the quoted-printable / charset decoder was fixed hold mojibake ("â€™" for
    // "’", "Ã©" for "é"). Forget them so the next index run reads them again with the fixed decoder — an
    // incremental run only reads bodies it does not have. (The vectors are rebuilt by a full Build Index.)
    try {
      if (this.getPreference("body_decode_v2", null) !== "done") {
        this.forgetGarbledBodies();
        this.setPreference("body_decode_v2", "done");
      }
    } catch { /* ignore — a fresh database has no bodies */ }
    // ai_models.options: the request parameters probed for the model (JSON); NULL for models saved before probing.
    try {
      const aiCols = this.db.prepare("PRAGMA table_info(ai_models)").all() as Array<{ name: string }>;
      if (!aiCols.some((c) => c.name === "options")) this.db.exec("ALTER TABLE ai_models ADD COLUMN options TEXT");
    } catch { /* fresh install gets the column from SCHEMA */ }
    try { this.migrateAIModels(); } catch (e) { console.warn("[inboxpie-db] ai_models migration:", (e as Error).message); }
    // One-time: extraction rules are gone (fields are read by meaning only), and values found by them are untrustworthy
    // (a LinkedIn rule found "at Signeasy" in 112 job alerts). Values are only a cache — they are read again on need.
    try {
      if (this.getPreference("extract_cache_v3", null) !== "done") {
        this.db.exec("DELETE FROM mail_fields; DROP TABLE IF EXISTS extract_rules;");
        this.setPreference("extract_cache_v3", "done");
      }
    } catch { /* ignore */ }
    // index_audit: what a run actually did (JSON) and which run it retried
    try {
      const auditCols = this.db.prepare("PRAGMA table_info(index_audit)").all() as Array<{ name: string }>;
      if (!auditCols.some((c) => c.name === "details"))  this.db.exec("ALTER TABLE index_audit ADD COLUMN details TEXT");
      if (!auditCols.some((c) => c.name === "retry_of")) this.db.exec("ALTER TABLE index_audit ADD COLUMN retry_of INTEGER");
    } catch { /* ignore */ }
    // Add category column for smart categorization
    try {
      const mailColsCat = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailColsCat.some((c) => c.name === "category")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN category TEXT");
      }
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // graph_skipped: the mail's Group has extraction turned off, so it is 'complete' with deliberately no graph data.
    try {
      const mailColsSkip = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailColsSkip.some((c) => c.name === "graph_skipped")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN graph_skipped INTEGER NOT NULL DEFAULT 0");
      }
    } catch { /* ignore */ }
    // graph_ontology: the category the categoriser picked for the mail (or General) — its auto tag.
    try {
      const mailColsOnto = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailColsOnto.some((c) => c.name === "graph_ontology")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN graph_ontology TEXT");
      }
    } catch { /* ignore */ }
    // Display fields (sender name, read/flagged state, folder type) that scans used to discard, so the
    // mail list can be served from the DB instead of re-fetching everything from the provider. Mails
    // stored before this have none of them; forcing a full IMAP resync lets the upsert in insertMails
    // fill them in without touching index/graph/tag state.
    try {
      const dispCols = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!dispCols.some((c) => c.name === "sender_name")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN sender_name TEXT");
        this.db.exec("ALTER TABLE mails ADD COLUMN author TEXT");
        this.db.exec("ALTER TABLE mails ADD COLUMN is_read INTEGER NOT NULL DEFAULT 0");
        this.db.exec("ALTER TABLE mails ADD COLUMN flagged INTEGER NOT NULL DEFAULT 0");
        this.db.exec("ALTER TABLE mails ADD COLUMN folder_type TEXT");
        this.db.exec("DELETE FROM imap_sync_state");
      }
    } catch { /* ignore — fresh install gets the columns from SCHEMA */ }
    // The emails a trash / move touched (JSON ids), so Activity can show them. NULL for older rows and other actions.
    try {
      const alCols = this.db.prepare("PRAGMA table_info(action_log)").all() as Array<{ name: string }>;
      if (!alCols.some((c) => c.name === "mail_ids")) this.db.exec("ALTER TABLE action_log ADD COLUMN mail_ids TEXT");
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // Mailing-list flag (List-Unsubscribe / List-Id) for subscription detection. NULL = not known yet. Apple Mail
    // and Thunderbird fill it on the next scan; IMAP folders backfill it on their next sync (`backfillListHeaders`).
    try {
      const listCols = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!listCols.some((c) => c.name === "list_mail")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN list_mail INTEGER");
      }
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // How a mail reached the user — 'self' | 'to' | 'cc' | 'other' (the "Sent to" filter). NULL = not known yet; IMAP
    // folders backfill it on their next sync (`backfillEnvelopeFacts`).
    try {
      const cols = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "addressed")) this.db.exec("ALTER TABLE mails ADD COLUMN addressed TEXT");
      // The Message-ID an email answers (In-Reply-To) — how reply status links a sent reply to what it answered.
      // NULL = not read yet (the envelope backfill fills it); "" = answers nothing.
      if (!cols.some((c) => c.name === "in_reply_to")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN in_reply_to TEXT");
        this.db.exec("CREATE INDEX IF NOT EXISTS idx_mails_in_reply_to ON mails(mailbox_id, in_reply_to)");
      }
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    try {
      const agentCols = this.db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
      if (!agentCols.some((c) => c.name === "pipeline")) this.db.exec("ALTER TABLE agents ADD COLUMN pipeline TEXT NOT NULL DEFAULT 'auto'");
      // the request an agent runs the moment it is picked
      if (!agentCols.some((c) => c.name === "prompt")) this.db.exec("ALTER TABLE agents ADD COLUMN prompt TEXT NOT NULL DEFAULT ''");
    } catch { /* ignore — fresh install gets the column from SCHEMA */ }
    // One-time data migration: give every IMAP account its sync position back.
    //
    // The migration above cleared `imap_sync_state` on purpose (the display columns can
    // only be filled by re-fetching), but it left the accounts with their mail and
    // without the record of where their sync had got to — so the next scan of each
    // account started at UID 1 and re-downloaded the whole mailbox. The position is
    // not lost: every IMAP row's `identifier_id` locator carries the UID and the
    // UIDVALIDITY generation, so it can be read back out of the data.
    //
    // Only missing positions are written — an existing watermark is the stronger
    // claim (the scan that stored the mail wrote it) and is never overwritten.
    try {
      if (this.getPreference("imap_sync_state_backfill", null) !== "v1") {
        const restored = this.backfillImapSyncState();
        this.setPreference("imap_sync_state_backfill", "v1");
        if (restored > 0) {
          console.log(
            `[inboxpie-db] restored the IMAP sync position of ${restored} folder(s) from the stored mail ` +
            `— no account has to re-download its mailbox to find where it left off`,
          );
        }
      }
    } catch { /* ignore — a scan recovers the position from the data anyway */ }
    // Add provider and identifier_id columns for multi-provider content fetching (Phase 2)
    try {
      const mailColsId = this.db.prepare("PRAGMA table_info(mails)").all() as Array<{ name: string }>;
      if (!mailColsId.some((c) => c.name === "provider")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN provider TEXT NOT NULL DEFAULT 'apple-mail'");
      }
      if (!mailColsId.some((c) => c.name === "identifier_id")) {
        this.db.exec("ALTER TABLE mails ADD COLUMN identifier_id TEXT");
        this.db.exec("CREATE INDEX IF NOT EXISTS idx_mails_identifier ON mails(identifier_id)");
      }
      // Backfill identifier_id from mails.id if it looks like a ROWID (all digits).
      // node:sqlite has no REGEXP function, so this must be a JS-side digit check —
      // a SQL LIKE-based approximation previously used here ('id NOT LIKE %-%') matched
      // far more than pure-digit ids (e.g. hyphen-free Message-IDs) and mis-stamped
      // identifier_id with garbage for rows that should have stayed NULL.
      try {
        const candidates = this.db.prepare(`
          SELECT id FROM mails WHERE identifier_id IS NULL AND provider = 'apple-mail'
        `).all() as Array<{ id: string }>;
        const numericIds = candidates.filter((r) => /^\d+$/.test(r.id));
        if (numericIds.length) {
          const stmt = this.db.prepare(`UPDATE mails SET identifier_id = id WHERE id = ?`);
          this.db.exec("BEGIN");
          try {
            for (const r of numericIds) stmt.run(r.id);
            this.db.exec("COMMIT");
          } catch (e) {
            this.db.exec("ROLLBACK");
            throw e;
          }
        }
      } catch { /* ignore */ }
    } catch { /* ignore — fresh install gets the columns from SCHEMA */ }

    // imap_accounts gained auth_type/oauth_account_id after the table's first release —
    // idempotent for anyone who created the table before this migration existed.
    try {
      const imapCols = this.db.prepare("PRAGMA table_info(imap_accounts)").all() as Array<{ name: string }>;
      if (!imapCols.some((c) => c.name === "auth_type")) {
        this.db.exec("ALTER TABLE imap_accounts ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'password'");
      }
      if (!imapCols.some((c) => c.name === "oauth_account_id")) {
        this.db.exec("ALTER TABLE imap_accounts ADD COLUMN oauth_account_id TEXT");
      }
      // …and later the connection-status columns, so the account switcher can say whether a
      // remote account is reachable without the user having to press Scan to find out.
      if (!imapCols.some((c) => c.name === "sync_status")) {
        this.db.exec("ALTER TABLE imap_accounts ADD COLUMN sync_status TEXT NOT NULL DEFAULT 'unknown'");
      }
      if (!imapCols.some((c) => c.name === "last_error")) {
        this.db.exec("ALTER TABLE imap_accounts ADD COLUMN last_error TEXT");
      }
      if (!imapCols.some((c) => c.name === "status_checked_at")) {
        this.db.exec("ALTER TABLE imap_accounts ADD COLUMN status_checked_at TEXT");
      }
    } catch { /* ignore — fresh install gets the columns from SCHEMA */ }

    // Full-text index over every mail's metadata, for "All mail" AgentChat (no embeddings). External-content
    // FTS5 kept in step by triggers; mails are upserted (ON CONFLICT), so rowids are stable. Built once here.
    // Plain node:sqlite (the unit tests) has no FTS5 — searchMailsMeta then falls back to LIKE.
    try {
      const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mails_fts'").get();
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS mails_fts USING fts5(subject, sender_name, sender, domain, content='mails', content_rowid='rowid');
        CREATE TRIGGER IF NOT EXISTS mails_fts_ai AFTER INSERT ON mails BEGIN
          INSERT INTO mails_fts(rowid, subject, sender_name, sender, domain) VALUES (new.rowid, new.subject, new.sender_name, new.sender, new.domain);
        END;
        CREATE TRIGGER IF NOT EXISTS mails_fts_ad AFTER DELETE ON mails BEGIN
          INSERT INTO mails_fts(mails_fts, rowid, subject, sender_name, sender, domain) VALUES ('delete', old.rowid, old.subject, old.sender_name, old.sender, old.domain);
        END;
        CREATE TRIGGER IF NOT EXISTS mails_fts_au AFTER UPDATE OF subject, sender_name, sender, domain ON mails BEGIN
          INSERT INTO mails_fts(mails_fts, rowid, subject, sender_name, sender, domain) VALUES ('delete', old.rowid, old.subject, old.sender_name, old.sender, old.domain);
          INSERT INTO mails_fts(rowid, subject, sender_name, sender, domain) VALUES (new.rowid, new.subject, new.sender_name, new.sender, new.domain);
        END;
      `);
      if (!exists) this.db.exec("INSERT INTO mails_fts(mails_fts) VALUES ('rebuild')");
      this.hasFts = true;
    } catch (e) { console.warn("[inboxpie-db] FTS5 unavailable — All-mail search uses LIKE:", (e as Error).message); }

    // Word search over the email text InboxPie has read (bodies read for questions and in Browse): the
    // same external-content pattern, kept in step with mails.body_text by triggers.
    try {
      const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mails_body_fts'").get();
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS mails_body_fts USING fts5(body_text, content='mails', content_rowid='rowid');
        CREATE TRIGGER IF NOT EXISTS mails_body_fts_ai AFTER INSERT ON mails WHEN new.body_text IS NOT NULL BEGIN
          INSERT INTO mails_body_fts(rowid, body_text) VALUES (new.rowid, new.body_text);
        END;
        CREATE TRIGGER IF NOT EXISTS mails_body_fts_ad AFTER DELETE ON mails WHEN old.body_text IS NOT NULL BEGIN
          INSERT INTO mails_body_fts(mails_body_fts, rowid, body_text) VALUES ('delete', old.rowid, old.body_text);
        END;
        CREATE TRIGGER IF NOT EXISTS mails_body_fts_au AFTER UPDATE OF body_text ON mails BEGIN
          INSERT INTO mails_body_fts(mails_body_fts, rowid, body_text) SELECT 'delete', old.rowid, old.body_text WHERE old.body_text IS NOT NULL;
          INSERT INTO mails_body_fts(rowid, body_text) SELECT new.rowid, new.body_text WHERE new.body_text IS NOT NULL;
        END;
      `);
      if (!exists) this.db.exec("INSERT INTO mails_body_fts(mails_body_fts) VALUES ('rebuild')");
      this.hasBodyFts = true;
    } catch (e) { console.warn("[inboxpie-db] FTS5 unavailable — body search uses LIKE:", (e as Error).message); }

    // The vector index, tags and Virtual Box were removed: drop their tables (index_audit stays for Activity history).
    try {
      this.db.exec("DROP TABLE IF EXISTS mail_passages; DROP TABLE IF EXISTS mail_tag_exclusions; DROP TABLE IF EXISTS mail_tags;");
    } catch (e) { console.warn("[inboxpie-db] could not drop the old index tables:", (e as Error).message); }
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  private get(): Database {
    this.open();
    return this.db!;
  }

  // ── Preferences ─────────────────────────────────────────────────────────────

  getPreference(key: string, defaultVal: string | null = null): string | null {
    const row = this.get().prepare("SELECT value FROM preferences WHERE key = ?").get(key) as any;
    return row?.value ?? defaultVal;
  }

  setPreference(key: string, value: string): void {
    this.get().prepare(
      "INSERT INTO preferences(key, value, updated_at) VALUES(?,?,datetime('now')) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
    ).run(key, value);
  }

  /** true if ReadContent preference is set to 'yes'. */
  get readContent(): boolean { return this.getPreference("read_content") === "yes"; }
  /** true if ReadSubject preference is set to 'yes' (default yes). */
  get readSubject(): boolean { return this.getPreference("read_subject", "yes") !== "no"; }

  // ── User-defined categories (name → keywords[]) ───────────────────────────────

  getCategories(mailboxId: string): CategoryRow[] {
    const list = (v: unknown): string[] => {
      try { const p = JSON.parse(String(v ?? "[]")); return Array.isArray(p) ? p.map(String) : []; }
      catch { return []; }
    };
    // Built-ins first (seeded), then user categories, then by recency.
    return (this.get().prepare(
      "SELECT name, keywords, phrases, senders, domains, icon, builtin FROM categories WHERE mailbox_id = ? ORDER BY builtin DESC, created_at"
    ).all(mailboxId) as any[]).map((r) => ({
      name: String(r.name),
      keywords: list(r.keywords), phrases: list(r.phrases), senders: list(r.senders), domains: list(r.domains),
      icon: String(r.icon ?? "🏷️"), builtin: !!r.builtin,
    }));
  }

  /**
   * Upsert a category's rules; preserves icon/builtin on existing rows. New rows are user (builtin=0).
   * Rule lists left undefined are kept as they were, so saving just the keywords can't wipe the senders.
   */
  upsertCategory(mailboxId: string, name: string, keywords: string[], rules: Partial<GroupRuleLists> = {}): void {
    const json = (v: string[] | undefined) => (v === undefined ? null : JSON.stringify(v));
    this.get().prepare(
      "INSERT INTO categories(mailbox_id, name, keywords, phrases, senders, domains, icon, builtin) VALUES(?,?,?,?,?,?,'🏷️',0) " +
      "ON CONFLICT(mailbox_id, name) DO UPDATE SET keywords=excluded.keywords, " +
      "phrases=COALESCE(?, phrases), senders=COALESCE(?, senders), domains=COALESCE(?, domains)"
    ).run(
      mailboxId, name, JSON.stringify(keywords ?? []),
      json(rules.phrases) ?? "[]", json(rules.senders) ?? "[]", json(rules.domains) ?? "[]",
      json(rules.phrases), json(rules.senders), json(rules.domains),
    );
  }

  deleteCategory(mailboxId: string, name: string): void {
    this.get().prepare("DELETE FROM categories WHERE mailbox_id = ? AND name = ?").run(mailboxId, name);
  }

  /**
   * Give a new account its starting Groups, once (guarded by a per-account flag so ones it deleted stay gone).
   * If the shared set from before accounts had their own is still waiting (the app had no account when it was
   * upgraded), the first account takes that over instead of the stock defaults.
   */
  seedDefaultCategories(mailboxId: string, defaults: Array<{ name: string; icon: string; keywords: string[] }>): void {
    const flag = `categories_seeded:${mailboxId}`;
    if (this.getPreference(flag) === "1") return;
    const db = this.get();
    const legacy = (db.prepare("PRAGMA table_info(categories_legacy)").all() as unknown[]).length > 0;
    db.exec("BEGIN");
    try {
      if (legacy) {
        this.copyLegacySetupInto(mailboxId);
        for (const t of ["categories_legacy", "agents_legacy"]) db.exec(`DROP TABLE IF EXISTS ${t}`);
      } else {
        const stmt = db.prepare("INSERT OR IGNORE INTO categories(mailbox_id, name, keywords, icon, builtin) VALUES(?,?,?,?,1)");
        for (const d of defaults) stmt.run(mailboxId, d.name, JSON.stringify(d.keywords), d.icon);
      }
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    this.setPreference(flag, "1");
  }

  /** Copy the old shared Groups / personas (the `*_legacy` tables) into one account. */
  private copyLegacySetupInto(mailboxId: string): void {
    const db = this.get();
    const has = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as unknown[]).length > 0;
    if (has("categories_legacy")) db.prepare(
      "INSERT OR IGNORE INTO categories(mailbox_id, name, keywords, phrases, senders, domains, icon, builtin, created_at) " +
      "SELECT ?, name, keywords, phrases, senders, domains, icon, builtin, created_at FROM categories_legacy"
    ).run(mailboxId);
    if (has("agents_legacy")) db.prepare(
      "INSERT OR IGNORE INTO agents(mailbox_id, id, slug, name, description, icon, instructions, created_at, updated_at) " +
      "SELECT ?, id, slug, name, description, icon, instructions, created_at, updated_at FROM agents_legacy"
    ).run(mailboxId);
  }

  /**
   * One-time upgrade of the setup tables from "one shared set" to "one set per account".
   *
   * Every existing account gets a COPY of the shared set, so nothing it had is lost. SQLite cannot change a primary
   * key in place, so each old table is renamed `*_legacy`, the per-account table is created, and the rows are copied.
   * With no account yet the legacy tables are kept for the first one (see seedDefaultCategories). The structure itself
   * is the "already done" marker, so this is idempotent. A copy of the database is written first.
   */
  private migrateSetupToPerAccount(): void {
    const db = this.db!;
    const isLegacy = (t: string) => {
      const cols = db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>;
      return cols.length > 0 && !cols.some((c) => c.name === "mailbox_id");
    };
    const legacy = ["categories", "agents"].filter(isLegacy);
    if (!legacy.length) return;

    const backup = `${DB_PATH}.pre-tenancy`;
    if (!fs.existsSync(backup)) {
      try { db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`); }
      catch (e) { console.warn("[inboxpie-db] could not write the pre-tenancy backup:", (e as Error).message); }
    }

    const mailboxes = (db.prepare("SELECT id FROM mailboxes").all() as Array<{ id: string }>).map((r) => String(r.id));
    const wasSeeded = this.getPreference("categories_seeded") === "1";
    const consent = this.getPreference("index_consent_given");
    db.exec("BEGIN");
    try {
      for (const t of legacy) db.exec(`ALTER TABLE ${t} RENAME TO ${t}_legacy`);
      db.exec(SETUP_TABLES_SQL);
      for (const id of mailboxes) this.copyLegacySetupInto(id);
      if (mailboxes.length) for (const t of legacy) db.exec(`DROP TABLE ${t}_legacy`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    for (const id of mailboxes) {
      if (wasSeeded) this.setPreference(`categories_seeded:${id}`, "1");
      if (consent) this.setPreference(`index_consent_given:${id}`, consent);
    }
    console.log(`[inboxpie-db] setup (Groups / personas) is now per account — copied to ${mailboxes.length} account(s); backup at ${backup}`);
  }

  // ── Agents (custom AgentChat personas) ───────────────────────────────────────

  /** Custom agents, newest first. */
  getAgents(mailboxId: string): Array<{ id: string; slug: string; name: string; description: string; icon: string; instructions: string; pipeline: string; prompt: string }> {
    return this.get().prepare(
      "SELECT id, slug, name, description, icon, instructions, pipeline, prompt FROM agents WHERE mailbox_id = ? ORDER BY created_at DESC, rowid DESC"
    ).all(mailboxId) as any[];
  }

  /** Insert or update a custom agent. `slug` is only written on insert — it stays stable across renames. */
  upsertAgent(mailboxId: string, a: { id: string; slug: string; name: string; description: string; icon: string; instructions: string; pipeline?: string; prompt?: string }): void {
    this.get().prepare(
      "INSERT INTO agents(mailbox_id, id, slug, name, description, icon, instructions, pipeline, prompt) VALUES(?,?,?,?,?,?,?,?,?) " +
      "ON CONFLICT(mailbox_id, id) DO UPDATE SET name=excluded.name, description=excluded.description, " +
      "icon=excluded.icon, instructions=excluded.instructions, pipeline=excluded.pipeline, prompt=excluded.prompt, updated_at=datetime('now')"
    ).run(mailboxId, a.id, a.slug, a.name, a.description, a.icon, a.instructions, a.pipeline === "tools" ? "tools" : "auto", a.prompt ?? "");
  }

  deleteAgent(mailboxId: string, id: string): void {
    this.get().prepare("DELETE FROM agents WHERE mailbox_id = ? AND id = ?").run(mailboxId, id);
  }

  /** Remove everything an account owns in the setup tables — when the account itself is removed. */
  private deleteAccountSetup(mailboxId: string): void {
    const db = this.get();
    for (const t of ["categories", "agents"]) db.prepare(`DELETE FROM ${t} WHERE mailbox_id = ?`).run(mailboxId);
    for (const key of ["categories_seeded", "index_consent_given"]) {
      db.prepare("DELETE FROM preferences WHERE key = ?").run(`${key}:${mailboxId}`);
    }
  }

  // ── AgentChat sessions (per account) ─────────────────────────────────────────

  /**
   * Save one question and its answer into a session, creating the session on its first turn. A session id that
   * already belongs to another account is refused — ids are unguessable, but never trust one from the page.
   */
  saveChatTurn(mailboxId: string, sessionId: string, turn: {
    title: string; agentId?: string | null; modelChip?: string | null; tags?: string[];
    user: string; assistant: { content: string; meta: Record<string, unknown> };
  }): void {
    const db = this.get();
    db.exec("BEGIN");
    try {
      const existing = db.prepare("SELECT mailbox_id FROM chat_sessions WHERE id = ?").get(sessionId) as { mailbox_id: string } | undefined;
      if (existing && existing.mailbox_id !== mailboxId) throw new Error("That chat session isn't available in this account.");
      if (!existing) {
        db.prepare("INSERT INTO chat_sessions(id, mailbox_id, title, agent_id, model_chip, tags) VALUES(?,?,?,?,?,?)")
          .run(sessionId, mailboxId, turn.title, turn.agentId ?? null, turn.modelChip ?? null, JSON.stringify(turn.tags ?? []));
      } else {
        db.prepare("UPDATE chat_sessions SET agent_id = ?, model_chip = ?, tags = ?, updated_at = datetime('now') WHERE id = ?")
          .run(turn.agentId ?? null, turn.modelChip ?? null, JSON.stringify(turn.tags ?? []), sessionId);
      }
      const add = db.prepare("INSERT INTO chat_messages(session_id, role, content, meta) VALUES(?,?,?,?)");
      // the agent a question was asked with, so a reopened chat still shows it on the question
      add.run(sessionId, "user", turn.user, JSON.stringify(turn.agentId ? { agentId: turn.agentId } : {}));
      add.run(sessionId, "assistant", turn.assistant.content, JSON.stringify(turn.assistant.meta));
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  /** This account's sessions, newest activity first. */
  listChatSessions(mailboxId: string, limit = 200): Array<{
    id: string; title: string; updatedAt: string; messageCount: number; agentId: string | null; modelChip: string | null; tags: string[];
  }> {
    // Newest activity first — by the last message's id, which only ever grows (a timestamp has one-second ties).
    return (this.get().prepare(`
      SELECT s.id, s.title, s.updated_at AS updatedAt, s.agent_id AS agentId, s.model_chip AS modelChip, s.tags,
             (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS messageCount
      FROM chat_sessions s WHERE s.mailbox_id = ?
      ORDER BY (SELECT MAX(m.id) FROM chat_messages m WHERE m.session_id = s.id) DESC, s.rowid DESC LIMIT ?
    `).all(mailboxId, limit) as any[]).map((r) => ({
      id: String(r.id), title: String(r.title), updatedAt: String(r.updatedAt), messageCount: Number(r.messageCount),
      agentId: r.agentId ?? null, modelChip: r.modelChip ?? null, tags: safeJsonArray(r.tags),
    }));
  }

  /** One session with its messages — null when it does not exist OR belongs to another account. */
  getChatSession(mailboxId: string, sessionId: string): {
    id: string; title: string; agentId: string | null; modelChip: string | null; tags: string[];
    messages: Array<{ role: "user" | "assistant"; content: string; meta: Record<string, unknown> }>;
  } | null {
    const db = this.get();
    const s = db.prepare("SELECT id, title, agent_id, model_chip, tags FROM chat_sessions WHERE id = ? AND mailbox_id = ?").get(sessionId, mailboxId) as any;
    if (!s) return null;
    const messages = (db.prepare("SELECT role, content, meta FROM chat_messages WHERE session_id = ? ORDER BY id").all(sessionId) as any[])
      .map((m) => ({ role: m.role as "user" | "assistant", content: String(m.content), meta: safeJsonObject(m.meta) }));
    return { id: String(s.id), title: String(s.title), agentId: s.agent_id ?? null, modelChip: s.model_chip ?? null, tags: safeJsonArray(s.tags), messages };
  }

  renameChatSession(mailboxId: string, sessionId: string, title: string): boolean {
    const r = this.get().prepare("UPDATE chat_sessions SET title = ? WHERE id = ? AND mailbox_id = ?").run(title, sessionId, mailboxId) as any;
    return Number(r.changes) > 0;
  }

  /** Delete one of this account's sessions (its messages go with it). False when it is not this account's. */
  deleteChatSession(mailboxId: string, sessionId: string): boolean {
    const r = this.get().prepare("DELETE FROM chat_sessions WHERE id = ? AND mailbox_id = ?").run(sessionId, mailboxId) as any;
    return Number(r.changes) > 0;
  }

  /** Delete all of an account's sessions. Returns their ids so the caller can drop their LangGraph threads too. */
  deleteAllChatSessions(mailboxId: string): string[] {
    const db = this.get();
    const ids = (db.prepare("SELECT id FROM chat_sessions WHERE mailbox_id = ?").all(mailboxId) as Array<{ id: string }>).map((r) => String(r.id));
    db.prepare("DELETE FROM chat_sessions WHERE mailbox_id = ?").run(mailboxId);   // messages cascade
    return ids;
  }

  // ── Mailboxes ────────────────────────────────────────────────────────────────

  upsertMailbox(id: string, name: string, sourceDbPath?: string, mailProvider = "imap"): void {
    const appleId: string | null = null;   // column kept from the Apple Mail days; IMAP has none

    this.get().prepare(`
      INSERT INTO mailboxes(id, name, source_db_path, apple_id, mail_provider, updated_at)
      VALUES(?,?,?,?,?,datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        name           = excluded.name,
        source_db_path = COALESCE(excluded.source_db_path, source_db_path),
        mail_provider  = excluded.mail_provider,
        updated_at     = excluded.updated_at
    `).run(id, name, sourceDbPath ?? null, appleId, mailProvider);
  }

  getMailboxes(): Array<{ id: string; name: string; sourceDbPath: string | null; mailProvider: string }> {
    return (this.get().prepare("SELECT id, name, source_db_path, mail_provider FROM mailboxes").all() as any[])
      .map(r => ({ id: r.id, name: r.name, sourceDbPath: r.source_db_path, mailProvider: r.mail_provider }));
  }

  getMailbox(id: string): { id: string; name: string; sourceDbPath: string | null; mailProvider: string } | null {
    return this.getMailboxes().find((m) => m.id === id) ?? null;
  }

  /**
   * Folder names previously scanned for one account — `folders.name` already holds the
   * full path the provider gave it (e.g. an IMAP "[Gmail]/Sent Mail"), so this is directly
   * usable as a `FolderSelection.path` without any further resolution. Used to resume a
   * scan with the same folders as last time, without asking the user to pick again.
   */
  getFolderNamesForMailbox(mailboxId: string): string[] {
    return (this.get().prepare("SELECT name FROM folders WHERE mailbox_id = ?").all(mailboxId) as Array<{ name: string }>)
      .map((r) => r.name);
  }

  // ── Folders ──────────────────────────────────────────────────────────────────

  /**
   * Insert or update a folder. Returns the folder's row ID.
   * Idempotent — safe to call on every scan.
   */
  upsertFolder(mailboxId: string, name: string): number {
    const db = this.get();
    db.prepare(`
      INSERT INTO folders(mailbox_id, name, indexed, updated_at)
      VALUES(?,?,'todo',datetime('now'))
      ON CONFLICT(mailbox_id, name) DO NOTHING
    `).run(mailboxId, name);
    const row = db.prepare("SELECT id FROM folders WHERE mailbox_id = ? AND name = ?").get(mailboxId, name) as any;
    return row.id as number;
  }

  setFolderStatus(folderId: number, status: FolderIndexStatus): void {
    this.get().prepare(
      "UPDATE folders SET indexed = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(status, folderId);
  }

  // ── Mails — scan phase ───────────────────────────────────────────────────────

  /**
   * Bulk-insert mails from a scan result.
   * Ignores duplicates (IGNORE on conflict) so rescans are safe.
   * Stores provider and identifier_id for deferred content fetching during indexing.
   * Returns the number of newly inserted rows.
   */
  insertMails(mails: MailInsert[]): number {
    if (!mails.length) return 0;
    const db = this.get();
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO mails
        (id, mailbox_id, folder_id, sender, domain, size, subject, indexed, created_at, provider, identifier_id,
         sender_name, author, is_read, flagged, folder_type, list_mail, addressed, in_reply_to)
      VALUES (?,?,?,?,?,?,?,'todo',?,?,?,?,?,?,?,?,?,?,?)
    `);
    // A re-seen mail only refreshes its display fields (read/flagged can change server-side);
    // index, graph and tag state are never touched.
    const refresh = db.prepare(`
      UPDATE mails SET sender_name = ?, author = ?, is_read = ?, flagged = ?, folder_type = ?, list_mail = COALESCE(?, list_mail),
        addressed = COALESCE(?, addressed), in_reply_to = COALESCE(?, in_reply_to)
      WHERE id = ? AND folder_id = ?
    `);

    let inserted = 0;
    db.exec("BEGIN");
    try {
      for (const m of mails) {
        const provider = m.provider || "imap";
        const identifier_id = m.identifier_id || null;
        const senderName = m.senderName ?? null;
        const author = m.author ?? null;
        const isRead = m.read ? 1 : 0;
        const flagged = m.flagged ? 1 : 0;
        const folderType = m.folderType ?? null;
        const listMail = m.listMail == null ? null : m.listMail ? 1 : 0;
        const addressed = m.addressed ?? null;
        const inReplyTo = m.inReplyTo ?? null;
        const result = stmt.run(
          m.id, m.mailboxId, m.folderId, m.sender, m.domain, m.size, m.subject, m.date,
          provider, identifier_id, senderName, author, isRead, flagged, folderType, listMail, addressed, inReplyTo,
        ) as any;
        if (result.changes) inserted += result.changes as number;
        else refresh.run(senderName, author, isRead, flagged, folderType, listMail, addressed, inReplyTo, m.id, m.folderId);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return inserted;
  }

  /**
   * Rebuild the renderer's MessageRecord list for the given folders from stored rows alone —
   * what lets an already-synced account open without re-reading the whole mailbox from the
   * provider. Body fields are intentionally absent (never stored on the scan path).
   */
  getMailRecords(selections: Array<{ accountId: string; path: string }>): MessageRecord[] {
    if (!selections.length) return [];
    const db = this.get();
    const stmt = db.prepare(`
      SELECT m.id, m.mailbox_id, m.sender, m.domain, m.size, m.subject, m.created_at, m.provider,
             m.identifier_id, m.sender_name, m.author, m.is_read, m.flagged, m.folder_type, m.list_mail, m.addressed,
             m.include_for_index, m.indexed_meta, f.name AS folder, mb.name AS account
      FROM mails m
      JOIN folders   f  ON f.id  = m.folder_id
      JOIN mailboxes mb ON mb.id = m.mailbox_id
      WHERE m.mailbox_id = ? AND f.name = ? AND COALESCE(m.folder_type, '') NOT IN ('sent', 'drafts')
    `);   // the page's views are about mail received — Sent is synced for reply status, not shown as "senders"
    const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    const out: MessageRecord[] = [];
    for (const sel of selections) {
      for (const r of stmt.all(sel.accountId, sel.path) as any[]) {
        const d = new Date(String(r.created_at ?? ""));
        const valid = !Number.isNaN(d.getTime());
        const month = valid ? d.getUTCMonth() + 1 : 0;
        const email = String(r.sender ?? "");
        out.push({
          id: String(r.id),
          subject: String(r.subject ?? ""),
          author: String(r.author ?? email),
          senderName: String(r.sender_name ?? email),
          senderEmail: email,
          domain: String(r.domain ?? ""),
          date: valid ? d.toISOString() : String(r.created_at ?? ""),
          year: valid ? d.getUTCFullYear() : 0,
          month,
          monthName: MONTHS[month - 1] ?? "",
          read: !!r.is_read,
          flagged: !!r.flagged,
          listMail: r.list_mail == null ? undefined : !!r.list_mail,
          addressed: r.addressed ?? undefined,
          deepSearch: r.include_for_index === "yes" ? (r.indexed_meta === "yes" ? "indexed" : "queued") : undefined,
          folder: String(r.folder),
          folderType: String(r.folder_type ?? ""),
          account: String(r.account ?? ""),
          accountId: String(r.mailbox_id),
          tags: [],
          size: Number(r.size ?? 0),
          provider: String(r.provider ?? ""),
          identifier_id: r.identifier_id == null ? undefined : String(r.identifier_id),
        });
      }
    }
    return out;
  }

  getMailCount(mailboxId?: string): number {
    if (mailboxId) {
      const r = this.get().prepare("SELECT COUNT(*) AS n FROM mails WHERE mailbox_id = ?").get(mailboxId) as any;
      return r?.n ?? 0;
    }
    const r = this.get().prepare("SELECT COUNT(*) AS n FROM mails").get() as any;
    return r?.n ?? 0;
  }

  /** How many mails are stored for one folder of one account (0 when the folder is unknown). */
  getFolderMailCount(mailboxId: string, folderName: string): number {
    const r = (this.get().prepare(`
      SELECT COUNT(*) AS n FROM mails m
      JOIN folders f ON f.id = m.folder_id
      WHERE f.mailbox_id = ? AND f.name = ?
    `).get(mailboxId, folderName) as any);
    return r?.n ?? 0;
  }

  // ── Mails — vector index tracking ───────────────────────────────────────────

  // ── Mails — NER enrichment phase ─────────────────────────────────────────────

  /**
   * Store extracted entities and mark mail as indexed=complete.
   * Body is never persisted — only the NER results from it are stored.
   * After updating, syncs the parent folder's indexed status.
   */
  updateMailEntities(
    id: string,
    _subjectEntities: NamedEntity[],
    _bodyEntities?: NamedEntity[],
  ): void {
    const db = this.get();
    db.prepare(
      "UPDATE mails SET indexed='complete', updated_at=datetime('now') WHERE id = ?"
    ).run(id);
    // Sync folder status derived from its mail rows
    this._syncFolderStatus(id, db);
  }

  /**
   * Derives and writes folder.indexed from its current mail statuses.
   * todo     → at least one mail still needs indexing
   * inprogress → at least one mail is currently being indexed
   * complete → every mail is done
   * Called automatically after each mail update so folder status never drifts.
   */
  private _syncFolderStatus(mailId: string, db: Database): void {
    const folderRow = db.prepare("SELECT folder_id FROM mails WHERE id = ?").get(mailId) as any;
    if (!folderRow) return;
    const folderId: number = folderRow.folder_id;

    const counts = db.prepare(`
      SELECT
        SUM(indexed = 'todo')       AS todo,
        SUM(indexed = 'inprogress') AS inprogress,
        SUM(indexed = 'complete')   AS complete
      FROM mails WHERE folder_id = ?
    `).get(folderId) as any;

    let status: FolderIndexStatus = "complete";
    if ((counts?.inprogress ?? 0) > 0) status = "inprogress";
    else if ((counts?.todo ?? 0) > 0)  status = "todo";

    db.prepare("UPDATE folders SET indexed = ?, updated_at = datetime('now') WHERE id = ?")
      .run(status, folderId);
  }

  // ── Mails — graph index tracking ─────────────────────────────────────────────

  // ── Queries ──────────────────────────────────────────────────────────────────

  /** Aggregated sender stats, ordered by message count descending. */
  getSenderStats(limit = 200): SenderRow[] {
    return this.get().prepare(`
      SELECT sender, domain,
             COUNT(*)  AS count,
             SUM(size) AS size
      FROM mails
      WHERE sender IS NOT NULL
      GROUP BY sender
      ORDER BY count DESC
      LIMIT ?
    `).all(limit) as unknown as SenderRow[];
  }

  /** Aggregated domain stats, ordered by message count descending. */
  getDomainStats(limit = 50): DomainRow[] {
    return this.get().prepare(`
      SELECT domain,
             COUNT(DISTINCT sender) AS senders,
             COUNT(*) AS count,
             SUM(size) AS size
      FROM mails
      WHERE domain IS NOT NULL
      GROUP BY domain
      ORDER BY count DESC
      LIMIT ?
    `).all(limit) as unknown as DomainRow[];
  }

  // ── Audit ────────────────────────────────────────────────────────────────────

  startScanAudit(mailboxId: string | null, folderId: number): number {
    const result = this.get().prepare(
      "INSERT INTO scan_audit(mailbox_id, folder_id, status) VALUES(?,?,'inprogress')"
    ).run(mailboxId, folderId) as any;
    return result.lastInsertRowid as number;
  }

  completeScanAudit(id: number, mailCount: number): void {
    this.get().prepare(
      "UPDATE scan_audit SET status='success', mail_count=?, completed_at=datetime('now') WHERE id=?"
    ).run(mailCount, id);
  }

  failScanAudit(id: number, error: string): void {
    this.get().prepare(
      "UPDATE scan_audit SET status='failed', error=?, completed_at=datetime('now') WHERE id=?"
    ).run(error, id);
  }

  /** Every folder with its counts — or, given an account, only that account's (the Indexes page is per account). */
  getFolderStats(mailboxId?: string): Array<{
    id: number; name: string; mailboxId: string; mailboxName: string; mailProvider: string;
    indexed: FolderIndexStatus; readMode: "metadata" | "content";
    mailCount: number; lastScanned: string | null;
    indexedMetaCount: number; indexedBodyCount: number; graphIndexedCount: number;
  }> {
    return (this.get().prepare(`
      SELECT f.id, f.name, f.indexed, f.read_mode AS readMode, f.mailbox_id AS mailboxId,
             mb.name AS mailboxName, mb.mail_provider AS mailProvider,
             COUNT(m.id) AS mailCount,
             SUM(CASE WHEN m.indexed_meta = 'yes' THEN 1 ELSE 0 END)        AS indexedMetaCount,
             SUM(CASE WHEN m.indexed_body = 'yes' THEN 1 ELSE 0 END)        AS indexedBodyCount,
             SUM(CASE WHEN m.graph_indexed = 'complete' THEN 1 ELSE 0 END)  AS graphIndexedCount,
             (SELECT MAX(sa.completed_at) FROM scan_audit sa
              WHERE sa.folder_id = f.id AND sa.status = 'success') AS lastScanned
      FROM folders f
      JOIN mailboxes mb ON f.mailbox_id = mb.id
      LEFT JOIN mails m ON m.folder_id = f.id
      ${mailboxId ? "WHERE f.mailbox_id = ?" : ""}
      GROUP BY f.id
      ORDER BY mailCount DESC
    `).all(...(mailboxId ? [mailboxId] : [])) as any[]).map((r) => ({
      id:                r.id,
      name:              r.name,
      mailboxId:         r.mailboxId,
      mailboxName:       r.mailboxName,
      mailProvider:      r.mailProvider ?? "imap",
      indexed:           r.indexed as FolderIndexStatus,
      readMode:          (r.readMode === "content" ? "content" : "metadata") as "metadata" | "content",
      mailCount:         r.mailCount ?? 0,
      indexedMetaCount:  r.indexedMetaCount ?? 0,
      indexedBodyCount:  r.indexedBodyCount ?? 0,
      graphIndexedCount: r.graphIndexedCount ?? 0,
      lastScanned:       r.lastScanned ?? null,
    }));
  }

  /** Map of folder ID → folder name for the given folder IDs. */
  getFolderNames(mailboxId: string, folderIds: (string | number)[]): Record<string, string> {
    const out: Record<string, string> = {};
    if (!folderIds.length) return out;
    const placeholders = folderIds.map(() => "?").join(",");
    const ids = folderIds.map((id) => (typeof id === "string" ? parseInt(id, 10) : id));
    const rows = this.get().prepare(
      `SELECT id, name FROM folders WHERE mailbox_id = ? AND id IN (${placeholders})`
    ).all(mailboxId, ...ids) as any[];
    for (const r of rows) out[String(r.id)] = r.name;
    return out;
  }

  getLastScanAudit(): { folderId: number | null; mailCount: number; startedAt: string; status: string } | null {
    return this.get().prepare(
      "SELECT folder_id, mail_count, started_at, status FROM scan_audit ORDER BY id DESC LIMIT 1"
    ).get() as any ?? null;
  }

  /**
   * Remove specific folders entirely — their mails, scan history and folder rows.
   * (LanceDB vectors are cleared separately by the caller.) Folders re-appear on
   * the next scan. Returns counts removed.
   */
  /** Delete THIS account's folders (by id) with their mail. Another account's same-named folder is never touched. */
  deleteFolders(mailboxId: string, ids: Array<string | number>): { mails: number; folders: number } {
    const wanted = ids.map(Number).filter((n) => Number.isInteger(n));
    if (!wanted.length) return { mails: 0, folders: 0 };
    const db = this.get();
    const ph = wanted.map(() => "?").join(",");
    const folderIds = (db.prepare(`SELECT id FROM folders WHERE mailbox_id = ? AND id IN (${ph})`).all(mailboxId, ...wanted) as any[])
      .map((r) => r.id as number);
    if (!folderIds.length) return { mails: 0, folders: 0 };
    const idPh = folderIds.map(() => "?").join(",");

    let mails = 0;
    db.exec("BEGIN");
    try {
      mails = (db.prepare(`SELECT COUNT(*) AS n FROM mails WHERE folder_id IN (${idPh})`).get(...folderIds) as any)?.n ?? 0;
      // The folder's mail is about to be deleted, so its IMAP watermark ("everything up
      // to UID N is stored") is a broken promise — drop it, or re-adding the folder
      // later would skip every mail we no longer have. Read the pairs before the
      // delete, while the rows still exist.
      const doomed = db.prepare(`SELECT mailbox_id, name FROM folders WHERE id IN (${idPh})`).all(...folderIds) as any[];
      db.prepare(`DELETE FROM scan_audit WHERE folder_id IN (${idPh})`).run(...folderIds);
      db.prepare(`DELETE FROM mails      WHERE folder_id IN (${idPh})`).run(...folderIds);
      db.prepare(`DELETE FROM folders    WHERE id        IN (${idPh})`).run(...folderIds);
      for (const f of doomed) {
        db.prepare("DELETE FROM imap_sync_state WHERE account_id = ? AND folder = ?").run(f.mailbox_id, f.name);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return { mails, folders: folderIds.length };
  }

  /**
   * Wipe all scan/index data so the user can rebuild from scratch.
   * Clears mails, folders, and both audit tables. Keeps mailboxes (account
   * identities) and preferences. Returns counts of what was removed.
   */
  resetAllData(): { mails: number; folders: number; mailboxes: number } {
    const db = this.get();
    const mailCount     = (db.prepare("SELECT COUNT(*) AS n FROM mails").get()     as any)?.n ?? 0;
    const folderCount   = (db.prepare("SELECT COUNT(*) AS n FROM folders").get()   as any)?.n ?? 0;
    const mailboxCount  = (db.prepare("SELECT COUNT(*) AS n FROM mailboxes").get() as any)?.n ?? 0;

    try {
      // Temporarily disable FK constraints to allow clean deletion
      db.exec("PRAGMA foreign_keys = OFF");
      db.exec("BEGIN");

      // Delete in dependency order (doesn't matter with FK off, but clear for intent):
      // 1. Audit logs (reference mailboxes/folders)
      db.exec("DELETE FROM index_audit");
      db.exec("DELETE FROM scan_audit");
      db.exec("DELETE FROM mail_fields");
      db.exec("DELETE FROM action_log");
      // 2. Mail data (mails → folders → mailboxes)
      db.exec("DELETE FROM mails");
      db.exec("DELETE FROM folders");
      db.exec("DELETE FROM mailboxes");
      for (const t of ["chat_messages", "chat_sessions", "categories", "agents"]) db.exec(`DELETE FROM ${t}`);
      db.prepare("DELETE FROM preferences WHERE key LIKE 'categories_seeded:%' OR key LIKE 'index_consent_given:%'").run();
      // The IMAP watermarks ("everything up to UID N is stored") describe mail that no
      // longer exists. Leaving them behind makes the next sync skip the whole mailbox.
      db.exec("DELETE FROM imap_sync_state");

      // 3. Clear app/scan state preferences, but KEEP AI configuration
      //    Keeps: the ai_models table, ai_active_model, ai_model_ollama
      //    Clears: active_mail_provider, app_ready, index_*, is_*, categories_seeded, sandbox_ready
      const keysToDelete = [
        "active_mail_provider",
        "app_ready",
        "index_mode",
        "index_ongoing",
        "index_paused",
        "index_paused_folders",
        "is_packages_downloaded",
        "is_permissions_granted",
        "categories_seeded",
        "sandbox_ready",
      ];
      for (const key of keysToDelete) {
        db.prepare("DELETE FROM preferences WHERE key = ?").run(key);
      }
      // The per-account pause state (index_paused:<account>) goes with everything else.
      db.prepare("DELETE FROM preferences WHERE key LIKE 'index_paused:%' OR key LIKE 'index_paused_folders:%'").run();

      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    } finally {
      // Re-enable FK constraints
      db.exec("PRAGMA foreign_keys = ON");
    }

    return { mails: mailCount, folders: folderCount, mailboxes: mailboxCount };
  }

  /**
   * Resets ONE account's data — mail, folders, graph, audit history, Virtual Box inclusion
   * rules — without touching any other connected account. Used by the nav "reset" button,
   * which used to call resetAllData() and wipe every account at once; multi-tenancy means a
   * reset now has to be scoped the same way everything else on this surface is.
   *
   * Returns the mail ids that were deleted so the caller can also clear them from LanceDB
   * (SQLite has no knowledge of the vector index) and whether the active account pointer
   * needs clearing (the caller then falls back to the wizard on next launch/reload).
   */
  resetAccountData(mailboxId: string): { mailIds: string[]; mails: number; folders: number; wasActive: boolean } {
    const db = this.get();
    const mailIds = (db.prepare("SELECT id FROM mails WHERE mailbox_id = ?").all(mailboxId) as Array<{ id: string }>).map((r) => r.id);
    const folderCount = ((db.prepare("SELECT COUNT(*) AS n FROM folders WHERE mailbox_id = ?").get(mailboxId) as any)?.n ?? 0) as number;
    const wasActive = this.getPreference("active_account_id", null) === mailboxId;

    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM index_audit WHERE mailbox_id = ?").run(mailboxId);
      db.prepare("DELETE FROM scan_audit WHERE mailbox_id = ?").run(mailboxId);
      db.prepare("DELETE FROM mail_fields WHERE mailbox_id = ?").run(mailboxId);
      db.prepare("DELETE FROM action_log WHERE mailbox_id = ?").run(mailboxId);

      db.prepare("DELETE FROM mails WHERE mailbox_id = ?").run(mailboxId);
      db.prepare("DELETE FROM folders WHERE mailbox_id = ?").run(mailboxId);
      db.prepare("DELETE FROM mailboxes WHERE id = ?").run(mailboxId);
      this.deleteAllChatSessions(mailboxId);       // answers drawn from mail that was just deleted
      // The IMAP watermark for this account ("everything up to UID N is stored") is a
      // promise about mail that has just been deleted. Keeping it would make the next
      // scan ask the server only for UIDs after N — the account would come back with
      // one or two new mails instead of the whole mailbox. The watermark dies with
      // the mail it describes; the credential (and so the account) survives.
      db.prepare("DELETE FROM imap_sync_state WHERE account_id = ?").run(mailboxId);

      for (const key of ["index_inclusion_domains", "index_inclusion_senders", "index_inclusion_mail_ids", "selective_indexing_enabled", "index_paused", "index_paused_folders"]) {
        db.prepare("DELETE FROM preferences WHERE key = ?").run(`${key}:${mailboxId}`);
      }
      if (wasActive) db.prepare("DELETE FROM preferences WHERE key = ?").run("active_account_id");

      // The account is still connected, but its mail is gone — a "last synced" stamp
      // describing data that no longer exists would be a lie, and the account list would
      // show it as up to date. The connection status is kept: the credential still works.
      db.prepare("UPDATE imap_accounts SET last_synced_at = NULL WHERE id = ?").run(mailboxId);

      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }

    return { mailIds, mails: mailIds.length, folders: folderCount, wasActive };
  }

  /**
   * Apple Mail and Thunderbird accounts are no longer supported (InboxPie reads mail over IMAP only). Removes InboxPie's
   * own copy of them — the scanned metadata, read text and chats — once; the user's mail in those apps is untouched.
   */
  removeLocalMailboxes(): number {
    const local = (this.get().prepare("SELECT id FROM mailboxes WHERE mail_provider IN ('apple-mail', 'thunderbird')").all() as Array<{ id: string }>);
    for (const { id } of local) this.resetAccountData(id);
    if (local.length && this.getPreference("active_mail_provider", null) !== "imap") this.setPreference("active_mail_provider", "imap");
    return local.length;
  }

  /** Drop stored bodies that hold the mojibake of the old decoder, so they are read again. Returns how many. */
  forgetGarbledBodies(): number {
    const garbled = "body_text GLOB '*â€*' OR body_text GLOB '*Ã[¡-¿]*' OR body_text GLOB '*Â[ -¿]*'";
    const r = this.get().prepare(`UPDATE mails SET body_text = NULL, indexed_body = 'no' WHERE ${garbled}`).run() as any;
    return Number(r.changes) || 0;
  }

  /** The ids among `mailIds` that belong to this account — what a renderer-supplied id list is cut down to before it is acted on. */
  filterMailIdsToMailbox(mailboxId: string, mailIds: string[], opts: { receivedOnly?: boolean } = {}): string[] {
    const owned = new Set<string>();
    const db = this.get();
    for (let i = 0; i < mailIds.length; i += 500) {
      const chunk = mailIds.slice(i, i + 500);
      const rows = db.prepare(
        `SELECT id FROM mails m WHERE mailbox_id = ?${opts.receivedOnly ? ` AND ${RECEIVED_SQL}` : ""} AND id IN (${chunk.map(() => "?").join(",")})`
      ).all(mailboxId, ...chunk) as Array<{ id: string }>;
      for (const r of rows) owned.add(String(r.id));
    }
    return mailIds.filter((id) => owned.has(id));
  }

  logAction(mailboxId: string, a: { action: string; summary: string; count?: number; status?: "success" | "partial" | "failed"; error?: string | null; mailIds?: Array<string | number> }): void {
    this.get().prepare("INSERT INTO action_log(mailbox_id, action, summary, count, status, error, mail_ids) VALUES(?,?,?,?,?,?,?)")
      .run(mailboxId, a.action, a.summary, a.count ?? 0, a.status ?? "success", a.error ?? null, a.mailIds?.length ? JSON.stringify(a.mailIds.map(String)) : null);
  }

  /**
   * Everything done to one or more accounts, newest first: user actions (action_log), mail scans/syncs (scan_audit, one
   * row per folder) and index runs (index_audit). Each row names its account; `action_id` + `email_count` say an action
   * row can show its emails (getActionMails). Times are SQLite UTC ('YYYY-MM-DD HH:MM:SS').
   */
  getActivity(mailboxIds: string | string[], limit = 300): Array<{
    kind: "action" | "scan" | "index"; action: string; summary: string; count: number;
    status: string; error: string | null; at: string; finished_at: string | null;
    mailbox_id: string; account: string; action_id: number | null; email_count: number;
  }> {
    const ids = Array.isArray(mailboxIds) ? mailboxIds : [mailboxIds];
    if (!ids.length) return [];
    const inList = `(${ids.map(() => "?").join(",")})`;
    return this.get().prepare(`
      SELECT a.*, COALESCE(mb.name, a.mailbox_id) AS account FROM (
        SELECT 'action' AS kind, action, summary, count, status, error, created_at AS at, NULL AS finished_at, mailbox_id,
               id AS action_id, COALESCE(json_array_length(mail_ids), 0) AS email_count
          FROM action_log WHERE mailbox_id IN ${inList}
        UNION ALL
        SELECT 'scan', 'scan', COALESCE(f.name, '(folder removed)'), s.mail_count, s.status, s.error, s.started_at, s.completed_at,
               s.mailbox_id, NULL, 0
          FROM scan_audit s LEFT JOIN folders f ON f.id = s.folder_id WHERE s.mailbox_id IN ${inList}
        UNION ALL
        SELECT 'index', CASE WHEN retry_of IS NULL THEN 'index' ELSE 'index-retry' END, COALESCE(folders, ''),
               indexed_count, status, error, started_at, completed_at, mailbox_id, NULL, 0
          FROM index_audit WHERE mailbox_id IN ${inList}
      ) a LEFT JOIN mailboxes mb ON mb.id = a.mailbox_id
      ORDER BY a.at DESC LIMIT ?
    `).all(...ids, ...ids, ...ids, limit) as any[];
  }

  /** The emails one logged action touched, as they are stored now (current folder), or [] when it kept none. */
  getActionMails(actionId: number, mailboxIds: string[]): ReturnType<InboxPieDB["getSourceMails"]> {
    const r = this.get().prepare("SELECT mailbox_id, mail_ids FROM action_log WHERE id = ?").get(actionId) as { mailbox_id: string; mail_ids: string | null } | undefined;
    if (!r?.mail_ids || !mailboxIds.includes(r.mailbox_id)) return [];
    try { return this.getSourceMails(r.mailbox_id, (JSON.parse(r.mail_ids) as unknown[]).map(String)); } catch { return []; }
  }

  /**
   * One-time: one key per provider (ai_key_<p>, ai_model_<p>, ai_provider) becomes one row per model in ai_models, each
   * with its own key. The encrypted key is carried over as is; the active provider becomes the active model.
   */
  migrateAIModels(): void {
    if (this.getPreference("ai_models_v1", null) === "done") return;
    const db = this.get();
    const DEFAULTS: Record<string, string> = { openai: "gpt-4o-mini", anthropic: "claude-sonnet-4-6", google: "gemini-2.0-flash" };
    const active = this.getPreference("ai_provider", "ollama") ?? "ollama";
    let activeId = "ollama";
    for (const p of Object.keys(DEFAULTS)) {
      const key = this.getPreference(`ai_key_${p}`, null);
      if (!key) continue;
      const id = randomUUID();
      db.prepare("INSERT INTO ai_models(id, provider, model, api_key) VALUES(?,?,?,?)")
        .run(id, p, this.getPreference(`ai_model_${p}`, null) || DEFAULTS[p]!, key);
      if (active === p) activeId = id;
    }
    this.setPreference("ai_active_model", activeId);
    db.exec("DELETE FROM preferences WHERE key IN ('ai_provider','ai_key_openai','ai_key_anthropic','ai_key_google','ai_model_openai','ai_model_anthropic','ai_model_google')");
    this.setPreference("ai_models_v1", "done");
  }

  /** Per-account totals for the Accounts page: one pass over mails, one over folders. */
  getAccountStats(): Record<string, { emails: number; unread: number; size: number; folders: number }> {
    const db = this.get();
    const out: Record<string, { emails: number; unread: number; size: number; folders: number }> = {};
    for (const r of db.prepare(`
      SELECT mailbox_id AS id, COUNT(*) AS emails, SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread,
             COALESCE(SUM(size), 0) AS size
        FROM mails GROUP BY mailbox_id`).all() as any[]) {
      out[r.id] = { emails: Number(r.emails), unread: Number(r.unread), size: Number(r.size), folders: 0 };
    }
    for (const r of db.prepare("SELECT mailbox_id AS id, COUNT(*) AS n FROM folders GROUP BY mailbox_id").all() as any[]) {
      (out[r.id] ??= { emails: 0, unread: 0, size: 0, folders: 0 }).folders = Number(r.n);
    }
    return out;
  }

  // ── Cloud models (global) ───────────────────────────────────────────────────

  listAIModels(): AIModelRow[] {
    return (this.get().prepare("SELECT id, provider, model, base_url, api_key, options FROM ai_models ORDER BY created_at, id").all() as any[]).map(aiModelRow);
  }

  getAIModel(id: string): AIModelRow | null {
    const r = this.get().prepare("SELECT id, provider, model, base_url, api_key, options FROM ai_models WHERE id = ?").get(id);
    return r ? aiModelRow(r) : null;
  }

  /** `apiKey` is already encrypted; `options` are the probed request parameters. */
  saveAIModel(m: { id: string; provider: string; model: string; baseUrl?: string | null; apiKey: string; options?: Record<string, unknown> | null }): void {
    this.get().prepare(
      "INSERT INTO ai_models(id, provider, model, base_url, api_key, options) VALUES(?,?,?,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, model = excluded.model, base_url = excluded.base_url, " +
      "api_key = excluded.api_key, options = excluded.options",
    ).run(m.id, m.provider, m.model, m.baseUrl || null, m.apiKey, m.options ? JSON.stringify(m.options) : null);
  }

  /** Remove a model; if it was the active one, Ollama becomes active. */
  deleteAIModel(id: string): void {
    this.get().prepare("DELETE FROM ai_models WHERE id = ?").run(id);
    if (this.getPreference("ai_active_model", "ollama") === id) this.setPreference("ai_active_model", "ollama");
  }

  saveBodyTexts(records: Array<{ id: string; body_text: string }>): void {
    const db   = this.get();
    const stmt = db.prepare("UPDATE mails SET body_text = ? WHERE id = ?");
    db.exec("BEGIN");
    try {
      for (const r of records) {
        if (r.body_text) stmt.run(r.body_text, r.id);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  // ── Reply status (analytics/replies.ts) ───────────────────────────────────────

  /** Every conversation-relevant mail of the account — received and sent, not Trash/Junk/Drafts — for linking replies. */
  getReplyLinkRows(mailboxId: string): ReplyLinkRow[] {
    return (this.get().prepare(`
      SELECT id, sender, sender_name, subject, created_at, in_reply_to, folder_type FROM mails
      WHERE mailbox_id = ? AND COALESCE(folder_type, '') NOT IN ('trash', 'junk', 'drafts')
    `).all(mailboxId) as any[]).map((r) => ({
      id: String(r.id), sender: String(r.sender ?? ""), senderName: String(r.sender_name ?? ""), subject: String(r.subject ?? ""),
      time: Date.parse(String(r.created_at ?? "")) || 0, inReplyTo: String(r.in_reply_to ?? ""), sent: r.folder_type === "sent",
    }));
  }

  // ── Folders the user took out of InboxPie (a sync reads every other folder) ─────

  getExcludedFolders(mailboxId: string): string[] {
    try { const v = JSON.parse(this.getPreference(`excluded_folders:${mailboxId}`, "[]") ?? "[]"); return Array.isArray(v) ? v.map(String) : []; }
    catch { return []; }
  }

  setExcludedFolders(mailboxId: string, paths: string[]): void {
    this.setPreference(`excluded_folders:${mailboxId}`, JSON.stringify([...new Set(paths.map(String))]));
  }

  // ── Content download (every body, in the background) ─────────────────────────

  /** Mail of one account whose body isn't stored yet — Deep search mail first, then newest first. Trash and Junk skipped, failed ones not retried. */
  /**
   * The next emails whose text to download, in the order that serves questions best: what the user added to Deep
   * search, then ordinary mail (people, receipts, bills — no mailing-list header) newest first, then mailing-list mail.
   * Mailing-list mail from a sender that floods the account (NOISY_LIST_SENDER_PER_30D, e.g. automated notifications)
   * is never downloaded unless the user added it — its sender and subject stay searchable.
   */
  getMailsMissingBody(mailboxId: string, limit = 200): string[] {
    return (this.get().prepare(`
      WITH noisy AS (${NOISY_LIST_SENDERS_SQL})
      SELECT id FROM mails
      WHERE mailbox_id = ? AND body_text IS NULL AND body_status IS NULL AND identifier_id IS NOT NULL
        AND COALESCE(folder_type, '') NOT IN ('trash', 'junk')
        AND NOT (${NOISY_MAIL_SQL})
      ORDER BY include_for_index = 'yes' DESC, COALESCE(list_mail, 0) = 1, created_at DESC LIMIT ?
    `).all(mailboxId, mailboxId, limit) as Array<{ id: string }>).map((r) => r.id);
  }

  markBodiesFailed(mailboxId: string, ids: string[]): void {
    const db = this.get();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      db.prepare(`UPDATE mails SET body_status = 'failed' WHERE mailbox_id = ? AND id IN (${chunk.map(() => "?").join(",")})`).run(mailboxId, ...chunk);
    }
  }

  /** How much of one account's mail text is stored locally (Trash and Junk not counted). */
  /** `skipped`: automated mailing-list mail whose text is deliberately not downloaded (getMailsMissingBody). */
  getContentStats(mailboxId: string): { total: number; stored: number; failed: number; skipped: number; bytes: number } {
    const r = this.get().prepare(`
      WITH noisy AS (${NOISY_LIST_SENDERS_SQL})
      SELECT COUNT(*) AS total, SUM(body_text IS NOT NULL) AS stored, SUM(body_status = 'failed') AS failed,
             SUM(body_text IS NULL AND body_status IS NULL AND (${NOISY_MAIL_SQL})) AS skipped,
             COALESCE(SUM(LENGTH(body_text)), 0) AS bytes
      FROM mails WHERE mailbox_id = ? AND COALESCE(folder_type, '') NOT IN ('trash', 'junk')
    `).get(mailboxId, mailboxId) as any;
    return { total: r?.total ?? 0, stored: r?.stored ?? 0, failed: r?.failed ?? 0, skipped: r?.skipped ?? 0, bytes: r?.bytes ?? 0 };
  }

  // ── Deep search: the mail a user picked for vector indexing ──────────────────
  // Restored from the Virtual Box inclusion rules. Every mail-flag UPDATE is scoped with `WHERE mailbox_id = ?` so one
  // account's picks can never touch another account's mail.

  getInclusionRules(mailboxId: string): { domains: string[]; senders: string[]; mailIds: string[] } {
    const parse = (key: string): string[] => {
      try { const v = JSON.parse(this.getPreference(key, "[]") ?? "[]"); return Array.isArray(v) ? v.map(String) : []; }
      catch { return []; }
    };
    return {
      domains: parse(`index_inclusion_domains:${mailboxId}`),
      senders: parse(`index_inclusion_senders:${mailboxId}`),
      mailIds: parse(`index_inclusion_mail_ids:${mailboxId}`),
    };
  }

  addInclusionDomain(mailboxId: string, domain: string): void {
    const rules = this.getInclusionRules(mailboxId);
    if (!rules.domains.includes(domain)) rules.domains.push(domain);
    this.setPreference(`index_inclusion_domains:${mailboxId}`, JSON.stringify(rules.domains));
    this.get().prepare(
      "UPDATE mails SET include_for_index='yes' WHERE mailbox_id = ? AND LOWER(domain)=LOWER(?)"
    ).run(mailboxId, domain);
  }

  removeInclusionDomain(mailboxId: string, domain: string): void {
    const rules = this.getInclusionRules(mailboxId);
    rules.domains = rules.domains.filter((d) => d !== domain);
    this.setPreference(`index_inclusion_domains:${mailboxId}`, JSON.stringify(rules.domains));
    this.syncInclusionFlags(mailboxId);
  }

  addInclusionSender(mailboxId: string, sender: string): void {
    const rules = this.getInclusionRules(mailboxId);
    if (!rules.senders.includes(sender)) rules.senders.push(sender);
    this.setPreference(`index_inclusion_senders:${mailboxId}`, JSON.stringify(rules.senders));
    this.get().prepare(
      "UPDATE mails SET include_for_index='yes' WHERE mailbox_id = ? AND LOWER(sender)=LOWER(?)"
    ).run(mailboxId, sender);
  }

  removeInclusionSender(mailboxId: string, sender: string): void {
    const rules = this.getInclusionRules(mailboxId);
    rules.senders = rules.senders.filter((s) => s !== sender);
    this.setPreference(`index_inclusion_senders:${mailboxId}`, JSON.stringify(rules.senders));
    this.syncInclusionFlags(mailboxId);
  }

  addInclusionMails(mailboxId: string, mailIds: string[]): void {
    if (!mailIds.length) return;
    const rules = this.getInclusionRules(mailboxId);
    const existing = new Set(rules.mailIds);
    for (const id of mailIds) existing.add(id);
    rules.mailIds = [...existing];
    this.setPreference(`index_inclusion_mail_ids:${mailboxId}`, JSON.stringify(rules.mailIds));
    this.setInclusionFlag(mailboxId, mailIds, "yes");
  }

  /** SQLite refuses more than 32,766 `?` in one statement — a "select all" in Browse is 50,000+ ids. */
  private setInclusionFlag(mailboxId: string, mailIds: string[], flag: "yes" | "no"): void {
    const db = this.get();
    for (let i = 0; i < mailIds.length; i += 500) {
      const chunk = mailIds.slice(i, i + 500);
      db.prepare(
        `UPDATE mails SET include_for_index='${flag}' WHERE mailbox_id = ? AND id IN (${chunk.map(() => "?").join(",")})`
      ).run(mailboxId, ...chunk);
    }
  }

  removeInclusionMails(mailboxId: string, mailIds: string[]): void {
    if (!mailIds.length) return;
    const rules = this.getInclusionRules(mailboxId);
    const removeSet = new Set(mailIds);
    rules.mailIds = rules.mailIds.filter((id) => !removeSet.has(id));
    this.setPreference(`index_inclusion_mail_ids:${mailboxId}`, JSON.stringify(rules.mailIds));
    this.setInclusionFlag(mailboxId, mailIds, "no");
    // Re-apply domain/sender rules in case any removed mail still matches a rule
    this.syncInclusionFlags(mailboxId);
  }

  clearAllInclusions(mailboxId: string): void {
    for (const k of ["index_inclusion_domains", "index_inclusion_senders", "index_inclusion_mail_ids"]) this.setPreference(`${k}:${mailboxId}`, "[]");
    this.syncInclusionFlags(mailboxId);
  }

  /** Re-applies the rules to the mail table — run after a sync so sender and domain rules pick up new mail. */
  syncInclusionFlags(mailboxId: string): void {
    const db = this.get();
    const rules = this.getInclusionRules(mailboxId);
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE mails SET include_for_index='no' WHERE mailbox_id = ?").run(mailboxId);
      for (const d of rules.domains) {
        db.prepare("UPDATE mails SET include_for_index='yes' WHERE mailbox_id = ? AND LOWER(domain)=LOWER(?)").run(mailboxId, d);
      }
      for (const s of rules.senders) {
        db.prepare("UPDATE mails SET include_for_index='yes' WHERE mailbox_id = ? AND LOWER(sender)=LOWER(?)").run(mailboxId, s);
      }
      this.setInclusionFlag(mailboxId, rules.mailIds, "yes");
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  /**
   * Picked mail that still needs (re-)embedding: never embedded, or embedded from metadata before its body arrived.
   * Shaped for indexer.buildVectorIndex (`body` is read in "content" mode).
   */
  getDeepSearchMails(mailboxId: string, limit = 200): Array<Record<string, unknown>> {
    return this.get().prepare(`
      SELECT m.id, m.subject, m.sender AS senderEmail, m.sender_name AS senderName, m.domain, m.size,
             m.created_at AS date, m.indexed_meta, m.body_text AS body, f.name AS folder
      FROM mails m JOIN folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ? AND m.include_for_index = 'yes'
        AND (m.indexed_meta = 'no' OR (m.body_text IS NOT NULL AND m.indexed_body = 'no'))
      ORDER BY m.created_at DESC LIMIT ?
    `).all(mailboxId, limit) as any[];
  }

  /** Mail that has vectors but was taken out of Deep search — its vectors must go. */
  getRemovedDeepSearchIds(mailboxId: string): string[] {
    return (this.get().prepare("SELECT id FROM mails WHERE mailbox_id = ? AND include_for_index = 'no' AND indexed_meta = 'yes'")
      .all(mailboxId) as Array<{ id: string }>).map((r) => r.id);
  }

  /**
   * Mark a batch of mails as vector-indexed.
   * Mode 'metadata' sets indexed_meta=yes; mode 'content' sets both indexed_meta and indexed_body.
   */
  markMailsVectorIndexed(ids: string[], mode: "metadata" | "content"): void {
    const db = this.get();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      db.prepare(
        `UPDATE mails SET indexed_meta='yes'${mode === "content" ? ", indexed_body='yes'" : ""}, updated_at=datetime('now') WHERE id IN (${placeholders})`
      ).run(...chunk);
    }
  }

  /** Forget that mail has vectors (after its vectors were deleted). No ids = the whole account. */
  clearVectorFlags(mailboxId: string, ids?: string[]): void {
    const db = this.get();
    if (!ids) { db.prepare("UPDATE mails SET indexed_meta='no', indexed_body='no' WHERE mailbox_id = ?").run(mailboxId); return; }
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      db.prepare(`UPDATE mails SET indexed_meta='no', indexed_body='no' WHERE mailbox_id = ? AND id IN (${chunk.map(() => "?").join(",")})`).run(mailboxId, ...chunk);
    }
  }

  /** The account's Deep search mail, split by whether it has vectors yet — the page marks its emails from this. */
  getDeepSearchIds(mailboxId: string): { queued: string[]; indexed: string[] } {
    const rows = this.get().prepare("SELECT id, indexed_meta FROM mails WHERE mailbox_id = ? AND include_for_index = 'yes'").all(mailboxId) as Array<{ id: string; indexed_meta: string }>;
    return { queued: rows.filter((r) => r.indexed_meta !== "yes").map((r) => r.id), indexed: rows.filter((r) => r.indexed_meta === "yes").map((r) => r.id) };
  }

  /** Deep search mail that has vectors — the scope a meaning search may return. */
  getDeepSearchIndexedIds(mailboxId: string): string[] {
    return (this.get().prepare("SELECT id FROM mails WHERE mailbox_id = ? AND include_for_index = 'yes' AND indexed_meta = 'yes'")
      .all(mailboxId) as Array<{ id: string }>).map((r) => r.id);
  }

  getDeepSearchStats(mailboxId: string): { marked: number; indexed: number; withBody: number } {
    const r = this.get().prepare(`
      SELECT SUM(include_for_index = 'yes') AS marked,
             SUM(include_for_index = 'yes' AND indexed_meta = 'yes') AS indexed,
             SUM(include_for_index = 'yes' AND indexed_body = 'yes') AS withBody
      FROM mails WHERE mailbox_id = ?
    `).get(mailboxId) as any;
    return { marked: r?.marked ?? 0, indexed: r?.indexed ?? 0, withBody: r?.withBody ?? 0 };
  }

  /**
   * Received mail of one account as plain facts for the analytics (src/main/analytics): no Trash, Junk, Sent or Drafts
   * — mail already thrown away or written by the user is not inbox activity. Optionally one time window (ms).
   */
  getMailFacts(mailboxId: string, opts: { fromMs?: number; toMs?: number; senders?: string[] } = {}): MailFact[] {
    const where = ["m.mailbox_id = ?", RECEIVED_SQL];
    const args: Array<string | number> = [mailboxId];
    if (opts.fromMs != null) { where.push("m.created_at >= ?"); args.push(new Date(opts.fromMs).toISOString()); }
    if (opts.toMs != null) { where.push("m.created_at < ?"); args.push(new Date(opts.toMs).toISOString()); }
    if (opts.senders) {
      if (!opts.senders.length) return [];
      where.push(`lower(m.sender) IN (${opts.senders.map(() => "?").join(",")})`);
      args.push(...opts.senders.map((x) => x.toLowerCase()));
    }
    return (this.get().prepare(
      `SELECT m.id, m.sender, m.sender_name, m.domain, m.subject, m.created_at, m.is_read, m.size, m.list_mail, m.addressed
       FROM mails m WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC`,
    ).all(...args) as any[]).map((r) => ({
      id: String(r.id), senderEmail: String(r.sender ?? "").toLowerCase(), senderName: String(r.sender_name ?? ""),
      domain: String(r.domain ?? ""), subject: String(r.subject ?? ""), time: Date.parse(String(r.created_at ?? "")) || 0,
      read: !!r.is_read, size: Number(r.size ?? 0), listMail: r.list_mail == null ? null : !!r.list_mail,
      addressed: (r.addressed ?? null) as MailFact["addressed"],
    }));
  }

  /** When each sender of one account first mailed (ms), over its whole received history. */
  getFirstSeen(mailboxId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.get().prepare(
      `SELECT lower(sender) AS s, MIN(created_at) AS t FROM mails
       WHERE mailbox_id = ? AND COALESCE(folder_type, '') NOT IN ('trash', 'junk', 'sent', 'drafts') GROUP BY lower(sender)`,
    ).all(mailboxId) as any[]) out[String(r.s)] = Date.parse(String(r.t)) || 0;
    return out;
  }

  /** One account's JSON preference (priority senders, the DailyPie list), or `fallback`. */
  getAccountJson<T>(mailboxId: string, key: string, fallback: T): T {
    try { return JSON.parse(this.getPreference(`${key}:${mailboxId}`, null) ?? "") as T; } catch { return fallback; }
  }

  setAccountJson(mailboxId: string, key: string, value: unknown): void {
    this.setPreference(`${key}:${mailboxId}`, JSON.stringify(value));
  }

  /** Every mail id of one account — the "All mail" AgentChat scope. */
  getMailboxMailIds(mailboxId: string): string[] {
    return (this.get().prepare("SELECT id FROM mails WHERE mailbox_id = ?").all(mailboxId) as Array<{ id: string }>)
      .map((r) => String(r.id));
  }

  /**
   * Mail of one account whose subject / sender name / address / domain contains ANY of `terms` (prefix match),
   * best first. Metadata only — no body, no vectors. Each term is quoted, so text from a model or a user can never
   * become FTS syntax (NEAR, column filters, a stray quote). Falls back to LIKE where FTS5 is unavailable.
   */
  searchMailsMeta(
    mailboxId: string,
    terms: string[],
    opts: { yearFrom?: number; yearTo?: number; domain?: string; limit?: number } = {},
  ): string[] {
    const clean = [...new Set(terms.map((t) => String(t ?? "").replace(/\s+/g, " ").trim()).filter((t) => t.length >= 2))].slice(0, 20);
    if (!clean.length) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 20_000, 50_000));
    const where = ["m.mailbox_id = ?", RECEIVED_SQL];
    const args: Array<string | number> = [mailboxId];
    if (opts.yearFrom) { where.push("m.created_at >= ?"); args.push(`${opts.yearFrom}`); }
    if (opts.yearTo) { where.push("m.created_at < ?"); args.push(`${opts.yearTo + 1}`); }
    if (opts.domain) { where.push("lower(m.domain) = lower(?)"); args.push(opts.domain); }
    const db = this.get();
    if (this.hasFts) {
      try {
        const match = clean.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
        return (db.prepare(
          `SELECT m.id FROM mails_fts f JOIN mails m ON m.rowid = f.rowid
           WHERE mails_fts MATCH ? AND ${where.join(" AND ")} ORDER BY bm25(mails_fts) LIMIT ?`,
        ).all(match, ...args, limit) as Array<{ id: string }>).map((r) => String(r.id));
      } catch (e) { console.warn("[inboxpie-db] FTS search failed — using LIKE:", (e as Error).message); }
    }
    const likes = clean.map((t) => `%${t.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    const anyTerm = likes.map(() =>
      "(lower(m.subject) LIKE ? ESCAPE '\\' OR lower(m.sender_name) LIKE ? ESCAPE '\\' OR lower(m.sender) LIKE ? ESCAPE '\\' OR lower(m.domain) LIKE ? ESCAPE '\\')",
    ).join(" OR ");
    return (db.prepare(
      `SELECT m.id FROM mails m WHERE ${where.join(" AND ")} AND (${anyTerm}) ORDER BY m.created_at DESC LIMIT ?`,
    ).all(...args, ...likes.flatMap((l) => [l, l, l, l]), limit) as Array<{ id: string }>).map((r) => String(r.id));
  }

  /**
   * Mail of one account whose STORED body (read for an earlier question) contains any
   * of `terms`, newest first. Finds the kind of email a value lives in when only the body names it ("Northgate" inside a
   * "KESTag transaction alert").
   */
  searchStoredBodies(mailboxId: string, terms: string[], opts: { yearFrom?: number; yearTo?: number; limit?: number } = {}): string[] {
    const clean = [...new Set(terms.map((t) => String(t ?? "").replace(/\s+/g, " ").trim().toLowerCase()).filter((t) => t.length >= 3))].slice(0, 20);
    if (!clean.length) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 2000, 20_000));
    const where = ["m.mailbox_id = ?", RECEIVED_SQL];
    const args: Array<string | number> = [mailboxId];
    if (opts.yearFrom) { where.push("m.created_at >= ?"); args.push(`${opts.yearFrom}`); }
    if (opts.yearTo) { where.push("m.created_at < ?"); args.push(`${opts.yearTo + 1}`); }
    const db = this.get();
    if (this.hasBodyFts) {
      try {
        const match = clean.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" OR ");
        const hits = (db.prepare(
          `SELECT m.id FROM mails_body_fts f JOIN mails m ON m.rowid = f.rowid
           WHERE mails_body_fts MATCH ? AND ${where.join(" AND ")} ORDER BY m.created_at DESC LIMIT ?`,
        ).all(match, ...args, limit) as Array<{ id: string }>).map((r) => String(r.id));
        // Words match whole tokens or their start; a name run into others ("TollPlazaNorthgate") only a substring scan finds.
        if (hits.length) return hits;
      } catch (e) { console.warn("[inboxpie-db] body FTS search failed — using LIKE:", (e as Error).message); }
    }
    const likes = clean.map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    return (db.prepare(
      `SELECT m.id FROM mails m WHERE ${where.join(" AND ")} AND m.body_text IS NOT NULL AND (${likes.map(() => "lower(m.body_text) LIKE ? ESCAPE '\\'").join(" OR ")})
       ORDER BY m.created_at DESC LIMIT ?`,
    ).all(...args, ...likes, limit) as Array<{ id: string }>).map((r) => String(r.id));
  }

  /** Every mail of one account from these exact senders (with sender + subject, to regroup by kind), newest first. */
  getMailsFromSenders(mailboxId: string, senders: string[], opts: { yearFrom?: number; yearTo?: number } = {}): Array<{ id: string; sender: string; subject: string }> {
    const out: Array<{ id: string; sender: string; subject: string }> = [];
    const db = this.get();
    for (let i = 0; i < senders.length; i += 200) {
      const chunk = senders.slice(i, i + 200);
      const where = ["mailbox_id = ?", `sender IN (${chunk.map(() => "?").join(",")})`];
      const args: Array<string | number> = [mailboxId, ...chunk];
      if (opts.yearFrom) { where.push("created_at >= ?"); args.push(`${opts.yearFrom}`); }
      if (opts.yearTo) { where.push("created_at < ?"); args.push(`${opts.yearTo + 1}`); }
      for (const r of db.prepare(`SELECT id, sender, subject FROM mails WHERE ${where.join(" AND ")} ORDER BY created_at DESC`).all(...args) as any[]) {
        out.push({ id: String(r.id), sender: String(r.sender ?? ""), subject: String(r.subject ?? "") });
      }
    }
    return out;
  }

  /** Top senders or domains of one account by email count, optionally only since/until a year. */
  getTopForMailbox(mailboxId: string, by: "sender" | "domain", opts: { yearFrom?: number; yearTo?: number; limit?: number } = {}): Array<{ name: string; count: number; size: number }> {
    const col = by === "domain" ? "domain" : "sender";
    const where = [`mailbox_id = ?`, `${col} IS NOT NULL`, `${col} != ''`];
    const args: Array<string | number> = [mailboxId];
    if (opts.yearFrom) { where.push("created_at >= ?"); args.push(`${opts.yearFrom}`); }
    if (opts.yearTo) { where.push("created_at < ?"); args.push(`${opts.yearTo + 1}`); }
    return (this.get().prepare(
      `SELECT ${col} AS name, COUNT(*) AS count, COALESCE(SUM(size), 0) AS size FROM mails WHERE ${where.join(" AND ")}
       GROUP BY ${col} ORDER BY count DESC LIMIT ?`,
    ).all(...args, Math.max(1, Math.min(opts.limit ?? 20, 200))) as any[]).map((r) => ({ name: String(r.name), count: Number(r.count), size: Number(r.size) }));
  }

  /** The first `chars` characters of each of these mails' stored body — only mails that have one. */
  getStoredBodyPreviews(mailIds: string[], chars = 4000): Map<string, string> {
    const out = new Map<string, string>();
    const db = this.get();
    for (let i = 0; i < mailIds.length; i += 500) {
      const chunk = mailIds.slice(i, i + 500);
      const rows = db.prepare(
        `SELECT id, substr(body_text, 1, ?) AS preview FROM mails WHERE body_text IS NOT NULL AND body_text != '' AND id IN (${chunk.map(() => "?").join(",")})`,
      ).all(chars, ...chunk) as Array<{ id: string; preview: string }>;
      for (const r of rows) out.set(String(r.id), r.preview);
    }
    return out;
  }

  /** Stored body of one mail in this account: null = not read yet, undefined = no such mail. */
  getMailBodyText(mailboxId: string, id: string): string | null | undefined {
    const row = this.get().prepare("SELECT body_text FROM mails WHERE mailbox_id = ? AND id = ?").get(mailboxId, id) as { body_text: string | null } | undefined;
    return row ? row.body_text : undefined;
  }

  /** Sender, subject and date for these mails, in the order given. Unknown ids are simply absent. */
  getMailHeaders(mailIds: string[]): Array<{ id: string; sender: string; subject: string; date: string }> {
    if (!mailIds.length) return [];
    const db = this.get();
    const byId = new Map<string, { id: string; sender: string; subject: string; date: string }>();
    for (let i = 0; i < mailIds.length; i += 500) {
      const chunk = mailIds.slice(i, i + 500);
      const rows = db.prepare(`SELECT id, sender, subject, created_at FROM mails WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as any[];
      for (const r of rows) byId.set(String(r.id), { id: String(r.id), sender: String(r.sender ?? ""), subject: String(r.subject ?? ""), date: String(r.created_at ?? "") });
    }
    return mailIds.map((id) => byId.get(id)).filter((h): h is NonNullable<typeof h> => !!h);
  }

  /**
   * The email's own actual date (mails.created_at, an ISO 8601 string — the real message
   * date from the mail source, not a DB insertion timestamp; see insertMails()). Used by
   * deep-aggregate's year filter and to bucket a DATE dimension by the mail's own date.
   */
  /** What the "View sources" list shows for each email: metadata only, and only mail of this account. */
  getSourceMails(mailboxId: string, ids: string[]): Array<{
    id: string; subject: string; sender: string; senderName: string; domain: string; date: string; folder: string; size: number; read: boolean;
  }> {
    const db = this.get();
    const out: ReturnType<InboxPieDB["getSourceMails"]> = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = db.prepare(`
        SELECT m.id, m.subject, m.sender, m.sender_name, m.domain, m.created_at, m.size, m.is_read, f.name AS folder
        FROM mails m LEFT JOIN folders f ON f.id = m.folder_id
        WHERE m.mailbox_id = ? AND m.id IN (${chunk.map(() => "?").join(",")})
      `).all(mailboxId, ...chunk) as any[];
      for (const r of rows) out.push({
        id: String(r.id), subject: String(r.subject ?? ""), sender: String(r.sender ?? ""), senderName: String(r.sender_name ?? ""),
        domain: String(r.domain ?? ""), date: String(r.created_at ?? ""), folder: String(r.folder ?? ""), size: Number(r.size ?? 0), read: !!r.is_read,
      });
    }
    return out;
  }

  getMailDates(mailIds: string[]): Record<string, string> {
    if (!mailIds.length) return {};
    const db = this.get();
    const ph = mailIds.map(() => "?").join(",");
    const rows = db.prepare(`SELECT id, created_at FROM mails WHERE id IN (${ph})`).all(...mailIds) as any[];
    const out: Record<string, string> = {};
    for (const r of rows) out[String(r.id)] = String(r.created_at);
    return out;
  }

  /** Values already pulled out for `field` — a mail missing from the map has never been looked at; "" = it has none. */
  getMailFields(mailboxId: string, mailIds: string[], field: string): Map<string, string> {
    const out = new Map<string, string>();
    const db = this.get();
    for (let i = 0; i < mailIds.length; i += 500) {
      const chunk = mailIds.slice(i, i + 500);
      const rows = db.prepare(
        `SELECT mail_id, value FROM mail_fields WHERE mailbox_id = ? AND field = ? AND mail_id IN (${chunk.map(() => "?").join(",")})`,
      ).all(mailboxId, field, ...chunk) as Array<{ mail_id: string; value: string }>;
      for (const r of rows) out.set(String(r.mail_id), r.value);
    }
    return out;
  }

  saveMailFields(mailboxId: string, rows: Array<{ mailId: string; field: string; value: string; source: "llm" }>): void {
    if (!rows.length) return;
    const db = this.get();
    const stmt = db.prepare("INSERT OR REPLACE INTO mail_fields(mailbox_id, mail_id, field, value, source) VALUES(?,?,?,?,?)");
    db.exec("BEGIN");
    try {
      for (const r of rows) stmt.run(mailboxId, r.mailId, r.field, r.value, r.source);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  /** Fields this account has values for, with how many mails have one — shown to the planner so it names a real field. */
  getKnownFields(mailboxId: string): Array<{ field: string; mails: number }> {
    return (this.get().prepare(
      "SELECT field, COUNT(*) AS mails FROM mail_fields WHERE mailbox_id = ? AND value != '' GROUP BY field ORDER BY mails DESC LIMIT 30",
    ).all(mailboxId) as any[]).map((r) => ({ field: String(r.field), mails: Number(r.mails) }));
  }

  // ── Provider & Identifier Tracking (Phase 2: Multi-provider content fetching) ──

  /**
   * Get provider and identifier_id for a single mail.
   * Returns null if mail not found.
   */
  getMailProviderInfo(mailId: string): { provider: string; identifier_id: string | null } | null {
    const row = this.get().prepare(
      "SELECT provider, identifier_id FROM mails WHERE id = ?"
    ).get(mailId) as any;
    if (!row) return null;
    return {
      provider: row.provider || "imap",
      identifier_id: row.identifier_id || null,
    };
  }

  /**
   * Get provider and identifier_id for multiple mails.
   * Returns a map of mailId → {provider, identifier_id}.
   */
  getMailsProviderInfo(mailIds: string[]): Record<string, { provider: string; identifier_id: string | null }> {
    if (!mailIds.length) return {};
    const db = this.get();
    const ph = mailIds.map(() => "?").join(",");
    const rows = db.prepare(`
      SELECT m.id, m.provider, m.identifier_id FROM mails m WHERE m.id IN (${ph})
    `).all(...mailIds) as any[];

    const result: Record<string, { provider: string; identifier_id: string | null }> = {};
    for (const row of rows) {
      result[row.id] = { provider: row.provider || "imap", identifier_id: row.identifier_id || null };
    }
    return result;
  }

  /**
   * Update provider and identifier_id for a mail.
   * Used after scanning to store the provider-native ID for deferred content fetching.
   */
  setMailProviderInfo(mailId: string, provider: string, identifier_id: string | null): void {
    this.get().prepare(
      "UPDATE mails SET provider = ?, identifier_id = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(provider, identifier_id, mailId);
  }

  /**
   * Bulk update provider and identifier_id for multiple mails.
   * Each entry is {mailId, provider, identifier_id}.
   */
  setMailsProviderInfo(entries: Array<{ mailId: string; provider: string; identifier_id: string | null }>): void {
    if (!entries.length) return;
    const db = this.get();
    const stmt = db.prepare(
      "UPDATE mails SET provider = ?, identifier_id = ?, updated_at = datetime('now') WHERE id = ?"
    );
    db.exec("BEGIN");
    try {
      for (const e of entries) {
        stmt.run(e.provider, e.identifier_id, e.mailId);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  // ── IMAP accounts & sync state ───────────────────────────────────────────────
  //
  // `imap_accounts.id` is the same value as `mailboxes.id` (the `im_...` prefixed
  // account id), so an IMAP account joins to its scanned mail without a second key.
  // `password_enc` is safeStorage ciphertext and must never be handed to the renderer —
  // getImapAccounts() deliberately does not select it.

  /** Connected IMAP accounts, without credentials. Safe to return over IPC. */
  getImapAccounts(): ImapAccountRow[] {
    return this.get().prepare(`
      SELECT id, email, host, port, secure, provider_id, display_name,
             auth_type, oauth_account_id, created_at, last_synced_at,
             sync_status, last_error, status_checked_at
      FROM imap_accounts ORDER BY created_at ASC
    `).all().map((r: any) => ({
      id: String(r.id),
      email: String(r.email),
      host: String(r.host),
      port: Number(r.port),
      secure: Number(r.secure) === 1,
      providerId: r.provider_id ? String(r.provider_id) : null,
      displayName: r.display_name ? String(r.display_name) : null,
      authType: (r.auth_type === "oauth_microsoft" ? "oauth_microsoft" : "password") as ImapAccountRow["authType"],
      oauthAccountId: r.oauth_account_id ? String(r.oauth_account_id) : null,
      createdAt: r.created_at ? String(r.created_at) : null,
      lastSyncedAt: r.last_synced_at ? String(r.last_synced_at) : null,
      syncStatus: (r.sync_status === "ok" || r.sync_status === "auth_required" || r.sync_status === "error")
        ? (r.sync_status as ImapSyncStatus)
        : "unknown",
      lastError: r.last_error ? String(r.last_error) : null,
      statusCheckedAt: r.status_checked_at ? String(r.status_checked_at) : null,
    })) as ImapAccountRow[];
  }

  getImapAccount(id: string): ImapAccountRow | null {
    return this.getImapAccounts().find((a) => a.id === id) ?? null;
  }

  /** Insert or update an account. Pass passwordEnc only when it changed. */
  upsertImapAccount(a: Partial<ImapAccountRow> & Pick<ImapAccountRow, "id" | "email" | "host" | "port" | "secure"> & { passwordEnc?: string }): void {
    const db = this.get();
    db.prepare(`
      INSERT INTO imap_accounts
        (id, email, host, port, secure, provider_id, display_name, password_enc, auth_type, oauth_account_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        email            = excluded.email,
        host             = excluded.host,
        port             = excluded.port,
        secure           = excluded.secure,
        provider_id      = excluded.provider_id,
        display_name     = excluded.display_name,
        password_enc     = COALESCE(excluded.password_enc, imap_accounts.password_enc),
        auth_type        = excluded.auth_type,
        oauth_account_id = excluded.oauth_account_id
    `).run(
      a.id, a.email, a.host, a.port, a.secure ? 1 : 0,
      a.providerId ?? null, a.displayName ?? null, a.passwordEnc ?? null,
      a.authType ?? "password", a.oauthAccountId ?? null,
    );
  }

  /** The stored ciphertext. Main process only — never return this over IPC. */
  getImapPasswordEnc(id: string): string | null {
    const row = this.get().prepare("SELECT password_enc FROM imap_accounts WHERE id = ?").get(id) as any;
    return row?.password_enc ? String(row.password_enc) : null;
  }

  /**
   * Forget an account completely: the credential, the sync watermarks, and every
   * scanned mail/folder belonging to it (the mailboxes row cascades to folders → mails).
   * Removing an account must not leave its mail behind in the analytics views.
   */
  deleteImapAccount(id: string): void {
    const db = this.get();
    db.exec("BEGIN");
    try {
      db.prepare("DELETE FROM imap_sync_state WHERE account_id = ?").run(id);
      db.prepare("DELETE FROM imap_accounts   WHERE id = ?").run(id);
      db.prepare("DELETE FROM mailboxes       WHERE id = ?").run(id);
      this.deleteAccountSetup(id);
      this.deleteAllChatSessions(id);
      db.prepare("DELETE FROM mail_fields WHERE mailbox_id = ?").run(id);
      db.prepare("DELETE FROM action_log WHERE mailbox_id = ?").run(id);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  touchImapAccountSynced(id: string): void {
    // A completed scan proves the account is reachable, so it also clears any earlier failure.
    this.get().prepare(`
      UPDATE imap_accounts
      SET last_synced_at = datetime('now'), sync_status = 'ok', last_error = NULL,
          status_checked_at = datetime('now')
      WHERE id = ?
    `).run(id);
  }

  /**
   * Record how the last contact with an account's server went.
   *
   * `error` is a short, human-readable message — never a credential — and is cleared by the
   * next successful contact. Written wherever the app actually talks to the server, so the
   * status always describes the last real contact rather than a guess.
   *
   * A contact that leaves the status unchanged writes nothing: body fetches open one
   * connection per message, and the row only needs to change when the state actually changes.
   */
  setImapAccountStatus(id: string, status: ImapSyncStatus, error: string | null = null): void {
    const row = this.get().prepare("SELECT sync_status, last_error FROM imap_accounts WHERE id = ?").get(id) as any;
    if (!row) return;
    if (row.sync_status === status && (row.last_error ?? null) === (error ?? null)) return;
    this.get().prepare(`
      UPDATE imap_accounts
      SET sync_status = ?, last_error = ?, status_checked_at = datetime('now')
      WHERE id = ?
    `).run(status, error, id);
  }

  getImapSyncState(accountId: string, folder: string): { uidValidity: number | null; lastUid: number } | null {
    const row = this.get().prepare(
      "SELECT uid_validity, last_uid FROM imap_sync_state WHERE account_id = ? AND folder = ?"
    ).get(accountId, folder) as any;
    if (!row) return null;
    return {
      uidValidity: row.uid_validity == null ? null : Number(row.uid_validity),
      lastUid: Number(row.last_uid ?? 0),
    };
  }

  /** Record a folder's watermark. Only call this after the folder synced completely. */
  saveImapSyncState(accountId: string, folder: string, uidValidity: number, lastUid: number): void {
    this.get().prepare(`
      INSERT INTO imap_sync_state (account_id, folder, uid_validity, last_uid, last_synced_at)
      VALUES (?,?,?,?,datetime('now'))
      ON CONFLICT(account_id, folder) DO UPDATE SET
        uid_validity   = excluded.uid_validity,
        last_uid       = excluded.last_uid,
        last_synced_at = excluded.last_synced_at
    `).run(accountId, folder, uidValidity, lastUid);
  }

  /** Drop a folder's watermark so the next sync refetches it in full. */
  /** Locators of an IMAP folder's stored mail whose mailing-list flag is still unknown. */
  getUnknownListMailLocators(accountId: string): string[] {
    return (this.get().prepare(
      "SELECT identifier_id FROM mails WHERE mailbox_id = ? AND list_mail IS NULL AND identifier_id IS NOT NULL",
    ).all(accountId) as Array<{ identifier_id: string }>).map((r) => r.identifier_id);
  }

  /** Locators of an account's stored mail whose "Sent to" kind is still unknown. */
  /** Stored mail still missing an envelope fact ("Sent to", or the In-Reply-To header) — the backfill reads these. */
  getUnknownEnvelopeLocators(accountId: string): string[] {
    return (this.get().prepare(
      "SELECT identifier_id FROM mails WHERE mailbox_id = ? AND (addressed IS NULL OR in_reply_to IS NULL) AND identifier_id IS NOT NULL",
    ).all(accountId) as Array<{ identifier_id: string }>).map((r) => r.identifier_id);
  }

  /** Record envelope facts by locator, in one transaction. A null `addressed` keeps what is stored. */
  setEnvelopeFactsByLocator(rows: Array<{ locator: string; addressed: string | null; inReplyTo: string }>): void {
    if (!rows.length) return;
    const db = this.get();
    const stmt = db.prepare("UPDATE mails SET addressed = COALESCE(?, addressed), in_reply_to = ? WHERE identifier_id = ?");
    db.exec("BEGIN");
    try {
      for (const r of rows) stmt.run(r.addressed, r.inReplyTo, r.locator);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Set the mailing-list flag by locator (indexed), in one transaction. */
  setListMailByLocator(rows: Array<{ locator: string; listMail: boolean }>): void {
    if (!rows.length) return;
    const db = this.get();
    const stmt = db.prepare("UPDATE mails SET list_mail = ? WHERE identifier_id = ?");
    db.exec("BEGIN");
    try {
      for (const r of rows) stmt.run(r.listMail ? 1 : 0, r.locator);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  clearImapSyncState(accountId: string, folder: string): void {
    this.get().prepare(
      "DELETE FROM imap_sync_state WHERE account_id = ? AND folder = ?"
    ).run(accountId, folder);
  }

  /**
   * Give every IMAP account back the sync position its stored mail implies.
   *
   * The mail carries it: each row's `identifier_id` locator holds the UID and the
   * UIDVALIDITY generation. Only positions that are missing are written — an existing
   * watermark is the stronger claim (it was written by the scan that stored the mail)
   * and is never overwritten.
   *
   * The local mail set is written in one transaction (`insertMails`), so it never has
   * holes: the highest UID held really is the end of what we have. A folder whose
   * messages are stored under another folder's row (Gmail labels every copy, and the
   * rows are deduplicated by message id) simply gets a lower position — which costs a
   * few re-fetched messages, never a skipped one.
   */
  backfillImapSyncState(): number {
    const rows = this.get().prepare(`
      SELECT f.mailbox_id AS accountId, f.name AS folder,
             json_extract(m.identifier_id, '$.uidValidity') AS uidValidity,
             MAX(CAST(json_extract(m.identifier_id, '$.uid') AS INTEGER)) AS lastUid
      FROM mails m
      JOIN folders f ON f.id = m.folder_id
      WHERE m.identifier_id IS NOT NULL AND json_valid(m.identifier_id)
        AND f.mailbox_id IN (SELECT id FROM imap_accounts)
      GROUP BY f.mailbox_id, f.name, uidValidity
    `).all() as any[];
    const insert = this.get().prepare(`
      INSERT OR IGNORE INTO imap_sync_state (account_id, folder, uid_validity, last_uid, last_synced_at)
      VALUES (?, ?, ?, ?, NULL)
    `);
    let restored = 0;
    for (const r of rows) {
      if (r.lastUid == null || r.uidValidity == null) continue;
      const res = insert.run(r.accountId, r.folder, Number(r.uidValidity), Number(r.lastUid)) as any;
      restored += res.changes ?? 0;
    }
    return restored;
  }

  /**
   * The sync position implied by the mail we ALREADY hold.
   *
   * The stored watermark is a claim — "everything up to UID N is stored". This is the
   * fact: the highest UID we hold for this folder, and the UIDVALIDITY generation it
   * belongs to (both live in the mail's locator).
   *
   * It is what lets a scan resume when the watermark itself is gone — a database
   * restored from a backup, or one whose watermarks a schema migration cleared.
   * Without it the scan starts at UID 1 and re-downloads the entire mailbox, which
   * for a fifty-thousand-mail account is minutes of nothing useful. The local mail
   * set is written in one transaction (`insertMails`), so it is never missing
   * messages in the middle: the highest UID we hold really is the end of what we
   * have.
   */
  getDerivedImapSyncState(accountId: string, folder: string): { uidValidity: number | null; lastUid: number } | null {
    const row = this.get().prepare(`
      SELECT json_extract(m.identifier_id, '$.uidValidity') AS uidValidity,
             MAX(CAST(json_extract(m.identifier_id, '$.uid') AS INTEGER)) AS lastUid
      FROM mails m
      JOIN folders f ON f.id = m.folder_id
      WHERE f.mailbox_id = ? AND f.name = ?
        AND m.identifier_id IS NOT NULL AND json_valid(m.identifier_id)
      GROUP BY uidValidity
      ORDER BY lastUid DESC
      LIMIT 1
    `).get(accountId, folder) as any;
    if (!row || row.lastUid == null) return null;
    return {
      uidValidity: row.uidValidity == null ? null : Number(row.uidValidity),
      lastUid: Number(row.lastUid),
    };
  }

  /** Does this account have a stored sync position for any of its folders? */
  hasImapSyncState(accountId: string): boolean {
    const r = this.get().prepare(
      "SELECT 1 AS ok FROM imap_sync_state WHERE account_id = ? LIMIT 1"
    ).get(accountId) as any;
    return !!r;
  }

  /**
   * Can a scan of this folder resume where it left off, or must it start from UID 1?
   *
   * A folder can resume either from its stored watermark or from the position the
   * mail we already hold implies — see getDerivedImapSyncState.
   */
  canResumeFolder(accountId: string, folder: string): boolean {
    if (this.getImapSyncState(accountId, folder)) return true;
    return this.getDerivedImapSyncState(accountId, folder) !== null;
  }

  /**
   * Re-home mails after a server-side move, and mark them for re-indexing.
   *
   * The LanceDB row for each mail carries a `folder` column that is now stale. Rather
   * than mutating vectors in place, reset `indexed`/`indexed_meta` so the existing index
   * machinery refreshes them on the next run.
   */
  relocateMails(mailIds: string[], folderId: number, newIdentifiers?: ReadonlyMap<string, string>): number {
    if (!mailIds.length) return 0;
    const db = this.get();
    const ph = mailIds.map(() => "?").join(",");
    const res = db.prepare(`
      UPDATE mails
         SET folder_id = ?, indexed = 'todo', indexed_meta = 'no', updated_at = datetime('now')
       WHERE id IN (${ph})
    `).run(folderId, ...mailIds) as any;
    if (newIdentifiers?.size) {
      const setLoc = db.prepare("UPDATE mails SET identifier_id = ? WHERE id = ?");
      for (const [id, loc] of newIdentifiers) setLoc.run(loc, id);
    }
    return Number(res.changes ?? 0);
  }

}

export interface AIModelRow {
  id: string; provider: string; model: string; baseUrl: string | null;
  /** Encrypted. */
  apiKey: string;
  /** Probed request parameters; null for a model saved before probing. */
  options: Record<string, unknown> | null;
}
function aiModelRow(r: any): AIModelRow {
  let options: Record<string, unknown> | null = null;
  try { options = r.options ? JSON.parse(r.options) : null; } catch { /* unreadable — treated as not probed */ }
  return { id: r.id, provider: r.provider, model: r.model, baseUrl: r.base_url ?? null, apiKey: r.api_key, options };
}

export const inboxPieDb = new InboxPieDB();
