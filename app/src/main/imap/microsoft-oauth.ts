/**
 * Microsoft OAuth2 for IMAP — device code flow via MSAL.
 *
 * This exists because Microsoft has permanently disabled Basic Authentication (a plain
 * password, including an app password) for IMAP on every work/school Microsoft 365
 * account, and has been rolling the same restriction out to personal Outlook.com
 * accounts too (see `explainImapError` in `connection.ts`). OAuth2 is no longer
 * optional for Microsoft — it is now the only way in for most accounts.
 *
 * Device code flow was chosen over the authorization-code + embedded browser pattern
 * because it needs no local HTTP server, no custom URL protocol registration, and no
 * webview — the user finishes sign-in in their own real browser, and this process only
 * polls a token endpoint in the background. That matches the "Mobile and desktop
 * applications" / native-client redirect URI the app registration already uses.
 *
 * The app registration itself (see `shared/constants.ts` for the client ID and what it
 * takes to create one) is a "public client" — there is no client secret, by design;
 * public clients cannot keep a secret confidential, so Azure AD does not issue one.
 *
 * Tokens: MSAL's own token cache (access + refresh tokens for every signed-in account,
 * in one blob) is persisted via an ICachePlugin that encrypts it with secret-box.ts and
 * stores it as a `preferences` row. `getAccessTokenSilently` lets MSAL do the refresh
 * — network only when the cached access token has actually expired — and surfaces a
 * clear, actionable error when the refresh token itself is no longer valid (revoked,
 * password changed, consent withdrawn) rather than letting that read as a generic
 * connection failure.
 */
import {
  InteractionRequiredAuthError,
  PublicClientApplication,
  type AccountInfo,
  type Configuration,
  type ICachePlugin,
  type INetworkModule,
  type NetworkRequestOptions,
  type NetworkResponse,
  type TokenCacheContext,
} from "@azure/msal-node";

import {
  MICROSOFT_OAUTH_AUTHORITY,
  MICROSOFT_OAUTH_CLIENT_ID,
  MICROSOFT_OAUTH_SCOPES,
} from "../../../shared/constants";
import { inboxPieDb } from "../db/inboxpie-db";
import { decrypt, encrypt } from "../security/secret-box";

const CACHE_PREF_KEY = "ms_oauth_token_cache";

export function isMicrosoftOAuthConfigured(): boolean {
  return MICROSOFT_OAUTH_CLIENT_ID.trim().length > 0;
}

/** Shown to the user when a sign-in is attempted before the client ID has been set. */
export class MicrosoftOAuthNotConfiguredError extends Error {
  constructor() {
    super(
      "Microsoft sign-in isn't set up yet. Add an Azure AD app registration's client ID " +
      "to shared/constants.ts (MICROSOFT_OAUTH_CLIENT_ID) — see the comment there for the exact steps.",
    );
    this.name = "MicrosoftOAuthNotConfiguredError";
  }
}

/** Raised when a cached account's refresh token is no longer valid and sign-in must repeat. */
export class MicrosoftReauthRequiredError extends Error {
  constructor(email?: string) {
    super(
      (email ? `${email} needs ` : "This account needs ") +
      "to sign in to Microsoft again. This happens when a refresh token expires or is " +
      "revoked — nothing was lost, re-connect the account from Accounts.",
    );
    this.name = "MicrosoftReauthRequiredError";
  }
}

interface MsTokenErrorBody {
  error?: string;
  error_description?: string;
  error_codes?: number[];
  correlation_id?: string;
  trace_id?: string;
}

/**
 * The last error body Microsoft's device-code/token endpoint actually returned.
 *
 * MSAL's own DeviceCodeClient throws using ONLY the short `error` field (e.g.
 * "invalid_grant") and silently discards `error_description` and `error_codes` — the
 * only place the real AADSTS number and human explanation live (confirmed by reading
 * @azure/msal-node's DeviceCodeClient.ts directly). `diagnosticNetworkClient` below
 * captures the full body before handing the response back to MSAL, specifically so a
 * failure can be explained from what Microsoft actually said rather than guessed at.
 */
let lastServerError: MsTokenErrorBody | null = null;

export function getLastMicrosoftOAuthServerError(): MsTokenErrorBody | null {
  return lastServerError;
}

function formatServerError(e: MsTokenErrorBody | null): string {
  if (!e) return "";
  const code = e.error_codes?.length ? ` (${e.error_codes.join(", ")})` : "";
  return e.error_description ? ` Microsoft said${code}: ${e.error_description}` : "";
}

/** Thin pass-through to Node's global fetch — see `lastServerError` for why this exists. */
const diagnosticNetworkClient: INetworkModule = {
  sendGetRequestAsync<T>(url: string, options?: NetworkRequestOptions): Promise<NetworkResponse<T>> {
    return doFetch<T>(url, "GET", options);
  },
  sendPostRequestAsync<T>(url: string, options?: NetworkRequestOptions): Promise<NetworkResponse<T>> {
    return doFetch<T>(url, "POST", options);
  },
};

