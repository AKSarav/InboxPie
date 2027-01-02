import { contextBridge, ipcRenderer } from "electron";

import type {
  FolderInfo,
  FolderSelection,
  MailAccount,
  MailboxSummary,
  ProgressEvent,
  ResumeState,
  RpcAction,
} from "../../shared/message-record";

type RuntimeListener = (message: ProgressEvent) => void;

const runtimeListeners: RuntimeListener[] = [];

ipcRenderer.on("inboxpie:event", (_event, message: ProgressEvent) => {
  for (const listener of runtimeListeners) listener(message);
});

// Folder/account selections set by shell.js during step 3 (folder picker).
// Injected into the very next fetchAllMail call that dashboard.js makes when
// the user clicks the scan button — cleared immediately after use.
let pendingScanOverride: {
  accountId?: string | null;
  folderSelections?: FolderSelection[];
} | null = null;

/**
 * A browser.runtime-style API for dashboard.js (it began as the Thunderbird extension's UI).
 * This lets the existing extension UI run in Electron without rewriting 2,600 lines.
 */
const browserRuntime = {
  sendMessage: (message: RpcAction) => {
    // Intercept the first fetchAllMail after shell setup to inject folder selections
    if (message.action === "fetchAllMail" && pendingScanOverride !== null) {
      const override = pendingScanOverride;
      pendingScanOverride = null;
      message = {
        ...message,
        options: {
          ...(message.options ?? {}),
          ...(override.accountId !== undefined ? { accountId: override.accountId } : {}),
          ...(override.folderSelections !== undefined
            ? { folderSelections: override.folderSelections }
            : {}),
        },
      };
      console.log(
        `[preload] fetchAllMail override applied — accountId=${JSON.stringify((message as any).options?.accountId)} ` +
        `folders=${JSON.stringify(((message as any).options?.folderSelections ?? []).map((f: any) => f.path))}`,
      );
    } else if (message.action === "fetchAllMail") {
      console.log(
        `[preload] fetchAllMail with NO pending override — accountId=${JSON.stringify((message as any).options?.accountId)} ` +
        `(reading whatever dashboard.js's own folder selection computed)`,
      );
    }
    return ipcRenderer.invoke("inboxpie:rpc", message);
  },
  onMessage: {
    addListener(listener: RuntimeListener) {
      runtimeListeners.push(listener);
    },
    removeListener(listener: RuntimeListener) {
      const index = runtimeListeners.indexOf(listener);
      if (index >= 0) runtimeListeners.splice(index, 1);
    },
  },
};

contextBridge.exposeInMainWorld("browser", {
  runtime: browserRuntime,
});

contextBridge.exposeInMainWorld("inboxpie", {
  // browser.runtime-style RPC (used by dashboard.js)
  invoke: browserRuntime.sendMessage,

  setActiveProvider: (providerId: string): Promise<{ success: boolean }> => {
    console.log(`[preload] setActiveProvider → ${providerId}`);
    return ipcRenderer.invoke("inboxpie:rpc", { action: "setActiveProvider", providerId })
      .then((r) => { console.log(`[preload] setActiveProvider(${providerId}) resolved`, r); return r; });
  },

  // "Active account" — the resume/multi-account concept, distinct from "active provider"
  // (always imap). Used by the account switcher and the resume-on-launch check.
  setActiveAccount: (accountId: string): Promise<{ success: boolean }> => {
    console.log(`[preload] setActiveAccount → ${accountId}`);
    return ipcRenderer.invoke("inboxpie:rpc", { action: "setActiveAccount", accountId })
      .then((r) => { console.log(`[preload] setActiveAccount(${accountId}) resolved`, r); return r; });
  },

  getResumeState: (): Promise<ResumeState | null> =>
    ipcRenderer.invoke("inboxpie:rpc", { action: "getResumeState" })
      .then((r) => { console.log(`[preload] getResumeState →`, r); return r; }),

  // Every connected account across all providers — the account switcher's list.
  getMailboxes: (): Promise<MailboxSummary[]> =>
    ipcRenderer.invoke("inboxpie:rpc", { action: "getMailboxes" }),

  // Same shape as getResumeState, but for an arbitrary (not necessarily active) account —
  // used when switching to an already-connected account via the switcher.
  getAccountResumeState: (accountId: string): Promise<ResumeState | null> => {
    console.log(`[preload] getAccountResumeState(${accountId})`);
    return ipcRenderer.invoke("inboxpie:rpc", { action: "getAccountResumeState", accountId })
      .then((r) => { console.log(`[preload] getAccountResumeState(${accountId}) →`, r); return r; });
  },

  getAccountsForProvider: (providerId: string): Promise<MailAccount[]> =>
    ipcRenderer.invoke("inboxpie:rpc", { action: "getAccountsForProvider", providerId }),

  getFoldersForAccount: (
    providerId: string,
    accountId?: string | null,
  ): Promise<FolderInfo[]> =>
    ipcRenderer.invoke("inboxpie:rpc", { action: "getFoldersForAccount", providerId, accountId }),

  // Called by shell.js after folder selection (step 3) — overrides the
  // account + folder selections for the next scan dashboard.js triggers.
  setScanOverride: (opts: {
    accountId?: string | null;
    folderSelections?: FolderSelection[];
  }): void => {
    console.log(
      `[preload] setScanOverride — accountId=${JSON.stringify(opts.accountId)} ` +
      `folders=${JSON.stringify((opts.folderSelections ?? []).map((f) => f.path))}`,
    );
    pendingScanOverride = opts;
  },
});

declare global {
  interface Window {
    browser: {
      runtime: typeof browserRuntime;
    };
    inboxpie: {
      invoke: typeof browserRuntime.sendMessage;
      setActiveProvider: (providerId: string) => Promise<{ success: boolean }>;
      setActiveAccount: (accountId: string) => Promise<{ success: boolean }>;
      getResumeState: () => Promise<ResumeState | null>;
      getMailboxes: () => Promise<MailboxSummary[]>;
      getAccountResumeState: (accountId: string) => Promise<ResumeState | null>;
      getAccountsForProvider: (providerId: string) => Promise<MailAccount[]>;
      getFoldersForAccount: (
        providerId: string,
        accountId?: string | null,
      ) => Promise<FolderInfo[]>;
      setScanOverride: (opts: {
        accountId?: string | null;
        folderSelections?: FolderSelection[];
      }) => void;
    };
  }
}
