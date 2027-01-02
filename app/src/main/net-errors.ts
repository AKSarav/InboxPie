/**
 * The last line of defence for errors nothing caught. Without a handler Electron shows a modal "A JavaScript error
 * occurred in the main process" dialog — which is what a dropped network looks like after the Mac sleeps (a socket
 * times out somewhere: the mail server, Microsoft sign-in, the AI provider, the update check). Here a network error
 * becomes a calm in-app line in the status banner; anything else is logged and noted in the banner too. The app keeps
 * running either way, as it did behind the dialog.
 */
import type { BrowserWindow } from "electron";

const NETWORK_CODES = new Set([
  "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "ENETDOWN", "ENETUNREACH", "EHOSTDOWN", "EHOSTUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
]);

/** The in-app line for a network failure, or null when the error is something else. */
export function networkErrorText(err: unknown): string | null {
  const e = err as { code?: string; cause?: { code?: string }; message?: string } | null;
  const code = e?.code ?? e?.cause?.code ?? "";
  const msg = String(e?.message ?? "");
  const network = NETWORK_CODES.has(code) || /socket hang up|fetch failed|network|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN/i.test(msg);
  return network ? "Lost the connection for a moment — InboxPie will catch up when your network is back. Your saved mail is all here." : null;
}

export function installErrorSafetyNet(getWindow: () => BrowserWindow | null): void {
  const handle = (kind: string) => (err: unknown) => {
    console.error(`[main] ${kind}:`, err);
    const text = networkErrorText(err) ?? `Something went wrong in the background (${String((err as Error)?.message ?? err).slice(0, 120)}). InboxPie is still running.`;
    getWindow()?.webContents.send("inboxpie:event", { action: "syncStatus", kind: "warn", text });
  };
  process.on("uncaughtException", handle("uncaught exception"));
  process.on("unhandledRejection", handle("unhandled rejection"));
}
