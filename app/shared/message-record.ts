/**
 * Shared message schema — kept compatible with:
 * - THUNDERBIRD/background.js extractMessageData
 * - CLI/src/inboxpie_cli/models.py MessageRecord
 */
export interface MessageRecord {
  id: string | number;
  subject: string;
  author: string;
  senderName: string;
  senderEmail: string;
  domain: string;
  date: string;
  year: number;
  month: number;
  monthName: string;
  read: boolean;
  flagged: boolean;
  /** Sent through a mailing list (has a List-Unsubscribe or List-Id header). Absent = the provider did not say. */
  listMail?: boolean;
  /** How it reached the user: they sent it, they are in To, only in Cc, or other (list, Bcc). Absent = not known yet. */
  addressed?: "self" | "to" | "cc" | "other";
  /** Message-ID this email answers (its In-Reply-To header, without <>); "" = it answers nothing. Reply status reads it. */
  inReplyTo?: string;
  /** In Deep search (the user picked it for vector indexing): waiting to be indexed, or indexed. */
  deepSearch?: "queued" | "indexed";
  folder: string;
  folderType: string;
  account: string;
  accountId: string;
  tags: string[];
  size: number;
  body_preview?: string;
  body_display?: string;

  // NEW: Provider-native identifier for reliable content fetching
  provider?: string;        // 'imap'
  identifier_id?: string;   // Provider-native ID: ROWID (Apple), message key (TB), UID (Gmail), Item ID (O365)
}

export interface MailAccount {
  id: string;
  name: string;
  type: string;
}

export interface FolderInfo {
  path: string;
  name: string;
  type: string;
  accountId: string;
  accountName: string;
  depth: number;
  totalCount?: number;
  unreadCount?: number;
}

export interface FolderSelection {
  accountId: string;
  path: string;
}

export interface FetchMailOptions {
  accountId?: string | null;
  folderTypes?: string[];
  folderSelections?: FolderSelection[];
  /** Client-generated scan generation number, echoed back on progress events so a stale,
   *  still-running scan (e.g. from before a quick account switch) can be told apart from
   *  the current one instead of silently overwriting its progress text. */
  scanId?: number;
}

/**
 * What a previously-connected account needs to silently resume into, instead of showing
 * the onboarding wizard again. `folderSelections` are whichever folders were scanned last
 * time (read back from the `folders` table), not a fresh pick.
 */
export interface ResumeState {
  accountId: string;
  providerId: string;
  folderSelections: FolderSelection[];
}

/**
 * How the last contact with a remote (IMAP) account's server went.
 *
 * - `unknown`       — never contacted (a freshly added account)
 * - `ok`            — the last attempt succeeded
 * - `auth_required` — the server rejected the saved sign-in; the user has to sign in again
 * - `error`         — anything else (network, TLS, timeout)
 */
export type ImapSyncStatus = "unknown" | "ok" | "auth_required" | "error";

/**
 * One account as the "choose an account" screen lists it.
 *
 * Wider than `MailboxSummary` on purpose: that one describes an account that has been
 * set up in InboxPie, this one also covers a connected account that has never been
 * scanned (its credential is saved, so it can be picked and scanned without re-entering
 * anything).
 */
export interface AccountOverview {
  id: string;
  name: string;
  /** 'imap' */
  mailProvider: string;
  /** The IMAP preset key (gmail/outlook/icloud/…) — null for the local providers. */
  presetId: string | null;
  /** Whether the provider can move mail on the server (trash / folder). */
  canModify: boolean;
  /** Whether the account has scanned mail in the database. */
  scanned: boolean;
  mailCount: number;
  /** Remote accounts only: the last contact with the server and the last sync time. */
  sync?: {
    status: ImapSyncStatus;
    lastSyncedAt: string | null;
    lastError: string | null;
    checkedAt: string | null;
  };
}

/** One connected account, for the account switcher — every provider, in one list. */
export interface MailboxSummary {
  id: string;
  name: string;
  mailProvider: string;
  /**
   * Whether this account's provider can move messages on the server (trash / folder).
   * False for the local readers, which have no write path in the desktop app.
   */
  canModify?: boolean;
  /**
   * How the last contact with the server went, and when the last successful sync finished.
   */
  sync?: {
    status: ImapSyncStatus;
    /** When the last successful sync finished — null when the account has never synced. */
    lastSyncedAt: string | null;
    /** The last failure's message, when the last contact failed. */
    lastError: string | null;
    /** When the status itself was last determined. */
    checkedAt: string | null;
  };
}

