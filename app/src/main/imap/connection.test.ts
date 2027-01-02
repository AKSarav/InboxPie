import { describe, it, expect } from "vitest";
import { assertTransportSafe, explainImapError, InsecureConnectionError } from "./connection";

describe("assertTransportSafe", () => {
  it("allows a TLS connection to any host", () => {
    expect(() => assertTransportSafe({ host: "imap.gmail.com", secure: true })).not.toThrow();
  });

  it("allows plaintext only to loopback — the Proton Bridge case", () => {
    expect(() => assertTransportSafe({ host: "127.0.0.1", secure: false })).not.toThrow();
    expect(() => assertTransportSafe({ host: "localhost", secure: false })).not.toThrow();
  });

  it("refuses plaintext to a real server — a password must never go out unencrypted", () => {
    expect(() => assertTransportSafe({ host: "imap.gmail.com", secure: false }))
      .toThrow(InsecureConnectionError);
  });
});

describe("explainImapError", () => {
  it("gives Gmail-specific app-password guidance on auth failure for the gmail preset", () => {
    const msg = explainImapError({ code: "AUTHENTICATIONFAILED" }, "gmail");
    expect(msg).toMatch(/app password/i);
    expect(msg).toMatch(/myaccount\.google\.com/i);
  });

  it("gives iCloud-specific guidance for the icloud preset", () => {
    const msg = explainImapError({ code: "AUTHENTICATIONFAILED" }, "icloud");
    expect(msg).toMatch(/appleid\.apple\.com/i);
  });

  it("recognises Microsoft's Basic Auth deprecation distinctly from a wrong password", () => {
    const msg = explainImapError({ code: "AUTHENTICATIONFAILED", responseText: "LOGIN is disabled for security reasons." }, "outlook");
    expect(msg).toMatch(/disabled/i);
    expect(msg).toMatch(/work\/school|work or school/i);
    // Must point at Microsoft sign-in, not the generic "try an app password and
    // it'll work" advice from the ordinary wrong-credentials branch below.
    expect(msg).toMatch(/continue with microsoft/i);
    expect(msg).not.toMatch(/generate (one|an app password) at/i);
  });

  it("still gives normal wrong-password guidance for outlook when it is just a bad password", () => {
    const msg = explainImapError({ code: "AUTHENTICATIONFAILED", responseText: "AUTHENTICATE failed." }, "outlook");
    expect(msg).toMatch(/app password|two-factor/i);
  });

  it("gives generic 2FA guidance with no preset", () => {
    const msg = explainImapError({ code: "AUTHENTICATIONFAILED" });
    expect(msg).toMatch(/two-factor|app password/i);
  });

  it("explains a host that cannot be found", () => {
    expect(explainImapError({ code: "ENOTFOUND" })).toMatch(/could not find/i);
  });

  it("explains a refused connection, with a Bridge-specific hint for proton", () => {
    expect(explainImapError({ code: "ECONNREFUSED" }, "proton")).toMatch(/bridge/i);
    expect(explainImapError({ code: "ECONNREFUSED" })).toMatch(/port/i);
  });

  it("explains a timeout", () => {
    expect(explainImapError({ code: "ETIMEDOUT" })).toMatch(/timed out/i);
  });

  it("falls back to the raw message for an unrecognised error", () => {
    expect(explainImapError({ message: "something weird happened" })).toBe("something weird happened");
  });
});
