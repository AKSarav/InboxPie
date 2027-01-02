/**
 * Connection management.
 *
 * One connection per operation, not per folder. Gmail allows 15 simultaneous IMAP
 * connections per account and throttles hard above that; opening a fresh connection for
 * each of a dozen folders is also several seconds of TLS handshakes for no reason.
 *
 * Every connection is closed in a `finally`, including on abort. An IMAP socket left
 * open keeps a server-side session alive and will eventually make the provider start
 * refusing new ones.
 */
import { ImapFlow } from "imapflow";

import { CredentialStore } from "./credential-store";
import { getAccessTokenSilently, MicrosoftReauthRequiredError } from "./microsoft-oauth";
import { isLoopbackHost } from "./presets";
import { markImapStatus, shortError } from "./status";

export interface ImapConnectionConfig {
  id?:          string;
  email:        string;
  host:         string;
  port:         number;
  secure:       boolean;
  /** Exactly one of `password` / `accessToken` must be set. */
  password?:    string;
  accessToken?: string;
}

/** Raised when a config would put a password on the wire unencrypted. */
export class InsecureConnectionError extends Error {
  constructor(host: string) {
    super(
      `Refusing to connect to ${host} without TLS. Plain IMAP would send your password ` +
      `in the clear. Use port 993 with SSL/TLS, or Proton Mail Bridge on this machine.`,
    );
    this.name = "InsecureConnectionError";
  }
}

/**
 * Plaintext is permitted only to a server on this machine — the Proton Bridge case,
 * where the traffic never reaches a network interface. Everywhere else it is refused
 * outright rather than left as a checkbox the user might tick by accident.
 */
export function assertTransportSafe(cfg: { host: string; secure: boolean }): void {
  if (!cfg.secure && !isLoopbackHost(cfg.host)) throw new InsecureConnectionError(cfg.host);
}

export function buildClient(cfg: ImapConnectionConfig): ImapFlow {
  assertTransportSafe(cfg);
  if (!cfg.password && !cfg.accessToken) {
    throw new Error(`No credential for ${cfg.email} — neither a password nor an OAuth access token was supplied.`);
  }
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.accessToken
      ? { user: cfg.email, accessToken: cfg.accessToken }
      : { user: cfg.email, pass: cfg.password },
    // The protocol log carries the AUTHENTICATE exchange (password or bearer token). Never enable this.
    logger: false,
    // Fail a dead host in reasonable time rather than hanging the scan.
    greetingTimeout: 20_000,
    socketTimeout:   120_000,
  });
  // A dropped network (ETIMEDOUT, ECONNRESET) arrives as an 'error' event; with no listener Node makes it an uncaught
  // exception and Electron shows a crash dialog. The command in flight still rejects, so the caller handles it as usual.
  client.on("error", (err: Error) => console.warn(`[imap] ${cfg.host}: connection error — ${err.message}`));
  return client;
}

/**
 * Open a connection, run `fn`, and always log out.
 *
 * `signal` lets a long sync be abandoned when the user quits or reloads the window.
 * `client.close()` tears the socket down immediately, which is what we want on abort —
 * `logout()` is a round trip and a server that has stopped responding would hang it.
 *
 * `onConnected` fires the moment the server accepted us — before `fn` runs. The account's
 * connection status is recorded from it, so a failure inside `fn` (one unreadable folder) is
 * not mistaken for an unreachable account.
 */
export async function withConnection<T>(
  cfg: ImapConnectionConfig,
  fn: (client: ImapFlow) => Promise<T>,
  signal?: AbortSignal,
  onConnected?: () => void,
): Promise<T> {
  if (signal?.aborted) throw new Error("Cancelled");

  const client = buildClient(cfg);
  const onAbort = () => { try { client.close(); } catch { /* already gone */ } };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await client.connect();
    onConnected?.();
    return await fn(client);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      if (client.usable) await client.logout();
      else client.close();
    } catch {
      try { client.close(); } catch { /* nothing left to do */ }
    }
  }
}

/**
 * A saved account's credential no longer works — the user has to sign in (or re-enter a password) again.
 * Typed, with the account attached, so the UI can offer a re-login for exactly that account instead of
 * showing a raw protocol error.
 */
export class ImapAuthError extends Error {
  constructor(
    public readonly accountId: string,
    public readonly email: string,
    public readonly authType: "password" | "oauth_microsoft",
    detail?: string,
  ) {
    super(
      authType === "oauth_microsoft"
        ? `Microsoft rejected the saved sign-in for ${email}. Sign in again to continue.`
        : `${email} rejected the saved password. Enter it again to continue.` + (detail ? ` (${detail})` : ""),
    );
    this.name = "ImapAuthError";
  }
}

function isAuthFailure(e: unknown): boolean {
  if (e instanceof MicrosoftReauthRequiredError) return true;
  if (e instanceof ImapAuthError) return true;
  const x = e as { authenticationFailed?: boolean; code?: string };
  return x?.authenticationFailed === true || x?.code === "AUTHENTICATIONFAILED";
}

/**
 * How a failure should be recorded on the account.
 *
 * A rejected sign-in is the one failure the user has to act on, so it is worth distinguishing
 * from "the network was down" — they read the same in the UI otherwise.
 */
export function imapFailureStatus(e: unknown): "auth_required" | "error" {
  return isAuthFailure(e) ? "auth_required" : "error";
}