async function doFetch<T>(
  url: string,
  method: "GET" | "POST",
  options?: NetworkRequestOptions,
): Promise<NetworkResponse<T>> {
  console.log(`[ms-oauth] ${method} ${url.split("?")[0]}`);
  const res = await fetch(url, {
    method,
    headers: options?.headers,
    body: method === "POST" ? options?.body : undefined,
  });

  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });

  let body: unknown = {};
  try {
    body = await res.json();
  } catch {
    // Non-JSON response body — leave body empty; status/headers still carry the
    // failure, and nothing downstream reads a GET's body for this app's two calls.
  }

  const asError = body as MsTokenErrorBody;
  if (asError && asError.error) {
    lastServerError = asError;
    console.warn(`[ms-oauth] ${res.status} from token endpoint:`, JSON.stringify(asError, null, 2));
  }

  return { headers, body: body as T, status: res.status };
}

/**
 * Three distinct causes land here, in priority order (checked most-specific first,
 * since a secondary symptom like AADSTS7000014 "device_code not valid" can follow the
 * real cause and would otherwise mask it):
 *
 *   - AADSTS9002346 — the authority's audience doesn't match the app registration's
 *     own "Supported account types". For an app registered "Personal Microsoft
 *     accounts only", only the `/consumers` authority works; `/common` or
 *     `/organizations` get this exact error, stated by Microsoft in plain text. This
 *     is what MICROSOFT_OAUTH_AUTHORITY in shared/constants.ts is set from — confirmed
 *     directly against this app's own token endpoint, not inferred.
 *
 *   - AADSTS70011 / AADSTS65001 — the delegated IMAP.AccessAsUser.All permission was
 *     never added at all (easy to confuse with Graph's own mail-reading permissions —
 *     Mail.Read, User.Read, etc. — which look plausible but grant Graph's REST API,
 *     not IMAP; a token scoped for those is rejected by the IMAP server outright).
 *
 *   - "post_request_failed: invalid_grant" with no AADSTS9002346 alongside it — some
 *     other device-code polling failure. Unlike the two above, this one is genuinely
 *     generic; `formatServerError` appends whatever Microsoft actually said, which is
 *     the real signal to read.
 *
 * All three are caught and reworded here so the fix is obvious rather than a bare code.
 */
export function explainMicrosoftOAuthError(err: unknown): string | null {
  // MSAL's AuthError splits "post_request_failed: invalid_grant" across errorCode
  // ("post_request_failed") and errorMessage ("invalid_grant") — neither field alone
  // is guaranteed to carry both halves, so every field that might is combined here.
  // lastServerError (captured by diagnosticNetworkClient) carries the AADSTS number
  // that MSAL itself discards, which is what the checks below actually key off.
  const e = err as { errorCode?: string; errorMessage?: string; message?: string };
  const text = [
    e?.errorCode, e?.errorMessage, e?.message ?? String(err),
    lastServerError?.error, lastServerError?.error_description,
  ].filter(Boolean).join(" ");

  if (/AADSTS9002346/i.test(text)) {
    return "The sign-in authority doesn't match this app's account type. " +
           "MICROSOFT_OAUTH_AUTHORITY in shared/constants.ts must be the /consumers " +
           "endpoint for an app registered \"Personal Microsoft accounts only\" — " +
           "Microsoft rejects /common or /organizations for that account type with " +
           "exactly this error.";
  }

  if (/post_request_failed/i.test(text) && /invalid_grant/i.test(text)) {
    return "Microsoft rejected the sign-in (post_request_failed: invalid_grant). " +
           "Double-check in the Azure portal that IMAP.AccessAsUser.All is the " +
           "DELEGATED permission (not IMAP.AccessAsApp) and is actually added under " +
           "API permissions, and that you're signing in with a personal " +
           "Outlook.com/Hotmail account — a work/school Microsoft 365 account cannot " +
           "use IMAP at all, with or without OAuth.";
  }

  if (/AADSTS70011|AADSTS65001|IMAP\.AccessAsUser\.All.*(not valid|not found)|scope.*invalid/i.test(text)) {
    return "The Azure app registration is missing the IMAP permission. In the Azure " +
           "portal: API permissions → Add a permission → Microsoft Graph → Delegated " +
           "permissions → search \"IMAP.AccessAsUser.All\" → Add permissions. Graph's " +
           "own mail permissions (Mail.Read, User.Read, etc.) do not grant IMAP access " +
           "— they look similar but are a different API.";
  }

  return null;
}

// ── Encrypted, persisted token cache ────────────────────────────────────────────

const cachePlugin: ICachePlugin = {
  async beforeCacheAccess(ctx: TokenCacheContext): Promise<void> {
    const enc = inboxPieDb.getPreference(CACHE_PREF_KEY, null);
    if (!enc) return;
    try {
      ctx.tokenCache.deserialize(decrypt(enc));
    } catch (e) {
      // A corrupt or undecryptable cache must not crash sign-in — just start fresh;
      // every affected account will simply need to sign in again.
      console.warn("[ms-oauth] Could not read the token cache, starting empty:", (e as Error)?.message);
    }
  },
  async afterCacheAccess(ctx: TokenCacheContext): Promise<void> {
    if (!ctx.cacheHasChanged) return;
    inboxPieDb.setPreference(CACHE_PREF_KEY, encrypt(ctx.tokenCache.serialize()));
  },
};

