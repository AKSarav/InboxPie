/**
 * The only module that handles IMAP passwords.
 *
 * Rules, which the rest of the codebase relies on:
 *   - A password is encrypted (src/main/security/secret-box.ts) before it reaches disk.
 *   - It is never written to a log, never put in an error message, never returned
 *     over IPC, and never stored in `preferences` where it would outlive its account.
 *   - It lives on the `imap_accounts` row, so deleting the account deletes the secret
 *     in the same transaction.
 */
import { inboxPieDb, type ImapAccountRow } from "../db/inboxpie-db";
import { signOutMicrosoftAccount } from "./microsoft-oauth";
import { decrypt, encrypt } from "../security/secret-box";

export interface ImapAccountConfig {
  id:          string;
  email:       string;
  host:        string;
  port:        number;
  secure:      boolean;
  providerId?: string | null;
  displayName?: string | null;
}

export const CredentialStore = {
  /** Persist a password/app-password account. */
  save(account: ImapAccountConfig, password?: string): void {
    const row: Partial<ImapAccountRow> & { id: string; email: string; host: string; port: number; secure: boolean; passwordEnc?: string } = {
      id:          account.id,
      email:       account.email,
      host:        account.host,
      port:        account.port,
      secure:      account.secure,
      providerId:  account.providerId ?? null,
      displayName: account.displayName ?? account.email,
      authType:    "password",
    };
    if (password) row.passwordEnc = encrypt(password);
    inboxPieDb.upsertImapAccount(row);
  },

  /**
   * Persist an account authenticated via Microsoft OAuth. No password is stored here —
   * the refresh token lives in MSAL's own encrypted cache (microsoft-oauth.ts), keyed
   * by `oauthAccountId`.
   */
  saveOAuthAccount(account: ImapAccountConfig & { oauthAccountId: string }): void {
    inboxPieDb.upsertImapAccount({
      id:             account.id,
      email:          account.email,
      host:           account.host,
      port:           account.port,
      secure:         account.secure,
      providerId:     account.providerId ?? null,
      displayName:    account.displayName ?? account.email,
      authType:       "oauth_microsoft",
      oauthAccountId: account.oauthAccountId,
    });
  },

  /**
   * Decrypt an account's password. Main process only.
   * Returns null when the account is unknown or has no stored credential; returns null
   * too when decryption fails, which happens legitimately if the OS keyring changed
   * (restored backup, new machine) and means the user must re-enter the password.
   */
  get(accountId: string): string | null {
    const enc = inboxPieDb.getImapPasswordEnc(accountId);
    if (!enc) return null;
    try {
      return decrypt(enc);
    } catch {
      return null;
    }
  },

  has(accountId: string): boolean {
    return inboxPieDb.getImapPasswordEnc(accountId) !== null;
  },

  /**
   * Removes the credential, the account, its sync watermarks and its scanned mail.
   * For a Microsoft account this also signs it out of the shared MSAL token cache —
   * otherwise the refresh token would sit there unused but still valid.
   */
  async delete(accountId: string): Promise<void> {
    const account = inboxPieDb.getImapAccount(accountId);
    if (account?.authType === "oauth_microsoft" && account.oauthAccountId) {
      try {
        await signOutMicrosoftAccount(account.oauthAccountId);
      } catch (e) {
        console.warn("[imap] Could not sign out of Microsoft cleanly:", (e as Error)?.message);
      }
    }
    inboxPieDb.deleteImapAccount(accountId);
  },

  /** Accounts without credentials — safe to hand to the renderer. */
  list(): ImapAccountRow[] {
    return inboxPieDb.getImapAccounts();
  },

  getAccount(accountId: string): ImapAccountRow | null {
    return inboxPieDb.getImapAccount(accountId);
  },
};