export interface FetchMailResult {
  messages: MessageRecord[];
  total: number;
  accounts: MailAccount[];
  envelopeIndexPath?: string;
  /**
   * Where each scanned folder's IMAP sync should resume from next time.
   *
   * The provider reports it; the caller PERSISTS the mail first and only then writes
   * these. A watermark is a promise — "every message up to this UID is stored locally" —
   * so it must never be written before the mail it describes. Written early, a crash
   * between the two leaves the folder looking synced while it is empty, and every
   * later sync skips it: the account silently comes back with one or two mails.
   */
  syncWatermarks?: ImapSyncWatermark[];
}

/** Receives a scan's mail a chunk at a time. Throwing stops the scan and leaves the folder's position where it was. */
export type ScanBatchHandler = (records: MessageRecord[], watermark: ImapSyncWatermark) => void;

/** One folder's IMAP sync position: the UIDVALIDITY generation it belongs to, and the highest UID stored. */
export interface ImapSyncWatermark {
  accountId: string;
  folder: string;
  uidValidity: number;
  maxUid: number;
}

export interface MoveDeleteResult {
  success: boolean;
  count?: number;
  total?: number;
  movedIds?: Array<string | number>;
  error?: string;
  errors?: string[];
}

/** An AgentChat persona (Agent Hub). Built-ins ship in code; custom ones live in the `agents` table. */
export interface AgentDef {
  id: string;
  /** Slash-command handle, e.g. "finance" → `/finance` in AgentChat. Stable across renames. */
  slug: string;
  name: string;
  description: string;
  icon: string;
  /** Markdown instructions injected into the agent's prompts. */
  instructions: string;
  builtin: boolean;
  /**
   * "auto" (default): counting questions go through the counting pipeline first. "tools": straight to the agent loop
   * with the analytics tools — for agents like /cleanup and /today that work from mailbox-wide numbers.
   */
  pipeline?: "auto" | "tools";
  /** The request the agent runs the moment it is picked — every agent produces an outcome without a follow-up question. */
  prompt: string;
  /**
   * "agent" (default): listed in the "/" picker and the Agent Hub. "action": built-in jobs (Cleanup, Today, Unsubscribe)
   * that run from a button on their own page, not from the picker.
   */
  kind?: "agent" | "action";
}

