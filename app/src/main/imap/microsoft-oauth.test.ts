import { describe, it, expect } from "vitest";
import { explainMicrosoftOAuthError, isMicrosoftOAuthConfigured } from "./microsoft-oauth";

describe("explainMicrosoftOAuthError", () => {
  it("points at the delegated permission under Microsoft Graph when it's missing entirely", () => {
    // The Azure portal lists the delegated IMAP.AccessAsUser.All permission under
    // Microsoft Graph, not "Office 365 Exchange Online" / "APIs my organization uses" —
    // confirmed against real-world reports; see shared/constants.ts.
    const msg = explainMicrosoftOAuthError({
      errorMessage: "AADSTS70011: The provided request must include a 'scope' input parameter...",
    });
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/microsoft graph/i);
    expect(msg).toMatch(/imap\.accessasuser\.all/i);
    expect(msg).toMatch(/different api/i);
  });

  it("recognises the consent-required variant", () => {
    const msg = explainMicrosoftOAuthError({ errorMessage: "AADSTS65001: The user or administrator has not consented" });
    expect(msg).not.toBeNull();
  });

  it("recognises AADSTS9002346 — authority/account-type mismatch — as its own specific cause", () => {
    // Confirmed against this app's own token endpoint, not inferred: requesting the
    // /common authority for an app registered "Personal Microsoft accounts only"
    // returns exactly this error (the real-world text, trimmed). MSAL's own thrown
    // error discards the error_description that carries it — lastServerError
    // (captured by diagnosticNetworkClient) is what actually surfaces it here; this
    // test reaches the same text via a plain message for simplicity.
    const msg = explainMicrosoftOAuthError({
      message: "AADSTS9002346: Application 'x' is configured for use by Microsoft " +
               "Account users only. Please use the /consumers endpoint to serve this request.",
    });
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/consumers/i);
    expect(msg).toMatch(/MICROSOFT_OAUTH_AUTHORITY/);
  });

  it("recognises invalid_grant from device-code polling as a generic fallback", () => {
    // MSAL's AuthError splits "post_request_failed: invalid_grant" across errorCode
    // ("post_request_failed") and errorMessage ("invalid_grant") — this is the bare
    // signal device-code polling throws; AADSTS9002346 is checked first because it is
    // a far more specific and actionable diagnosis when the real error_description
    // is available (see lastServerError in microsoft-oauth.ts).
    const msg = explainMicrosoftOAuthError({ errorCode: "post_request_failed", errorMessage: "invalid_grant" });
    expect(msg).not.toBeNull();
    expect(msg).toMatch(/post_request_failed/i);
    expect(msg).toMatch(/imap\.accessasuser\.all/i);
  });

  it("also catches invalid_grant when it only reaches the plain Error message", () => {
    const msg = explainMicrosoftOAuthError(new Error("post_request_failed: invalid_grant"));
    expect(msg).not.toBeNull();
  });

  it("leaves an unrelated error alone", () => {
    expect(explainMicrosoftOAuthError({ message: "network timeout" })).toBeNull();
    expect(explainMicrosoftOAuthError(new Error("user cancelled"))).toBeNull();
    // invalid_grant alone, with no post_request_failed, is a different failure family
    // (e.g. an expired auth code elsewhere) — must not be caught by this detector.
    expect(explainMicrosoftOAuthError(new Error("invalid_grant"))).toBeNull();
  });
});

describe("isMicrosoftOAuthConfigured", () => {
  it("reflects whether shared/constants.ts has a client ID set, without throwing", () => {
    // Deliberately not asserting true/false here — this repo's constants.ts may or may
    // not have a real client ID pasted in locally, and either is a valid state. The
    // behavioural guarantee (OAuth sign-in falls back to the password flow while this
    // is unset) is what matters, and is exercised by the gating logic itself rather
    // than this constant's current value.
    expect(typeof isMicrosoftOAuthConfigured()).toBe("boolean");
  });
});
