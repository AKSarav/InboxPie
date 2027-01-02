/**
 * App-wide constants: fixed values referenced from more than one place that are
 * neither per-user configuration (that lives in the `preferences` table) nor a secret
 * (secrets are encrypted — see `src/main/security/secret-box.ts` — and never hardcoded).
 */

/**
 * Azure AD application (client) ID for InboxPie's own Microsoft OAuth registration,
 * used so a personal Outlook.com account can authorize IMAP access without a password
 * (see `src/main/imap/microsoft-oauth.ts`).
 *
 * This is a PUBLIC client identifier, not a secret. Every desktop or mobile OAuth app
 * ships its client ID in source this way — a "public client" app registration (the kind
 * a desktop app without its own backend must use) has no client secret to protect in
 * the first place. Microsoft's own docs call this out explicitly for native apps.
 *
 * To fill this in:
 *   1. portal.azure.com → Azure Active Directory → App registrations → New registration
 *   2. Supported account types: "Personal Microsoft accounts only"
 *   3. Redirect URI: Platform "Mobile and desktop applications",
 *      https://login.microsoftonline.com/common/oauth2/nativeclient
 *   4. Register → copy the "Application (client) ID" shown on the Overview page
 *   5. API permissions → Add a permission → Microsoft Graph (not "APIs my
 *      organization uses" / Office 365 Exchange Online — the delegated
 *      IMAP.AccessAsUser.All permission now lives under Graph in the current portal)
 *      → Delegated permissions → search "IMAP.AccessAsUser.All" → Add permissions.
 *      No admin consent needed for a personal-account app — the user consents during
 *      their own sign-in.
 *   6. Paste that ID below.
 *
 * Until this is filled in, Microsoft OAuth sign-in is disabled and the Microsoft card
 * in the setup wizard falls back to the password-based flow (see
 * `isMicrosoftOAuthConfigured()` in `src/main/imap/microsoft-oauth.ts`), which only
 * works for a personal account and not at all for a work/school Microsoft 365 one.
 */
export const MICROSOFT_OAUTH_CLIENT_ID = "bb079f18-493b-48c7-b85d-f308edac4296";

/**
 * `/consumers` — required for an app registration whose supported account type is
 * "Personal Microsoft accounts only" (not the broader "accounts in any organizational
 * directory and personal Microsoft accounts" type). This isn't a guess: Microsoft's
 * own token endpoint said so directly when `/common` was tried —
 *
 *   AADSTS9002346: Application '<id>' is configured for use by Microsoft Account
 *   users only. Please use the /consumers endpoint to serve this request.
 *
 * (`/common` was tried based on Thunderbird's production OAuth2 config, which uses it
 * successfully — but Thunderbird's own app registration supports both personal and
 * organizational accounts, a different supported-account-types setting than this
 * app's "Personal Microsoft accounts only", which is exactly what AADSTS9002346 is
 * about.) The earlier `post_request_failed: invalid_grant` seen under `/consumers`
 * had a different, since-fixed cause — the scope was wrong at the time (see
 * MICROSOFT_OAUTH_SCOPES below); `/consumers` itself was never the problem.
 */
export const MICROSOFT_OAUTH_AUTHORITY = "https://login.microsoftonline.com/consumers";

/**
 * Delegated permission for IMAP access, plus offline_access so MSAL receives a refresh
 * token (without it, the user would have to sign in again every ~60–90 minutes).
 *
 * This is `outlook.office.com`, not `graph.microsoft.com` — confirmed against
 * Thunderbird's production OAuth2 config for Outlook.com
 * (mailnews/base/src/OAuth2Providers.sys.mjs in Mozilla's comm-central source), which
 * uses this exact scope string for real IMAP connections today. (An earlier revision
 * of this file switched to the `graph.microsoft.com` form based on forum reports
 * claiming that fixed an `invalid_grant` error; it didn't — the real cause of that
 * error was MICROSOFT_OAUTH_AUTHORITY, not this — and the swap contradicted a
 * known-working implementation, so it's reverted.) The Azure portal cataloging the
 * delegated IMAP.AccessAsUser.All permission under "Microsoft Graph" in its
 * Add-a-permission picker is a UI/cataloging detail only — the resource the consented
 * permission actually authorizes is still outlook.office.com.
 */
export const MICROSOFT_OAUTH_SCOPES = [
  "https://outlook.office.com/IMAP.AccessAsUser.All",
  "offline_access",
];