export type RpcAction =
  | { action: "fetchAllMail"; options?: FetchMailOptions }
  | { action: "getSavedMail"; options?: FetchMailOptions }
  | { action: "getSourceMails"; ids: string[] }
  | { action: "deleteMessages"; messageIds: Array<string | number> }
  | {
      action: "moveMessagesToFolder";
      messageIds: Array<string | number>;
      accountId: string;
      folderPath: string;
    }
  | { action: "listFolders"; accountId: string }
  | { action: "listFoldersForScan"; accountId?: string | null }
  | { action: "getAccounts" }
  | { action: "getTrashFolder"; accountId: string }
  // Provider-scoped discovery
  | { action: "setActiveProvider"; providerId: string }
  | { action: "setActiveAccount"; accountId: string }
  | { action: "getResumeState" }
  | { action: "getMailboxes" }
  | { action: "getAccountOverview" }
  | { action: "getAccountResumeState"; accountId: string }
  | { action: "getAccountsForProvider"; providerId: string }
  | { action: "getFoldersForAccount"; providerId: string; accountId?: string | null }
  // IMAP accounts
  | { action: "imapListPresets" }
  | {
      action: "imapTestConnection";
      host: string; port: number; secure: boolean; email: string; password: string;
    }
  | {
      action: "imapAddAccount";
      preset?: string; host: string; port: number; secure: boolean;
      email: string; password: string; displayName?: string;
    }
  | { action: "imapListAccounts" }
  | { action: "imapRemoveAccount"; accountId: string }
  // Microsoft OAuth sign-in (replaces password entry for the Microsoft card when configured)
  | { action: "imapMsOAuthStatus" }
  | { action: "imapMsStartDeviceCode" }
  | { action: "imapMsCancelDeviceCode" }
  | { action: "imapMsReauth"; accountId: string }
  | { action: "imapUpdatePassword"; accountId: string; password: string }
  // Enrichment
  | { action: "enrichMessages"; messages: MessageRecord[] }
  | { action: "searchSenders"; query: string; limit?: number }
  | { action: "topDomains"; limit?: number }
  // SmartSearch chat
  | { action: "checkOllama" }
  | { action: "chatQuery"; userMessage: string; sessionId: string; accountId?: string | null; modelChip?: string; model?: string; provider?: string; mode?: "fast" | "deep"; agentId?: string }
  | { action: "cancelChatQuery"; sessionId: string }
  | { action: "cancelSync" }
  | { action: "listChatSessions" }
  | { action: "getChatSession"; sessionId: string }
  | { action: "renameChatSession"; sessionId: string; title: string }
  | { action: "deleteChatSession"; sessionId: string }
  | { action: "clearChatSessions" }
  // Feature switches (see shared/features.ts)
  | { action: "getFeatures" }
  // Agent Hub (AgentChat personas) — held back behind FEATURES.agents
  | { action: "listAgents" }
  | { action: "saveAgent"; agent: { id?: string; name: string; description?: string; icon?: string; instructions: string } }
  | { action: "deleteAgent"; id: string }
  // AI provider settings (BYOK)
  | { action: "getAISettings" }
  | { action: "saveAIModel"; id?: string; provider: string; model: string; apiKey?: string; baseUrl?: string }
  | { action: "deleteAIModel"; id: string }
  | { action: "setActiveModel"; ref: string; ollamaModel?: string }
  | { action: "saveOllamaModel"; model: string }
  | { action: "testAIModel"; id?: string; provider: string; model: string; apiKey?: string; baseUrl?: string }
  // Preferences
  | { action: "getPreference"; key: string; defaultVal?: string }
  | { action: "setPreference"; key: string; value: string }
  // User-defined Intelligence categories
  | { action: "getCategories" }
  | { action: "saveCategory"; name: string; keywords: string[] }
  | { action: "deleteCategory"; name: string }
  // Folders and account data
  | { action: "getFolderStats" }
  | { action: "getSetupStatus" }
  | { action: "markAppReady" }
  | { action: "deleteFolders"; folders: string[] }
  | { action: "resetAllData" }
  | { action: "resetAccountData" }
  | { action: "getActivity"; all?: boolean }
  | { action: "getActionMails"; actionId: number }
  | { action: "setNewMailCheck"; value: "5" | "15" | "off" }
  | { action: "getAccountStats" }
  | { action: "getMailBody"; mailId: string | number }
  // Analytics for the active account (src/main/analytics)
  | { action: "getDailyPie"; daysAgo?: number }
  | { action: "getTrends"; days: number; compare?: "period" | "month" }
  | { action: "getInsights" }
  | { action: "getPrioritySenders" }
  | { action: "savePrioritySenders"; senders: string[] }
  | { action: "getDailyList" }
  | { action: "saveDailyList"; items: Array<{ id: string; text: string; mailId?: string; done: boolean; addedAt: number }> }
  // Content download + Deep search (vector index on the mail the user picked)
  | { action: "getIndexStatus" }
  | { action: "setExcludedFolders"; accountId: string; paths: string[] }
  | { action: "getDeepSearchIds" }
  | { action: "setVectorIndexEnabled"; enabled: boolean }
  | { action: "pauseIndexing" }
  | { action: "resumeIndexing" }
  | { action: "resetVectorIndex" }
  | { action: "getInclusionRules" }
  | { action: "addInclusionDomain"; domain: string }
  | { action: "removeInclusionDomain"; domain: string }
  | { action: "addInclusionSender"; sender: string }
  | { action: "removeInclusionSender"; sender: string }
  | { action: "addInclusionMails"; mailIds: string[] }
  | { action: "removeInclusionMails"; mailIds: string[] }
  | { action: "clearAllInclusions" };

export type ProgressEvent =
  | { action: "progress"; count: number; scanId?: number }
  | { action: "deleteProgress"; moved: number; total: number }
  | { action: "moveProgress"; moved: number; total: number }
  | { action: "enrichmentStarted"; total: number }
  | { action: "enrichmentDone"; senders: number; domains: number; edges: number; indexedMessages: number; totalMessages: number }
  | { action: "agentStep"; tool: string; label: string; detail?: string; elapsed?: number }
  // Background content download and Deep search indexing — the Deep search page refreshes on these
  | { action: "indexStatusChanged"; accountId: string }
  // Microsoft OAuth device-code sign-in — pushed once the code is known, while the
  // triggering imapMsStartDeviceCode RPC call is still pending the user's sign-in
  | { action: "imapOAuthDeviceCode"; userCode: string; verificationUri: string; message: string; expiresIn: number };