/**
 * Same, for an account already saved — resolves the right credential for however that
 * account authenticates, rather than the caller needing to know or care.
 *
 * The account's connection status is recorded here, because this is the one place every
 * operation on a saved account goes through: the switcher then shows the outcome of the last
 * real contact with that server.
 */
export async function withAccountConnection<T>(
  accountId: string,
  fn: (client: ImapFlow) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const account = CredentialStore.getAccount(accountId);
  if (!account) throw new Error(`No IMAP account configured for ${accountId}`);

  const base = {
    id: account.id,
    email: account.email,
    host: account.host,
    port: account.port,
    secure: account.secure,
  };

  // Set once the server accepted us — after that point a failure came from the operation
  // (a folder that can't be listed), not from the account being unreachable.
  let connected = false;

  try {
    if (account.authType === "oauth_microsoft") {
      if (!account.oauthAccountId) {
        throw new ImapAuthError(account.id, account.email, "oauth_microsoft", "no linked Microsoft account");
      }
      // MSAL only touches the network here if the cached access token has actually
      // expired; otherwise this resolves from its in-memory cache immediately.
      let accessToken: string;
      try {
        accessToken = await getAccessTokenSilently(account.oauthAccountId);
      } catch (e) {
        if (isAuthFailure(e)) throw new ImapAuthError(account.id, account.email, "oauth_microsoft");
        throw e;
      }
      return await withConnection({ ...base, accessToken }, fn, signal, () => {
        connected = true;
        markImapStatus(account.id, "ok");
      });
    }

    const password = CredentialStore.get(accountId);
    if (!password) throw new ImapAuthError(account.id, account.email, "password", "no stored password");
    return await withConnection({ ...base, password }, fn, signal, () => {
      connected = true;
      markImapStatus(account.id, "ok");
    });
  } catch (e) {
    // A cancelled scan is the user's own doing, not a fault of the account.
    if (!connected && !signal?.aborted) {
      markImapStatus(account.id, imapFailureStatus(e), shortError(e));
    }
    throw e;
  }
}

/**
 * Turn a protocol-level failure into something a person can act on.
 * The raw errors ("Invalid credentials (Failure)") send users to the wrong fix.
 */
export function explainImapError(err: unknown, presetId?: string): string {
  const e = err as { code?: string; responseText?: string; message?: string };
  const code = String(e?.code ?? "");
  const text = String(e?.responseText ?? e?.message ?? "Connection failed");

  // Microsoft has permanently disabled Basic Authentication (plain username+password,
  // including app passwords) for IMAP on every work/school Microsoft 365 account, and
  // has been rolling the same shutoff out to personal Outlook.com accounts too. The
  // server reports this distinctly from a wrong password ("login is disabled" / "Basic
  // authentication is disabled" / an aka.ms link) — checked first because it otherwise
  // reads as AUTHENTICATIONFAILED and would wrongly tell the user to try an app
  // password, which cannot fix this. Only this error path can still reach here with
  // presetId "outlook" at all — the setup wizard now sends Microsoft through
  // sign-in-with-Microsoft (microsoft-oauth.ts) whenever that is configured, so seeing
  // this means either OAuth isn't set up yet or the user is on the password fallback.
  if (presetId === "outlook" && /login is disabled|basic auth\w* is disabled|aka\.ms/i.test(text)) {
    return "Microsoft has disabled password sign-in for this account — there is no " +
           "password or app password that will fix it, for a work/school Microsoft 365 " +
           "account or (increasingly) a personal Outlook.com one. Use \"Continue with " +
           "Microsoft\" instead, which signs in without a password.";
  }

  if (code === "AUTHENTICATIONFAILED" || /invalid credentials|authenticationfailed|login failed/i.test(text)) {
    if (presetId === "gmail") {
      return "Gmail rejected those credentials. Gmail requires a 16-character App Password — " +
             "your normal Google password will not work. Turn on 2-Step Verification first, " +
             "then create one at myaccount.google.com/apppasswords.";
    }
    if (presetId === "icloud") {
      return "iCloud rejected those credentials. iCloud requires an app-specific password " +
             "generated at appleid.apple.com, not your Apple ID password.";
    }
    if (presetId === "yahoo" || presetId === "fastmail") {
      return "That password was rejected. This provider requires an app password generated " +
             "in its security settings, not your account password.";
    }
    return "Those credentials were rejected. If your account uses two-factor authentication, " +
           "you will need an app password rather than your normal password.";
  }

  if (code === "ENOTFOUND" || /enotfound|getaddrinfo/i.test(text)) {
    return "Could not find that mail server. Check the IMAP server address for typos.";
  }
  if (code === "ECONNREFUSED" || /econnrefused/i.test(text)) {
    if (presetId === "proton") {
      return "Nothing is listening on the Bridge port. Is Proton Mail Bridge running and signed in?";
    }
    return "The server refused the connection. Check the port — IMAP is almost always 993.";
  }
  if (code === "ETIMEDOUT" || /timed? ?out/i.test(text)) {
    return "The connection timed out. Check your network, and whether a firewall or VPN is blocking port 993.";
  }
  if (/certificate|self.signed|depth zero/i.test(text)) {
    return "The server's TLS certificate could not be verified. If this is a self-hosted server, " +
           "its certificate may need to be trusted by macOS first.";
  }
  if (/\[ALERT\]/i.test(text)) return text.replace(/^.*\[ALERT\]\s*/i, "").trim() || text;

  return text;
}