let pca: PublicClientApplication | null = null;

function client(): PublicClientApplication {
  if (!isMicrosoftOAuthConfigured()) throw new MicrosoftOAuthNotConfiguredError();
  if (!pca) {
    const config: Configuration = {
      auth: { clientId: MICROSOFT_OAUTH_CLIENT_ID, authority: MICROSOFT_OAUTH_AUTHORITY },
      cache: { cachePlugin },
      system: { networkClient: diagnosticNetworkClient },
    };
    pca = new PublicClientApplication(config);
  }
  return pca;
}

// ── Device code sign-in ──────────────────────────────────────────────────────────

export interface DeviceCodeInfo {
  userCode: string;
  verificationUri: string;
  message: string;
  /** Seconds until this code stops working — the server's own device-code expiry. */
  expiresIn: number;
}

export interface MicrosoftSignInResult {
  email: string;
  accessToken: string;
  /** Persist this on the `imap_accounts` row — it is how a later silent refresh finds this account. */
  homeAccountId: string;
}

/**
 * One device-code sign-in at a time — a second call aborts whatever the first was
 * waiting on, same convention as `imap/cancellation.ts` for scans. The returned
 * controller's `abort()` is how a UI "Cancel" button stops the poll without waiting
 * out the device code's full ~15 minute expiry.
 */
let activeRequest: { cancel: boolean } | null = null;

export function cancelMicrosoftSignIn(): void {
  if (activeRequest) activeRequest.cancel = true;
}

export async function signInWithDeviceCode(
  onCode: (info: DeviceCodeInfo) => void,
): Promise<MicrosoftSignInResult> {
  const app = client();
  lastServerError = null; // discard whatever a previous attempt left behind

  // MSAL mutates this object's `cancel` flag mid-flow to stop polling — see
  // CommonDeviceCodeRequest's doc comment in @azure/msal-node.
  const request: { scopes: string[]; cancel: boolean; deviceCodeCallback: (r: unknown) => void } = {
    scopes: MICROSOFT_OAUTH_SCOPES,
    cancel: false,
    deviceCodeCallback: (response) => {
      const r = response as { userCode: string; verificationUri: string; message: string; expiresIn: number };
      onCode({
        userCode: r.userCode,
        verificationUri: r.verificationUri,
        message: r.message,
        expiresIn: r.expiresIn,
      });
    },
  };
  activeRequest = request;

  try {
    const result = await app.acquireTokenByDeviceCode(request as Parameters<typeof app.acquireTokenByDeviceCode>[0]);
    if (!result || !result.account) {
      throw new Error(request.cancel ? "Sign-in cancelled." : "Sign-in did not complete.");
    }
    const email = result.account.username;
    return { email, accessToken: result.accessToken, homeAccountId: result.account.homeAccountId };
  } catch (e) {
    const friendly = explainMicrosoftOAuthError(e);
    const detail = formatServerError(lastServerError);
    if (friendly) throw new Error(friendly + detail);
    throw new Error(((e as Error)?.message ?? String(e)) + detail);
  } finally {
    if (activeRequest === request) activeRequest = null;
  }
}

// ── Silent refresh for an already-connected account ─────────────────────────────

async function findAccount(homeAccountId: string): Promise<AccountInfo> {
  const account = await client().getTokenCache().getAccountByHomeId(homeAccountId);
  if (!account) throw new MicrosoftReauthRequiredError();
  return account;
}

/**
 * A fresh access token for an account that has already completed device-code sign-in
 * once. MSAL only hits the network when the cached access token has actually expired,
 * using the refresh token transparently — this is cheap to call before every IMAP
 * connection.
 */
export async function getAccessTokenSilently(homeAccountId: string): Promise<string> {
  const app = client();
  const account = await findAccount(homeAccountId);
  lastServerError = null;
  try {
    const result = await app.acquireTokenSilent({ account, scopes: MICROSOFT_OAUTH_SCOPES });
    if (!result) throw new MicrosoftReauthRequiredError(account.username);
    return result.accessToken;
  } catch (e) {
    if (e instanceof InteractionRequiredAuthError) throw new MicrosoftReauthRequiredError(account.username);
    const friendly = explainMicrosoftOAuthError(e);
    const detail = formatServerError(lastServerError);
    if (friendly) throw new Error(friendly + detail);
    throw new Error(((e as Error)?.message ?? String(e)) + detail);
  }
}

/** Forget a signed-in account — called when its IMAP account row is removed. */
export async function signOutMicrosoftAccount(homeAccountId: string): Promise<void> {
  if (!isMicrosoftOAuthConfigured()) return;
  const cache = client().getTokenCache();
  const account = await cache.getAccountByHomeId(homeAccountId);
  if (account) await cache.removeAccount(account);
}
