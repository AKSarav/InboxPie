import type {
  FetchMailOptions,
  FetchMailResult,
  FolderInfo,
  MailAccount,
  MessageRecord,
  MoveDeleteResult,
  ScanBatchHandler,
} from "../../../shared/message-record";

/**
 * Contract every mail provider must implement.
 *
 * Split into two conceptual groups:
 *   Discovery  — called during account/folder selection, before any scan
 *   Operations — scan, delete, move, open
 */
export interface MailProvider {
  readonly id: string;
  readonly name: string;

  /**
   * Whether this provider can move messages on the server (trash / folder).
   *
   * When false the UI must not offer the action in the first place.
   */
  readonly supportsMailActions: boolean;

  // ── Discovery ──────────────────────────────────────────────────────────────

  /** List all accounts known to this provider. */
  getAccounts(): Promise<MailAccount[]>;

  /**
   * List folders belonging to an account (or all accounts when accountId is
   * null/undefined). Returns a flat list; depth field encodes nesting level.
   */
  getFolders(accountId?: string | null): Promise<FolderInfo[]>;

  // ── Scan ───────────────────────────────────────────────────────────────────

  fetchMessages(
    options: FetchMailOptions,
    onProgress?: (count: number) => void,
    /** IMAP only: gets the mail chunk by chunk (instead of in `messages`) so the caller can store it as it arrives. */
    onBatch?: ScanBatchHandler,
  ): Promise<FetchMailResult>;

  /**
   * Re-fetch specific named folders for folder-level content re-indexing
   * (`folders.read_mode = 'content'`), distinct from the per-message deferred fetch
   * below. `includeBody=true` returns `body_preview`/`body_display` populated;
   * `includeBody=false` is a metadata-only re-scan of just those folders.
   */
  fetchMessagesForFolders(folderNames: string[], includeBody: boolean): Promise<MessageRecord[]>;

  // ── Content fetching (bodies read on demand) ───────────────────────────────

  /**
   * Fetch email body text using the provider's native identifier — for Browse's reading pane and the emails an
   * AgentChat question picked.
   * Returns null if email not found or content not accessible.
   *
   * @param identifier_id Provider-native locator (IMAP: account, folder, UIDVALIDITY and UID)
   * @returns Full email body text, or null if unavailable
   */
  fetchMessageBody(identifier_id: string): Promise<string | null>;

  /**
   * Optional bulk version of `fetchMessageBody`: read many bodies in one go and report each as it is read.
   * A provider with a per-message cost (IMAP: a whole login per call) implements this to share one
   * connection; the rest are simply called one by one. A body that could not be read is reported with `null`
   * and the reason. Stops early, without error, once `shouldCancel` says so.
   */
  fetchMessageBodies?(
    identifiers: string[],
    onBody: (identifier: string, body: string | null, error?: string) => void,
    shouldCancel?: () => boolean,
  ): Promise<void>;

  /**
   * Optional: ids (mails.id) of this account's mail whose BODY contains any of `terms`, searched on the server itself,
   * so a value that only appears in bodies is found without reading every body. Never throws: a failed search returns [].
   */
  searchBodies?(accountId: string, terms: string[], opts: { yearFrom?: number; yearTo?: number; limit?: number }): Promise<string[]>;

  // ── Actions (may return success:false for unimplemented providers) ─────────

  deleteMessages(messageIds: Array<string | number>): Promise<MoveDeleteResult>;
  moveMessagesToFolder(
    messageIds: Array<string | number>,
    accountId: string,
    folderPath: string,
    onProgress?: (moved: number, total: number) => void,
  ): Promise<MoveDeleteResult>;
}

export interface MailProviderRegistry {
  /** All registered providers. */
  list(): ReadonlyArray<{ id: string; name: string }>;

  /** Look up a provider by id — returns undefined for unknown ids. */
  get(id: string): MailProvider | undefined;

  /** The currently-selected provider (defaults to the first registered). */
  getActive(): MailProvider;

  /** Persist a provider selection for the lifetime of this process. */
  setActive(id: string): void;
}
