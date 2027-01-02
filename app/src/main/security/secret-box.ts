/**
 * Secret storage for the main process.
 *
 * Every credential InboxPie holds — BYOK LLM API keys, IMAP app passwords — is
 * encrypted here before it touches disk. On macOS `safeStorage` encrypts with a key
 * held in the user's Keychain, so the ciphertext in `~/.inboxpie/inboxpie.db` is
 * useless to anything that can read the file but is not this user on this machine.
 *
 * The base64 fallback is NOT encryption. It exists only so the app still functions on
 * a system where the OS keyring is unavailable (a headless CI box, a Linux session with
 * no libsecret). `isEncryptionAvailable()` tells you which you got — callers that want
 * to warn the user should ask rather than assume.
 *
 * Main process only. These functions must never be reachable from the renderer, and a
 * decrypted secret must never be returned over IPC.
 */
import { safeStorage } from "electron";

/** True when the OS keyring is backing us and `encrypt` is real encryption. */
export function isEncryptionAvailable(): boolean {
  return safeStorage.isEncryptionAvailable();
}

export function encrypt(raw: string): string {
  if (!safeStorage.isEncryptionAvailable()) return Buffer.from(raw).toString("base64");
  return safeStorage.encryptString(raw).toString("base64");
}

export function decrypt(enc: string): string {
  if (!safeStorage.isEncryptionAvailable()) return Buffer.from(enc, "base64").toString("utf8");
  return safeStorage.decryptString(Buffer.from(enc, "base64"));
}

/** For display only — enough to recognise a key, never enough to use it. */
export function mask(raw: string): string {
  if (raw.length <= 8) return "••••••••";
  return raw.slice(0, 4) + "••••••••" + raw.slice(-4);
}
