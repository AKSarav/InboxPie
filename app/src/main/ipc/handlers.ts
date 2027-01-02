import { app, ipcMain, net, powerMonitor, type BrowserWindow } from "electron";
import { checkForUpdate } from "../updates";
import { span } from "../tracing";
import { randomUUID } from "node:crypto";

import type { MoveDeleteResult, ProgressEvent, RpcAction, ScanBatchHandler } from "../../../shared/message-record";
import { checkOllama, runAgentQuery, checkCloudModel, forgetChatThread } from "../agent/nlp-agent";
import { CLOUD_PROVIDERS, type CloudProvider, type ModelOptions } from "../agent/llm-providers";
import { listAgents, listActions, getAgent, saveAgent, deleteAgent } from "../agent/agent-store";
import { buildAgentScope } from "../agent/scope";
import { FEATURES } from "../../../shared/features";
import { validateLabel } from "../agent/label-validation";
import { renderWidget }               from "../agent/widget-renderer";
import * as analytics                 from "../analytics";
import { indexQueue }                 from "../agent/index-queue";
import { syncAllContent }             from "../agent/content-sync";
import { indexDeepSearch, isDeepSearchEnabled } from "../agent/deep-search";
import { lanceStore }                 from "../db/lance-store";
import { prewarmEmbeddingModel, terminateEmbeddingWorker, checkEmbeddingModel, isEmbeddingReady } from "../agent/embeddings";
import { prewarmRerankerModel, terminateRerankerWorker, isRerankerReady } from "../agent/reranker";
import { enrichmentDb }               from "../db/enrichment";
import { inboxPieDb }                 from "../db/inboxpie-db";
import { mailProviders }              from "../mail";
import { commitFolderSync, storeBatchThenCommit } from "../imap/sync";
import { cancelImapScans } from "../imap/cancellation";
import { explainImapError, ImapAuthError, imapFailureStatus, withConnection, withAccountConnection } from "../imap/connection";
import { countNewInInbox } from "../imap/new-mail";
import { CredentialStore as ImapCredentialStore } from "../imap/credential-store";
import { IMAP_PROVIDER_ID, makeAccountId } from "../imap/identity";
import { IMAP_PRESETS } from "../imap/presets";
import { markImapStatus, shortError } from "../imap/status";
import {
  cancelMicrosoftSignIn,
  isMicrosoftOAuthConfigured,
  signInWithDeviceCode,
  MicrosoftOAuthNotConfiguredError,
} from "../imap/microsoft-oauth";
import { encrypt as encryptSecret, decrypt as decryptSecret, mask as maskSecret } from "../security/secret-box";

// ── Active account (multi-tenancy) ──────────────────────────────────────────────
//
// Every Browse/AgentChat query is scoped to whichever
// account is "active" — resolved server-side from the `active_account_id` preference
// (set by setActiveAccount, written by the wizard's Start Scan and the account switcher),
// rather than threading an accountId through every renderer call site. This mirrors the
// existing active_mail_provider pattern exactly, just for the account dimension.

/** The active account's mailbox id (mailboxes.id), or null if none is set yet. */
function activeMailboxId(): string | null {
  return inboxPieDb.getPreference("active_account_id", null);
}

/** Same, but throws a clear error for actions that make no sense without one. */
function requireActiveMailboxId(): string {
  const id = activeMailboxId();
  if (!id) throw new Error("No account is active — connect or select an account first.");
  return id;
}

/** A session's title: its first question, on one line, cut to fit the sidebar. */
function chatTitle(question: string): string {
  const t = String(question ?? "").replace(/\s+/g, " ").trim();
  return t.length > 60 ? t.slice(0, 59).trimEnd() + "…" : (t || "New chat");
}

/**
 * A renderer-supplied list of mail ids may only name this account's mail. Returns the refusal to send back
 * when it names anything else (another account's, or nothing known), or null when every id is the account's.
 */
function foreignMailRefusal(ids: Array<string | number>): { success: false; count: 0; total: number; movedIds: []; errors: string[] } | null {
  const wanted = ids.map(String);
  if (inboxPieDb.filterMailIdsToMailbox(requireActiveMailboxId(), wanted).length === wanted.length) return null;
  return { success: false, count: 0, total: wanted.length, movedIds: [], errors: ["Some of these emails don't belong to the active account — nothing was changed."] };
}

/** Record a trash / move in Activity from what the server reported — moved all, some, or none. */
function logMove(action: "trash" | "move", where: string, total: number, r: MoveDeleteResult): void {
  const n = r.count ?? 0;
  inboxPieDb.logAction(requireActiveMailboxId(), {
    action, count: n, mailIds: r.movedIds,
    summary: `Moved ${n} of ${total} email${total === 1 ? "" : "s"} to ${where}`,
    status: n === 0 && total > 0 ? "failed" : n < total || !r.success ? "partial" : "success",
    error: r.error ?? r.errors?.join("; ") ?? null,
  });
}

type ModelSpec = { provider: string; model: string; apiKey?: string; baseUrl?: string | null; options?: ModelOptions | null };

/**
 * Which model answers, with its decrypted key. `ref` is what a chat chose: "m:<id>" for an added cloud model, an
 * Ollama model name, or an older chip ("openai:gpt-4o", matched to an added model of that provider and name). No ref
 * = the active model (`ai_active_model`: "ollama" or an id). Null when nothing usable is configured.
 */
function resolveModel(ref?: string | null): ModelSpec | null {
  const cloud = (id: string): ModelSpec | null => {
    const m = inboxPieDb.getAIModel(id);
    if (!m) return null;
    try { return { provider: m.provider, model: m.model, apiKey: decryptKey(m.apiKey), baseUrl: m.baseUrl, options: m.options as ModelOptions | null }; } catch { return null; }
  };
  const ollama = (name?: string | null): ModelSpec | null => {
    const model = name || inboxPieDb.getPreference("ai_model_ollama", null);
    return model ? { provider: "ollama", model } : null;
  };
  if (ref) {
    if (ref.startsWith("m:")) return cloud(ref.slice(2));
    const old = ref.match(/^(openai|anthropic|google):(.+)$/);
    if (old) {
      const hit = inboxPieDb.listAIModels().find((m) => m.provider === old[1] && m.model === old[2]);
      return hit ? cloud(hit.id) : null;
    }
    return ollama(ref);
  }
  const active = inboxPieDb.getPreference("ai_active_model", "ollama") ?? "ollama";
  return active === "ollama" ? ollama() : cloud(active);
}


// ── Semantic cluster definitions ───────────────────────────────────────────────

const CLUSTERS: Array<{ label: string; icon: string; keywords: string[] }> = [
  { label: "Finance",      icon: "💰", keywords: ["payment","invoice","bill","bank","credit","debit","statement","transaction","balance","money","fund","investment","loan","tax","emi","nps","mutual"] },
  { label: "Shopping",     icon: "🛍️", keywords: ["order","purchase","delivery","shipping","amazon","cart","shop","buy","receipt","product","item","refund","return","track"] },
  { label: "Travel",       icon: "✈️", keywords: ["flight","hotel","booking","ticket","reservation","travel","trip","journey","airline","airport","itinerary","visa"] },
  { label: "Work",         icon: "💼", keywords: ["meeting","project","deadline","team","report","schedule","task","office","manager","sprint","standup","review","jira","slack"] },
  { label: "Newsletters",  icon: "📰", keywords: ["newsletter","unsubscribe","weekly","digest","subscribe","edition","substack","mailchimp","campaign","edition"] },
  { label: "Social",       icon: "👥", keywords: ["friend","follow","comment","like","mention","invite","connect","profile","network","notification","twitter","linkedin","facebook"] },
  { label: "Tech",         icon: "⚙️", keywords: ["update","release","version","feature","bug","security","software","app","github","deploy","patch","vulnerability","upgrade"] },
  { label: "Healthcare",   icon: "🏥", keywords: ["appointment","prescription","doctor","health","medical","clinic","hospital","insurance","lab","test","report","consultation"] },
  { label: "Food",         icon: "🍔", keywords: ["restaurant","food","delivery","menu","zomato","swiggy","meal","doordash","order","cuisine","dining"] },
  { label: "Utilities",    icon: "⚡", keywords: ["electricity","water","gas","internet","phone","broadband","utility","provider","bill","recharge","dth","telecom"] },
  { label: "Real Estate",  icon: "🏠", keywords: ["property","rent","lease","apartment","house","mortgage","tenant","landlord","flat","listing","pg","hostel"] },
  { label: "Other",        icon: "📨", keywords: [] },
];

/** The built-in defaults seeded into the categories table (everything except "Other"). */
const DEFAULT_CATEGORIES = CLUSTERS.slice(0, -1).map((c) => ({ name: c.label, icon: c.icon, keywords: c.keywords }));

// ── API key encryption ────────────────────────────────────────────────────────
// Thin aliases over the shared secret store (src/main/security/secret-box.ts), which
// IMAP account passwords use too. Kept as local names so existing call sites read the same.

const encryptKey = encryptSecret;
const decryptKey = decryptSecret;
const maskKey    = maskSecret;


/** Stop all background work: abort chats, running IMAP syncs and the content download / Deep search job. */
export function cancelBackgroundWork(): void {
  for (const c of chatAborts.values()) { try { c.abort(); } catch { /* ignore */ } }
  try { cancelImapScans(); } catch { /* ignore */ }
  indexQueue.cancel();
}

// ── Background: content download for all mail, then Deep search ───────────────
// One job per account on `indexQueue` (one at a time across accounts). It yields to AgentChat between chunks and
// stops at the next chunk when paused, cancelled or the app quits; the next sync (or Resume) carries on.

let syncCancelGen = 0;
const pausedAccounts = new Set<string>();

// ── New mail check ──────────────────────────────────────────────────────────────
// Every few minutes (pref `new_mail_check`: "5" | "15" | "off", default "5") each account's INBOX is asked how far it
// got (imap/new-mail.ts). The account on screen gets the popup and Show runs the sync; other accounts are synced in
// the background (syncInBackground).
// Skipped while a sync or an AgentChat question runs; an offline or signed-out account just waits for the next check.
let newMailTimer: ReturnType<typeof setInterval> | null = null;

function scheduleNewMailCheck(getMainWindow: () => BrowserWindow | null): void {
  if (newMailTimer) clearInterval(newMailTimer);
  newMailTimer = null;
  const mins = Number(inboxPieDb.getPreference("new_mail_check", "5"));
  if (mins > 0) newMailTimer = setInterval(() => { void checkNewMail(getMainWindow); }, mins * 60_000);
}

async function checkNewMail(getMainWindow: () => BrowserWindow | null): Promise<void> {
  // offline (e.g. just after the Mac wakes): skip, the next tick runs once the network is back
  if (syncsRunning > 0 || chatAborts.size > 0 || !net.isOnline() || inboxPieDb.getPreference("new_mail_check", "5") === "off") return;
  const counts: Record<string, number> = {};
  for (const a of inboxPieDb.getImapAccounts()) {
    const mark = inboxPieDb.getImapSyncState(a.id, "INBOX");
    if (!mark) continue;   // never synced: nothing to compare with
    try {
      const n = await withAccountConnection(a.id, (client) => countNewInInbox(client, mark));
      if (n > 0) counts[a.id] = n;
    } catch (e) {
      console.warn(`[new-mail] ${a.id}: ${(e as Error).message}`);
    }
  }
  // The account on screen gets the popup (its Show runs the page's sync). The others are synced here, quietly, one
  // after another — their new mail is stored and waiting when the user opens them.
  const active = inboxPieDb.getPreference("active_account_id", null);
  if (active && counts[active]) getMainWindow()?.webContents.send("inboxpie:event", { action: "newMail", counts: { [active]: counts[active] } });
  for (const id of Object.keys(counts)) if (id !== active) await syncInBackground(getMainWindow, id);
}

/**
 * Sync one account that isn't on screen, the way fetchAllMail does: every chunk stored with its folder's watermark,
 * then the rest, then the text download. Never starts while another sync runs; a sync the user starts aborts this one
 * (one IMAP scan at a time — imap/cancellation.ts), and what was stored stays.
 */
async function syncInBackground(getMainWindow: () => BrowserWindow | null, accountId: string): Promise<void> {
  if (syncsRunning > 0 || chatAborts.size > 0) return;
  const imap = mailProviders.get(IMAP_PROVIDER_ID);
  if (!imap) return;
  const options = { accountId };
  syncsRunning++;
  const limit = setTimeout(() => cancelImapScans(), SYNC_TIME_LIMIT_MS);
  try {
    const result = await imap.fetchMessages(options, undefined,
      (records, wm) => storeBatchThenCommit(records, wm, (r) => populateScanDB(r, options, IMAP_PROVIDER_ID)));
    populateScanDB(result.messages, options, IMAP_PROVIDER_ID);
    for (const w of result.syncWatermarks ?? []) commitFolderSync(w.accountId, w.folder, w.uidValidity, w.maxUid);
    scheduleBackground(getMainWindow, accountId);
    console.log(`[new-mail] ${accountId}: synced in the background`);
  } catch (e) {
    console.warn(`[new-mail] ${accountId}: background sync stopped — ${(e as Error).message}`);
  } finally {
    clearTimeout(limit);
    syncsRunning--;
  }
}
let modelsWarm = false;

/** Loads the two local models once there is Deep search mail — users who never add any download nothing. */
function warmModels(): void {
  if (modelsWarm || !isDeepSearchEnabled()) return;
  modelsWarm = true;
  void prewarmEmbeddingModel((st) => { if (st.phase === "error") { modelsWarm = false; console.warn("[deep-search] embedding model:", st.error); } });
  void prewarmRerankerModel();
}

/** `restart`: stop this account's job at its next chunk and queue a fresh one (a running job still reports busy). */
function scheduleBackground(getMainWindow: () => BrowserWindow | null, mailboxId: string, restart = false): void {
  if (pausedAccounts.has(mailboxId)) return;
  if (restart) indexQueue.cancel(mailboxId);
  else if (indexQueue.isBusy(mailboxId)) return;
  const notify = () => emitProgress(getMainWindow(), { action: "indexStatusChanged", accountId: mailboxId });
  const cancelled = () => indexQueue.cancelRequested;
  const deepSearch = async () => {
    if (!isDeepSearchEnabled() || !inboxPieDb.getDeepSearchMails(mailboxId, 1).length && !inboxPieDb.getRemovedDeepSearchIds(mailboxId).length) return;
    warmModels();
    const n = await indexDeepSearch(mailboxId, cancelled);
    if (n) notify();
  };
  void indexQueue.enqueue(mailboxId, async () => {
    try {
      await deepSearch();   // picks first — they are small, and embed from metadata until their bodies arrive
      const r = await syncAllContent(mailboxId, cancelled, {
        isChatBusy: () => chatAborts.size > 0 || syncsRunning > 0,   // a question or a mail sync goes first
        onChunk: async () => { notify(); await deepSearch(); },
      });
      const left = inboxPieDb.getMailsMissingBody(mailboxId, 1).length ? "more to read" : "up to date";
      console.log(`[content] ${mailboxId}: stored ${r.stored}, failed ${r.failed}, ${left}${r.stopped ? ` — stopped: ${r.stopped} (resumes on the next sync)` : cancelled() ? " — paused or cancelled" : ""}`);
    } catch (e) {
      if (e instanceof ImapAuthError) notifyAuthRequired(getMainWindow(), e);
      else console.warn(`[content] ${mailboxId}:`, (e as Error).message);
    }
    notify();
  });
}

// ── IPC handlers ───────────────────────────────────────────────────────────────

// One abort controller per chat SESSION — a chat running in one account is not stopped by another account's chat.
const chatAborts = new Map<string, AbortController>();
/** Mail syncs in flight — the background text download waits for them, so the two never compete for one server. */
let syncsRunning = 0;
/** An incremental sync (it continues from a saved position) that takes longer is stopped and the saved mail shown. */
const SYNC_TIME_LIMIT_MS = 5 * 60_000;

export function registerIpcHandlers(getMainWindow: () => BrowserWindow | null): void {
  // Every account gets its own starting Groups once, so they appear as editable rows in Settings.
  try { for (const mb of inboxPieDb.getMailboxes()) inboxPieDb.seedDefaultCategories(mb.id, DEFAULT_CATEGORIES); } catch { /* non-fatal */ }
  // Apple Mail and Thunderbird are no longer supported: remove InboxPie's copy of those accounts, once.
  try {
    const n = inboxPieDb.removeLocalMailboxes();
    if (n) console.log(`[inboxpie] removed ${n} Apple Mail / Thunderbird account(s) — InboxPie reads mail over IMAP only now`);
  } catch (e) { console.warn("[inboxpie] could not remove local accounts:", (e as Error).message); }
  // A newer InboxPie? Shortly after launch, then daily (pref `update_check`, Settings → Updates). Never blocks startup.
  const updateCheck = async () => {
    if (inboxPieDb.getPreference("update_check", "on") === "off" || !net.isOnline()) return;
    const u = await checkForUpdate(app.getVersion());
    if (u) getMainWindow()?.webContents.send("inboxpie:event", { action: "updateAvailable", current: app.getVersion(), ...u });
  };
  setTimeout(() => { void updateCheck(); }, 10_000);
  setInterval(() => { void updateCheck(); }, 24 * 60 * 60_000);
  // New mail: a cheap inbox check on a timer (Settings → New mail), and once right after the Mac wakes.
  scheduleNewMailCheck(getMainWindow);
  powerMonitor.on("resume", () => setTimeout(() => { void checkNewMail(getMainWindow); }, 15_000));
  // Content download + Deep search carry on from where they stopped — after the first screen has loaded.
  setTimeout(() => {
    for (const mb of inboxPieDb.getMailboxes()) if (mb.id.startsWith("im_")) scheduleBackground(getMainWindow, mb.id);
  }, 15_000);
  // Restore the active mail provider from the last session.
  try {
    const saved = inboxPieDb.getPreference("active_mail_provider", null);
    if (saved) mailProviders.setActive(saved);
  } catch { /* unknown provider or first run — keep default */ }

  const handleRpc = async (_event: unknown, message: RpcAction) => {
    const provider = mailProviders.getActive();

    switch (message.action) {
      // ── Discovery ─────────────────────────────────────────────────────────────

      case "getAccounts":
        return provider.getAccounts();

      case "listFoldersForScan": {
        let folders: Awaited<ReturnType<typeof provider.getFolders>>;
        const isImap = provider.id === IMAP_PROVIDER_ID;
        // The status line is a single global line: whoever announces "working" owns it
        // until it finishes, and must always close it. This action used to rely on the
        // NEXT action (the scan) to emit "ok" — but the scan no longer lists folders
        // first, so the "Finding your folders…" spinner had nothing left to stop it
        // and sat there forever. Announce and close, here.
        if (isImap) emitStatus(getMainWindow(), "working", "Finding your folders…");
        let fellBackToLocal = false;
        try {
          folders = await provider.getFolders(message.accountId ?? null);
        } catch (e) {
          // Local first: when the server can't be reached (sign-in expired, offline) the folders already
          // scanned are still known, so list those and let the user keep working with their stored mail.
          const local = storedFolders(provider.id, message.accountId ?? null);
          if (!local.length) throw e;
          if (e instanceof ImapAuthError) notifyAuthRequired(getMainWindow(), e);
          else emitStatus(getMainWindow(), "warn", `Couldn't reach the mail server — using ${local.length} saved folder${local.length === 1 ? "" : "s"}.`);
          console.warn(`[IPC] listFoldersForScan: ${(e as Error).message} — listing ${local.length} locally stored folder(s)`);
          folders = local;
          fellBackToLocal = true;
        }
        if (isImap && !fellBackToLocal) {
          emitStatus(
            getMainWindow(),
            "ok",
            `${folders.length} folder${folders.length === 1 ? "" : "s"} found`,
          );
        }
        // Merge scan/index status from SQLite so the UI can show which folders
        // have already been scanned and whether metadata or body was indexed.
        const dbStats = inboxPieDb.getFolderStats();
        const dbByKey = new Map(dbStats.map((s) => [`${s.mailboxId}||${s.name}`, s]));
        return folders.map((f) => {
          const db = dbByKey.get(`${f.accountId}||${f.name}`);
          return {
            ...f,
            isScanned:        !!db && db.mailCount > 0,
            isIndexedMeta:    !!db && db.indexedMetaCount > 0,
            isIndexedBody:    !!db && db.indexedBodyCount > 0,
            lastScanned:      db?.lastScanned ?? null,
            indexedMetaCount: db?.indexedMetaCount ?? 0,
            indexedBodyCount: db?.indexedBodyCount ?? 0,
            mailCount:        db?.mailCount ?? f.totalCount ?? 0,
          };
        });
      }

      case "listFolders": {
        const folders = await provider.getFolders(message.accountId);
        return folders.map((f) => ({
          path:        f.path,
          name:        f.name,
          accountId:   f.accountId,
          displayPath: `${f.accountName} — ${f.path}`,
        }));
      }

      // ── Scan ──────────────────────────────────────────────────────────────────

      // The mail already stored for these folders, straight from the DB — the dashboard shows it at once and the
      // server sync (fetchAllMail) only adds what is new. IMAP only: the local providers read from disk anyway.
      case "getSavedMail": {
        if (provider.id !== IMAP_PROVIDER_ID) return [];
        const sel = message.options?.folderSelections?.length
          ? message.options.folderSelections
          : localSelections(message.options?.accountId ?? null);
        return inboxPieDb.getMailRecords(sel);
      }

      case "fetchAllMail": {
        const mainWindow = getMainWindow();
        const scanId = message.options?.scanId;
        console.log(
          `[IPC] fetchAllMail scanId=${scanId}: activeProvider=${provider.id} options.accountId=${JSON.stringify(message.options?.accountId)} ` +
          `folders=${JSON.stringify((message.options?.folderSelections ?? []).map((f) => f.path))}`,
        );
        let result: Awaited<ReturnType<typeof provider.fetchMessages>>;
        let canResume = false;
        const cancelGen = syncCancelGen;   // changes when the user switches account mid-sync (cancelSync)
        if (provider.id === IMAP_PROVIDER_ID) {
          const saved = inboxPieDb.getMailCount(message.options?.accountId ?? undefined);
          // Say what the scan will actually do. "Checking the server for new ones" is
          // only true when there is a sync position to continue from — without one the
          // scan re-downloads the whole mailbox, and the user is left watching a
          // spinner with no idea why it takes minutes.
          const selections = message.options?.folderSelections ?? [];
          canResume = selections.length > 0 &&
            selections.every((s) => inboxPieDb.canResumeFolder(s.accountId, s.path));
          emitStatus(mainWindow, "working", saved === 0
            ? "First sync — fetching your mail from the server…"
            : canResume
              ? `Loaded ${saved.toLocaleString()} saved mails — checking the server for new ones…`
              : `Loaded ${saved.toLocaleString()} saved mails — re-downloading the mailbox (the sync position was lost, one time only)…`);
        }
        // IMAP stores each chunk of the scan as it arrives (and moves that folder's watermark with it), so a
        // dropped connection or a cancel loses one chunk, not the whole scan.
        let streamed = 0;
        let saveFailed = false;
        const onBatch: ScanBatchHandler | undefined = provider.id === IMAP_PROVIDER_ID
          ? (records, wm) => {
              try {
                storeBatchThenCommit(records, wm, (r) => populateScanDB(r, message.options ?? {}, provider.id));
              } catch (err) { saveFailed = true; throw err; }
              streamed += records.length;
            }
          : undefined;
        // A time limit for syncs that only check for new mail; a first or full download reports progress and may run long.
        let timedOut = false;
        const limit = provider.id === IMAP_PROVIDER_ID && canResume
          ? setTimeout(() => { timedOut = true; cancelImapScans(); }, SYNC_TIME_LIMIT_MS)
          : null;
        syncsRunning++;
        try {
          result = await provider.fetchMessages(message.options ?? {}, (count) => {
            emitProgress(mainWindow, { action: "progress", count, scanId });
          }, onBatch);
        } catch (e) {
          // Local first: a failed sync (expired sign-in, offline, server down) must never blank the dashboard
          // when mail is already stored. Serve the DB; for a dead login also tell the UI to offer a re-login.
          if (provider.id !== IMAP_PROVIDER_ID) throw e;
          const selections = message.options?.folderSelections?.length
            ? message.options.folderSelections
            : localSelections(message.options?.accountId ?? (e instanceof ImapAuthError ? e.accountId : null));
          const stored = inboxPieDb.getMailRecords(selections);
          if (cancelGen !== syncCancelGen) return { messages: stored, total: stored.length, accounts: [] };   // the user left; say nothing
          if (!stored.length) throw e;
          if (e instanceof ImapAuthError) notifyAuthRequired(getMainWindow(), e);
          else if (timedOut) emitStatus(getMainWindow(), "warn", `The mail server took longer than ${SYNC_TIME_LIMIT_MS / 60_000} minutes — showing ${stored.length.toLocaleString()} saved mails. The next sync carries on from here.`);
          else if (saveFailed) emitStatus(getMainWindow(), "warn", `Couldn't save the new mail locally — showing ${stored.length.toLocaleString()} saved mails.`);
          else emitStatus(getMainWindow(), "warn", `Couldn't reach the mail server — showing ${stored.length.toLocaleString()} saved mails.`);
          console.warn(`[IPC] fetchAllMail scanId=${scanId}: ${(e as Error).message} — serving ${stored.length} stored mail(s)`);
          return { messages: stored, total: stored.length, accounts: [] };
        } finally {
          if (limit) clearTimeout(limit);
          syncsRunning--;
        }
        console.log(`[IPC] fetchAllMail scanId=${scanId} result: ${result.messages.length} message(s), ${result.accounts?.length ?? 0} account(s)`);

        // IMAP syncs incrementally (only UIDs past the stored watermark), so `result.messages`
        // is just what arrived since last time. Persist it now, then answer from the DB so the
        // dashboard always gets the complete mailbox — local rows plus whatever was new.
        if (provider.id === IMAP_PROVIDER_ID) {
          try {
            populateScanDB(result.messages, message.options ?? {}, provider.id);
          } catch (e) {
            console.error("[inboxpie-db] scan persist failed:", e);
            emitStatus(mainWindow, "warn", "Fetched new mail but couldn't save it locally.");
            // The watermarks are NOT committed: the mail they describe did not make it
            // to disk, so the next sync must fetch that range again.
            return result; // DB state is uncertain — fall back to the (partial) fetched set
          }
          // The mail is stored — NOW the watermarks may be written. A watermark is a
          // promise ("everything up to this UID is stored locally"), so it must never be
          // written before the mail it describes: an app that quits between the two
          // would leave the folder looking synced while it is empty, and every later
          // sync would skip it (the account would come back with one or two mails).
          for (const w of result.syncWatermarks ?? []) {
            commitFolderSync(w.accountId, w.folder, w.uidValidity, w.maxUid);
          }
          const accountIds = (result.accounts ?? []).map((a) => a.id);
          for (const id of accountIds) scheduleBackground(getMainWindow, id);   // new mail: download its text, Deep search rules pick it up
          const selections = message.options?.folderSelections?.length
            ? message.options.folderSelections
            : inboxPieDb.getMailboxes()
                .filter((mb) => accountIds.includes(mb.id))
                .flatMap((mb) => inboxPieDb.getFolderNamesForMailbox(mb.id).map((p) => ({ accountId: mb.id, path: p })));
          const stored = inboxPieDb.getMailRecords(selections);
          const newCount = streamed + result.messages.length;
          console.log(`[IPC] fetchAllMail scanId=${scanId}: ${newCount} new, serving ${stored.length} from DB`);
          if (cancelGen === syncCancelGen) emitStatus(mainWindow, "ok", newCount
            ? `Up to date — ${newCount.toLocaleString()} new, ${stored.length.toLocaleString()} mails loaded.`
            : `Up to date — ${stored.length.toLocaleString()} mails loaded, nothing new.`);
          return { ...result, messages: stored, total: stored.length };
        }
        return result;
      }

      // ── Actions ───────────────────────────────────────────────────────────────

      case "deleteMessages": {
        const mainWindow = getMainWindow();
        const notYours = foreignMailRefusal(message.messageIds);
        if (notYours) return notYours;
        const result = await provider.deleteMessages(message.messageIds);
        logMove("trash", "Trash", message.messageIds.length, result);
        if (result.success && result.count != null && result.total != null) {
          emitProgress(mainWindow, { action: "deleteProgress", moved: result.count, total: result.total });
        }
        return result;
      }

      case "moveMessagesToFolder": {
        const mainWindow = getMainWindow();
        const notYours = foreignMailRefusal(message.messageIds);
        if (notYours) return notYours;
        const result = await provider.moveMessagesToFolder(
          message.messageIds,
          message.accountId,
          message.folderPath,
          (moved, total) => { emitProgress(mainWindow, { action: "moveProgress", moved, total }); },
        );
        logMove("move", `"${message.folderPath}"`, message.messageIds.length, result);
        return result;
      }

      case "getTrashFolder":
        return null;

      // ── Provider management ───────────────────────────────────────────────────

      case "setActiveProvider":
        console.log(`[IPC] setActiveProvider: ${mailProviders.getActive().id} → ${message.providerId}`);
        mailProviders.setActive(message.providerId);
        inboxPieDb.setPreference("active_mail_provider", message.providerId);
        console.log(`[IPC] setActiveProvider done — active provider is now "${mailProviders.getActive().id}"`);
        return { success: true };

      // ── Resume: skip the wizard when a previously-connected account already has data ──

      case "setActiveAccount":
        console.log(`[IPC] setActiveAccount: ${inboxPieDb.getPreference("active_account_id", null)} → ${message.accountId}`);
        inboxPieDb.setPreference("active_account_id", message.accountId);
        try { inboxPieDb.seedDefaultCategories(String(message.accountId), DEFAULT_CATEGORIES); } catch { /* non-fatal */ }
        console.log(`[IPC] setActiveAccount done — active_account_id is now "${inboxPieDb.getPreference("active_account_id", null)}"`);
        return { success: true };

      case "getMailboxes": {
        // The account switcher shows each remote account's connection status and last sync
        // time as subtext. `canModify` says whether the provider can move messages
        // on the server, so the review modal can disable the move actions where they
        // cannot work rather than failing after the click.
        const imapAccounts = new Map(inboxPieDb.getImapAccounts().map((a) => [a.id, a]));
        return inboxPieDb.getMailboxes().map((m) => {
          const canModify = mailProviders.get(m.mailProvider)?.supportsMailActions === true;
          if (m.mailProvider !== IMAP_PROVIDER_ID) return { ...m, canModify };
          const acct = imapAccounts.get(m.id);
          if (!acct) return { ...m, canModify };
          return {
            ...m,
            canModify,
            sync: {
              status: acct.syncStatus ?? "unknown",
              lastSyncedAt: acct.lastSyncedAt ?? null,
              lastError: acct.lastError ?? null,
              checkedAt: acct.statusCheckedAt ?? null,
            },
          };
        });
      }

      case "getAccountOverview": {
        // Every account the user already has, for the "choose an account" screen.
        //
        // Two sources, because an account can exist in either: the `mailboxes` table
        // (set up in InboxPie) and `imap_accounts` (connected — its credential is saved).
        // A reset deletes the mailbox row but KEEPS the IMAP credential, so the account
        // the user just cleared still belongs here and can be scanned again without
        // re-entering the password.
        const imapAccounts = inboxPieDb.getImapAccounts();
        const imapById = new Map(imapAccounts.map((a) => [a.id, a]));
        const out: import("../../../shared/message-record").AccountOverview[] = [];

        for (const m of inboxPieDb.getMailboxes()) {
          const acct = imapById.get(m.id);
          const mailCount = inboxPieDb.getMailCount(m.id);
          out.push({
            id: m.id,
            name: m.name,
            mailProvider: m.mailProvider,
            presetId: acct?.providerId ?? null,
            canModify: mailProviders.get(m.mailProvider)?.supportsMailActions === true,
            scanned: mailCount > 0,
            mailCount,
            sync: acct
              ? {
                  status: acct.syncStatus ?? "unknown",
                  lastSyncedAt: acct.lastSyncedAt ?? null,
                  lastError: acct.lastError ?? null,
                  checkedAt: acct.statusCheckedAt ?? null,
                }
              : undefined,
          });
        }

        // Connected but never scanned — no mailbox row yet, so it is not in the list above.
        for (const a of imapAccounts) {
          if (out.some((o) => o.id === a.id)) continue;
          out.push({
            id: a.id,
            name: a.displayName || a.email,
            mailProvider: IMAP_PROVIDER_ID,
            presetId: a.providerId ?? null,
            canModify: true,
            scanned: false,
            mailCount: 0,
            sync: {
              status: a.syncStatus ?? "unknown",
              lastSyncedAt: a.lastSyncedAt ?? null,
              lastError: a.lastError ?? null,
              checkedAt: a.statusCheckedAt ?? null,
            },
          });
        }

        return out;
      }

      /** Same shape as getResumeState, for an arbitrary (not necessarily active) account — the account switcher. */
      case "getAccountResumeState": {
        const accountId = message.accountId;
        const mailbox = inboxPieDb.getMailbox(accountId);
        if (!mailbox) { console.log(`[IPC] getAccountResumeState(${accountId}): no such mailbox`); return null; }
        const mc = inboxPieDb.getMailCount(accountId);
        if (mc === 0) { console.log(`[IPC] getAccountResumeState(${accountId}): mailbox exists but has 0 mails`); return null; }
        const folderNames = inboxPieDb.getFolderNamesForMailbox(accountId);
        if (!folderNames.length) { console.log(`[IPC] getAccountResumeState(${accountId}): ${mc} mails but no folders recorded`); return null; }
        console.log(`[IPC] getAccountResumeState(${accountId}): provider=${mailbox.mailProvider} mails=${mc} folders=${JSON.stringify(folderNames)}`);
        return {
          accountId,
          providerId: mailbox.mailProvider,
          folderSelections: folderNames.map((path) => ({ accountId, path })),
        };
      }

      /**
       * Null means "show the wizard" (first run, or the remembered account was removed).
       * Non-null replays the exact shape the wizard's own Start Scan button already
       * produces (setScanOverride's payload) — folderSelections come from the `folders`
       * table, i.e. whatever was scanned last time, not a fresh pick.
       */
      case "getResumeState": {
        const accountId = inboxPieDb.getPreference("active_account_id", null);
        if (!accountId) return null;
        const mailbox = inboxPieDb.getMailbox(accountId);
        if (!mailbox) return null; // account was removed since
        if (inboxPieDb.getMailCount(accountId) === 0) return null; // connected but never scanned
        const folderNames = inboxPieDb.getFolderNamesForMailbox(accountId);
        if (!folderNames.length) return null;
        return {
          accountId,
          providerId: mailbox.mailProvider,
          folderSelections: folderNames.map((path) => ({ accountId, path })),
        };
      }

      case "getAccountsForProvider": {
        const p = mailProviders.get(message.providerId);
        if (!p) throw new Error(`Unknown provider: ${message.providerId}`);
        return p.getAccounts();
      }

      case "getFoldersForAccount": {
        const p = mailProviders.get(message.providerId);
        if (!p) throw new Error(`Unknown provider: ${message.providerId}`);
        return p.getFolders(message.accountId ?? null);
      }


      // ── IMAP accounts ────────────────────────────────────────────────────────

      case "imapListPresets":
        return IMAP_PRESETS;

      case "imapTestConnection": {
        const { host, port, secure, email, password } = message;
        try {
          const folders = await withConnection({ email, host, port, secure, password }, (client) => client.list());
          return { success: true, folderCount: folders.length };
        } catch (e) {
          return { success: false, error: explainImapError(e) };
        }
      }

      case "imapAddAccount": {
        const { preset, host, port, secure, email, password, displayName } = message;
        try {
          await withConnection({ email, host, port, secure, password }, (client) => client.list());
        } catch (e) {
          return { success: false, error: explainImapError(e, preset) };
        }

        const accountId = makeAccountId(host, email);
        ImapCredentialStore.save(
          { id: accountId, email, host, port, secure, providerId: preset ?? null, displayName: displayName ?? email },
          password,
        );

        let folders: import("../../../shared/message-record").FolderInfo[] = [];
        try {
          folders = (await mailProviders.get("imap")?.getFolders(accountId)) ?? [];
        } catch (e) {
          // The account is saved even if this first folder listing fails — the user can
          // retry from the Accounts page rather than having to re-enter credentials.
          // The account is not usable either way, so say so on the account itself.
          markImapStatus(accountId, "error", shortError(e));
          return { success: true, accountId, folders: [], error: (e as Error).message };
        }
        return { success: true, accountId, folders };
      }

      case "imapListAccounts":
        return ImapCredentialStore.list();

      case "getAccountStats":
        return inboxPieDb.getAccountStats();

      case "imapRemoveAccount": {
        await ImapCredentialStore.delete(message.accountId);
        return { success: true };
      }

      case "imapMsOAuthStatus":
        return { configured: isMicrosoftOAuthConfigured() };

      case "imapMsStartDeviceCode": {
        if (!isMicrosoftOAuthConfigured()) {
          return { success: false, error: new MicrosoftOAuthNotConfiguredError().message };
        }
        const win = getMainWindow();
        try {
          const signIn = await signInWithDeviceCode((code) => {
            win?.webContents.send("inboxpie:event", {
              action: "imapOAuthDeviceCode",
              userCode: code.userCode,
              verificationUri: code.verificationUri,
              message: code.message,
              expiresIn: code.expiresIn,
            });
          });

          const accountId = makeAccountId("outlook.office365.com", signIn.email);
          ImapCredentialStore.saveOAuthAccount({
            id: accountId,
            email: signIn.email,
            host: "outlook.office365.com",
            port: 993,
            secure: true,
            providerId: "outlook",
            displayName: signIn.email,
            oauthAccountId: signIn.homeAccountId,
          });

          let folders: import("../../../shared/message-record").FolderInfo[] = [];
          try {
            folders = (await mailProviders.get("imap")?.getFolders(accountId)) ?? [];
          } catch (e) {
            // Signed in and saved even if this first folder listing fails — same
            // fallback as the password path (imapAddAccount above).
            return { success: true, accountId, email: signIn.email, folders: [], error: (e as Error).message };
          }
          return { success: true, accountId, email: signIn.email, folders };
        } catch (e) {
          return { success: false, error: (e as Error).message };
        }
      }

      // Sign an existing Microsoft account in again (refresh token expired/revoked, or the token is rejected).
      // Same device-code flow as adding the account, but it must land on THE SAME account — a different
      // Microsoft login would otherwise silently re-point this account at someone else's mailbox.
      case "imapMsReauth": {
        const acct = ImapCredentialStore.getAccount(message.accountId);
        if (!acct) return { success: false, error: "That account no longer exists." };
        if (acct.authType !== "oauth_microsoft") return { success: false, error: "This account does not use Microsoft sign-in." };
        if (!isMicrosoftOAuthConfigured()) return { success: false, error: new MicrosoftOAuthNotConfiguredError().message };
        const win = getMainWindow();
        try {
          const signIn = await signInWithDeviceCode((code) => {
            win?.webContents.send("inboxpie:event", {
              action: "imapOAuthDeviceCode",
              userCode: code.userCode, verificationUri: code.verificationUri,
              message: code.message, expiresIn: code.expiresIn,
            });
          });
          if (signIn.email.toLowerCase() !== acct.email.toLowerCase()) {
            return { success: false, error: `You signed in as ${signIn.email}, but this account is ${acct.email}. Sign in with ${acct.email}.` };
          }
          ImapCredentialStore.saveOAuthAccount({
            id: acct.id, email: acct.email, host: acct.host, port: acct.port, secure: acct.secure,
            providerId: acct.providerId, displayName: acct.displayName, oauthAccountId: signIn.homeAccountId,
          });
          // Prove the new token actually opens the mailbox — otherwise the user would be bounced back here.
          try {
            await mailProviders.get("imap")?.getFolders(acct.id);
          } catch (e) {
            markImapStatus(acct.id, "error", shortError(e));
            return { success: false, error: `Signed in, but the mail server still refused the connection: ${(e as Error).message}` };
          }
          return { success: true };
        } catch (e) {
          return { success: false, error: (e as Error).message };
        }
      }

      // Replace the stored password / app password of an existing account, after checking it works.
      case "imapUpdatePassword": {
        const acct = ImapCredentialStore.getAccount(message.accountId);
        if (!acct) return { success: false, error: "That account no longer exists." };
        const password = String(message.password ?? "");
        if (!password) return { success: false, error: "Enter the password." };
        try {
          await withConnection(
            { email: acct.email, host: acct.host, port: acct.port, secure: acct.secure, password },
            (client) => client.list(),
          );
        } catch (e) {
          // The saved password no longer works — record it on the account so the switcher
          // shows "Sign-in expired" instead of a cheerful "Connected" that is a lie.
          markImapStatus(acct.id, imapFailureStatus(e), shortError(e));
          return { success: false, error: explainImapError(e, acct.providerId ?? undefined) };
        }
        ImapCredentialStore.save(
          { id: acct.id, email: acct.email, host: acct.host, port: acct.port, secure: acct.secure, providerId: acct.providerId, displayName: acct.displayName },
          password,
        );
        // The new password works — the account is reachable again.
        markImapStatus(acct.id, "ok");
        return { success: true };
      }

      case "imapMsCancelDeviceCode":
        cancelMicrosoftSignIn();
        return { success: true };

      // ── Enrichment ────────────────────────────────────────────────────────────

      case "enrichMessages": {
        const msgs = (message as any).messages ?? [];
        const enrichMailbox = requireActiveMailboxId();
        const win  = getMainWindow();
        win?.webContents.send("inboxpie:event", { action: "enrichmentStarted", total: msgs.length });
        setImmediate(() => {
          try {
            const stats = enrichmentDb.populate(enrichMailbox, msgs);
            getMainWindow()?.webContents.send("inboxpie:event", {
              action: "enrichmentDone",
              senders: stats.senders, domains: stats.domains, edges: stats.edges,
              indexedMessages: stats.indexedMessages, totalMessages: msgs.length,
            });
          } catch (e) { console.error("[enrichment] populate failed:", e); }
        });
        return { queued: true };
      }

      case "searchSenders":
        return enrichmentDb.searchSenders(requireActiveMailboxId(), (message as any).query ?? "", (message as any).limit ?? 200);

      case "topDomains":
        return enrichmentDb.topDomains(requireActiveMailboxId(), (message as any).limit ?? 50);

      // ── SmartSearch chat ──────────────────────────────────────────────────────

      // Installed models plus the names the user added in Settings (tested before saving, e.g. :cloud models).
      case "checkOllama": {
        const res = await checkOllama();
        let custom: string[] = [];
        try { custom = JSON.parse(inboxPieDb.getPreference("ollama_custom_models", "[]") || "[]"); } catch { /* bad pref: none */ }
        return { ...res, custom, models: [...res.models, ...custom.filter((m) => !res.models.includes(m))] };
      }

      case "chatQuery": {
        const { userMessage, sessionId: askedSession, accountId: askedAccount, model, modelChip, agentId } = message as any;
        const win = getMainWindow();
        // The account is fixed NOW — a reply that lands after the user switched accounts still belongs to this one.
        const chatMailbox = requireActiveMailboxId();
        // The page says which account it asked from; if the user switched in between, do not answer in the wrong one.
        if (askedAccount && askedAccount !== chatMailbox) throw new Error("The active account changed — ask again.");

        // The session: a known id of THIS account continues it (its saved transcript is the history — the page's own
        // copy is not trusted); a new id starts a session that is saved with its first answer.
        const sessionId = String(askedSession ?? "").trim();
        if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error("A chat needs a session id.");
        const saved = inboxPieDb.getChatSession(chatMailbox, sessionId);
        const history = (saved?.messages ?? []).map((m) => ({ role: m.role, content: m.content }));

        chatAborts.get(sessionId)?.abort();                // asking again in a session replaces its running question
        const controller = new AbortController();
        chatAborts.set(sessionId, controller);
        const { signal } = controller;

        // The model this chat picked with "/", else the active one. Keys are decrypted here and never leave the main
        // process. For Ollama the page sends the model it picked when none is saved yet.
        const spec = modelChip
          ? resolveModel(modelChip)
          : (resolveModel() ?? (model ? { provider: "ollama", model: String(model) } : null));
        if (!spec) {
          throw new Error(modelChip
            ? "The model this chat uses was removed — pick another with /."
            : "No AI model is set up — add one in Settings.");
        }

        // Every question searches all mail of the active account.
        const chatScope = buildAgentScope(chatMailbox);
        console.log(`[Chat] scope: all mail of ${chatMailbox} (${chatScope.ids.size} emails)`);

        try {
          // One trace per question: everything below (graph nodes, DB, SQL, tools, LLM calls) nests under this span.
          const response = await span("chatQuery", () => runAgentQuery(
            userMessage,
            history,
            spec.model,
            (ev) => { emitProgress(win, { ...(ev as any), sessionId, accountId: chatMailbox }); },
            signal,
            spec.provider,
            spec.apiKey,
            FEATURES.agents ? getAgent(chatMailbox, agentId) : null,   // personas are held back — the primary prompt stays untouched
            chatScope,
            sessionId,
            { baseUrl: spec.baseUrl, options: spec.options },
          ), { "chat.question": String(userMessage), "chat.model": `${spec.provider}/${spec.model}`, "chat.mailbox": chatMailbox });
          // html_widget → pass the model's raw HTML through for sandboxed-iframe rendering.
          // Everything else → server-rendered templated widget HTML.
          const isHtmlWidget = response.response_type === "html_widget" && !!response.widget_html;
          const widgetHtml = isHtmlWidget ? "" : renderWidget(response);
          const htmlWidget = isHtmlWidget ? String(response.widget_html) : "";

          inboxPieDb.saveChatTurn(chatMailbox, sessionId, {
            title: chatTitle(userMessage), agentId: agentId ?? null, modelChip: modelChip ?? null,
            tags: [],
            user: String(userMessage),
            assistant: {
              content: response.answer_text || "No response.",
              meta: {
                thinking: response.thinking ?? "", steps: (response as any).agentSteps ?? [],
                responseType: response.response_type, widgetHtml, htmlWidget,
                sources: response.sources ?? null,
                selections: response.selections ?? null,
              },
            },
          });
          return isHtmlWidget ? { ...response, htmlWidget, sessionId } : { ...response, widgetHtml, sessionId };
        } finally {
          if (chatAborts.get(sessionId) === controller) chatAborts.delete(sessionId);
        }
      }

      case "getSourceMails": {
        const ids = Array.isArray((message as any).ids) ? (message as any).ids.map(String).slice(0, 20000) : [];
        return inboxPieDb.getSourceMails(requireActiveMailboxId(), ids);
      }

      // Account switch or reset: stop the running sync (chunks already stored stay) and clear its banner,
      // so the next account's sync isn't queued behind it.
      case "cancelSync": {
        syncCancelGen++;
        cancelImapScans();
        emitStatus(getMainWindow(), "clear", "");
        return { ok: true };
      }

      case "cancelChatQuery": {
        const sid = String((message as any).sessionId ?? "");
        chatAborts.get(sid)?.abort();
        return { cancelled: true };
      }

      // ── Chat sessions (the right-hand history list) — every one is checked against the active account ──

      case "listChatSessions":
        return inboxPieDb.listChatSessions(requireActiveMailboxId());

      case "getChatSession": {
        const session = inboxPieDb.getChatSession(requireActiveMailboxId(), String((message as any).sessionId ?? ""));
        if (!session) throw new Error("That chat session isn't available in this account.");
        return session;
      }

      case "renameChatSession": {
        const title = String((message as any).title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
        if (!title) return { success: false, error: "A title is needed" };
        return { success: inboxPieDb.renameChatSession(requireActiveMailboxId(), String((message as any).sessionId ?? ""), title) };
      }

      case "deleteChatSession": {
        const sid = String((message as any).sessionId ?? "");
        const ok = inboxPieDb.deleteChatSession(requireActiveMailboxId(), sid);
        if (ok) { chatAborts.get(sid)?.abort(); await forgetChatThread(sid); }
        return { success: ok };
      }

      case "clearChatSessions": {
        for (const sid of inboxPieDb.deleteAllChatSessions(requireActiveMailboxId())) {
          chatAborts.get(sid)?.abort();
          await forgetChatThread(sid);
        }
        return { success: true };
      }

      // ── Agent Hub (AgentChat personas) ────────────────────────────────────────

      case "getFeatures":
        return FEATURES;

      case "listAgents":
        // the picker's agents plus the page actions (kind "action": the page runs them, the picker leaves them out)
        return FEATURES.agents ? [...listAgents(requireActiveMailboxId()), ...listActions()] : [];

      case "saveAgent":
        if (!FEATURES.agents) return { success: false, error: "Agents are not enabled in this version" };
        return saveAgent(requireActiveMailboxId(), (message as any).agent ?? {});

      case "deleteAgent":
        if (!FEATURES.agents) return { success: false, error: "Agents are not enabled in this version" };
        return deleteAgent(requireActiveMailboxId(), String((message as any).id ?? ""));

      // ── AI provider settings (BYOK) ───────────────────────────────────────────

      case "getAISettings": {
        // Keys are only ever shown masked; the renderer never receives one.
        const models = inboxPieDb.listAIModels().map((m) => {
          let maskedKey = "••••••••";
          try { maskedKey = maskKey(decryptKey(m.apiKey)); } catch { /* unreadable — keep the mask */ }
          return { id: m.id, provider: m.provider, model: m.model, baseUrl: m.baseUrl, maskedKey };
        });
        return {
          active: inboxPieDb.getPreference("ai_active_model", "ollama") || "ollama",
          ollamaModel: inboxPieDb.getPreference("ai_model_ollama", null) || "",
          models,
        };
      }

      // Add a model, or edit one (`id` given). A blank key on edit keeps the stored key.
      case "saveAIModel": {
        const { id, provider: p, model: m, apiKey: k, baseUrl } = message as any;
        const provider = String(p ?? "");
        const model = String(m ?? "").trim();
        if (!CLOUD_PROVIDERS.includes(provider as CloudProvider)) return { success: false, error: "Unknown provider" };
        if (!model) return { success: false, error: "Enter a model name" };
        const url = provider === "openai-compatible" ? String(baseUrl ?? "").trim() : "";
        if (provider === "openai-compatible" && !/^https?:\/\/\S+$/.test(url)) return { success: false, error: "Enter the endpoint's base URL (https://…)" };
        const existing = id ? inboxPieDb.getAIModel(String(id)) : null;
        const key = String(k ?? "").trim();
        if (!key && !existing) return { success: false, error: "Enter an API key" };
        let plainKey = key;
        if (!plainKey) { try { plainKey = decryptKey(existing!.apiKey); } catch { return { success: false, error: "Enter the API key again" }; } }
        // Saved only once the model answers, with the request parameters it accepts — so no model needs code changes.
        const probe = await checkCloudModel({ provider, model, apiKey: plainKey, baseUrl: url || null });
        if (!probe.valid) return { success: false, error: `${model} did not answer: ${probe.error ?? "unknown error"}` };
        const saved = { id: existing?.id ?? randomUUID(), provider, model, baseUrl: url || null, apiKey: key ? encryptKey(key) : existing!.apiKey, options: probe.options as Record<string, unknown> };
        inboxPieDb.saveAIModel(saved);
        return { success: true, id: saved.id };
      }

      case "deleteAIModel":
        inboxPieDb.deleteAIModel(String((message as any).id ?? ""));
        return { success: true };

      // "ollama" (optionally with the Ollama model to use) or the id of an added model.
      case "setActiveModel": {
        const { ref, ollamaModel } = message as any;
        const r = String(ref ?? "");
        if (r !== "ollama" && !inboxPieDb.getAIModel(r)) return { success: false, error: "No such model" };
        inboxPieDb.setPreference("ai_active_model", r);
        if (ollamaModel) inboxPieDb.setPreference("ai_model_ollama", String(ollamaModel));
        return { success: true };
      }

      // Remember which Ollama model to use, without changing which provider is active.
      case "saveOllamaModel":
        if ((message as any).model) inboxPieDb.setPreference("ai_model_ollama", String((message as any).model));
        return { success: true };

      // One tiny call to that exact model. A blank key with an `id` tests the stored key (editing the name or URL).
      case "testAIModel": {
        const { id, provider: p, model: m, apiKey: k, baseUrl } = message as any;
        if (p === "ollama") return checkCloudModel({ provider: "ollama", model: String(m ?? "").trim() });   // local: no key
        let apiKey = String(k ?? "").trim();
        if (!apiKey && id) {
          const stored = inboxPieDb.getAIModel(String(id));
          if (stored) { try { apiKey = decryptKey(stored.apiKey); } catch { /* fall through to "no key" */ } }
        }
        if (!apiKey) return { valid: false, error: "Enter an API key" };
        return checkCloudModel({ provider: String(p ?? ""), model: String(m ?? "").trim(), apiKey, baseUrl: baseUrl ? String(baseUrl).trim() : null });
      }

      case "markAppReady": {
        inboxPieDb.setPreference("app_ready", "yes");
        return { ok: true };
      }

      /**
       * Resets one account (there is no all-accounts reset) — wipes only the ACTIVE account's mail, folders and
       * stored bodies, leaving every other connected account untouched. Used by the nav reset button.
       */
      case "resetAccountData": {
        const resetMailboxId = requireActiveMailboxId();
        indexQueue.cancel(resetMailboxId);
        try { await lanceStore.deleteByMailbox(resetMailboxId); } catch { /* non-fatal: no vectors yet */ }
        const removed = inboxPieDb.resetAccountData(resetMailboxId);
        // After the reset, which clears this account's history — so the reset is the first thing it shows.
        inboxPieDb.logAction(resetMailboxId, { action: "reset", summary: `Reset account data: removed ${removed.mails} emails and ${removed.folders} folders`, count: removed.mails });
        console.log(
          `[inboxpie] resetAccountData(${resetMailboxId}): cleared ${removed.folders} folder(s), ${removed.mails} mail(s)`
        );
        return { success: true, ...removed };
      }

      case "deleteFolders": {
        // Remove folders entirely: their mails + scan history + folder rows. The UI sends folder IDs.
        const { folders: delFolders } = message as any;
        const ids = (delFolders as string[]) ?? [];
        if (!ids.length) return { success: true, mails: 0, folders: 0 };
        const delMailbox = requireActiveMailboxId();
        const idToName = inboxPieDb.getFolderNames(delMailbox, ids);     // this account's folders only
        const names = Object.values(idToName).filter(Boolean);
        if (!names.length) return { success: true, mails: 0, folders: 0 };
        const removed = inboxPieDb.deleteFolders(delMailbox, Object.keys(idToName));
        // a sync reads every folder by default — remember these so it doesn't bring them back
        inboxPieDb.setExcludedFolders(delMailbox, [...inboxPieDb.getExcludedFolders(delMailbox), ...names]);
        console.log(`[inboxpie] deleteFolders: removed ${removed.folders} folder(s), ${removed.mails} mail(s)`);
        inboxPieDb.logAction(delMailbox, { action: "folder-remove", summary: `Removed ${names.join(", ")} and its ${removed.mails} emails from InboxPie (not from the server)`, count: removed.mails });
        return { success: true, ...removed };
      }

      // ── Intelligence Dashboard ────────────────────────────────────────────────

      case "getFolderStats":
        return inboxPieDb.getFolderStats(requireActiveMailboxId());

      case "getActivity":
        return inboxPieDb.getActivity(message.all ? inboxPieDb.getMailboxes().map((m) => m.id) : requireActiveMailboxId());

      case "setNewMailCheck":
        inboxPieDb.setPreference("new_mail_check", ["5", "15", "off"].includes(String(message.value)) ? String(message.value) : "5");
        scheduleNewMailCheck(getMainWindow);
        return { ok: true };

      case "getActionMails":
        return inboxPieDb.getActionMails(Number(message.actionId), inboxPieDb.getMailboxes().map((m) => m.id));

      // ── Preferences ───────────────────────────────────────────────────────────

      case "getPreference": {
        const { key, defaultVal } = message as any;
        return { value: inboxPieDb.getPreference(String(key), defaultVal ?? null) };
      }

      case "getCategories":
        return inboxPieDb.getCategories(requireActiveMailboxId());

      case "saveCategory": {
        const { name, keywords } = message as any;
        const named = validateLabel(name);
        if (!named.ok) return { success: false, error: `Category name: ${named.error}` };
        const kws: string[] = [];
        for (const item of Array.isArray(keywords) ? keywords : []) {
          if (!String(item ?? "").trim()) continue;
          const v = validateLabel(item);
          if (!v.ok) return { success: false, error: `Keyword "${String(item).slice(0, 32)}": ${v.error}` };
          if (!kws.includes(v.value)) kws.push(v.value);
        }
        inboxPieDb.upsertCategory(requireActiveMailboxId(), named.value, kws);
        return { success: true };
      }

      case "deleteCategory": {
        const { name } = message as any;
        if (name) {
          const mb = requireActiveMailboxId();
          inboxPieDb.deleteCategory(mb, String(name));
        }
        return { success: true };
      }

      case "setPreference": {
        const { key, value } = message as any;
        inboxPieDb.setPreference(String(key), value);
        return { success: true };
      }

      // ── Analytics (DailyPie, Contacts, insights) — counted in src/main/analytics, for the active account ──────

      case "getDailyPie":
        return analytics.dailyPie(requireActiveMailboxId(), Math.max(0, Math.round(Number((message as any).daysAgo)) || 0));   // any past day, like the add-on
      case "getTrends":
        return analytics.trends(requireActiveMailboxId(), Number((message as any).days) || 7, (message as any).compare === "month" ? "month" : "period");
      case "getInsights":
        return analytics.insights(requireActiveMailboxId());
      case "getPrioritySenders":
        return analytics.getPrioritySenders(requireActiveMailboxId());
      case "savePrioritySenders": {
        const mb = requireActiveMailboxId();
        analytics.savePrioritySenders(mb, Array.isArray((message as any).senders) ? (message as any).senders.map(String) : []);
        return analytics.getPrioritySenders(mb);
      }
      case "getDailyList":
        return analytics.getDailyList(requireActiveMailboxId());
      case "saveDailyList": {
        const mb = requireActiveMailboxId();
        analytics.saveDailyList(mb, Array.isArray((message as any).items) ? (message as any).items : []);
        return analytics.getDailyList(mb);
      }

      // ── Reading ───────────────────────────────────────────────────────────────

      // Browse's reading pane: any scanned mail. Uses the stored body when there is one, otherwise reads it from the
      // server without storing it (bodies are kept only when a chat question read them).
      // ── Content download + Deep search ────────────────────────────────────────

      case "setExcludedFolders": {
        const m = message as any;
        inboxPieDb.setExcludedFolders(String(m.accountId), (m.paths ?? []).map(String));
        return { success: true };
      }

      case "getIndexStatus": {
        const acct = requireActiveMailboxId();
        const model = await checkEmbeddingModel();
        return {
          enabled: isDeepSearchEnabled(),
          paused: pausedAccounts.has(acct),
          busy: indexQueue.isBusy(acct),
          content: inboxPieDb.getContentStats(acct),
          deepSearch: inboxPieDb.getDeepSearchStats(acct),
          rules: inboxPieDb.getInclusionRules(acct),
          model: { ready: isEmbeddingReady(), downloaded: model.cached, downloadedMB: model.downloadedMB, totalMB: model.totalMB, rerankerReady: isRerankerReady() },
        };
      }

      case "getDeepSearchIds":
        { const acct = requireActiveMailboxId(); return { enabled: isDeepSearchEnabled(), ...inboxPieDb.getDeepSearchIds(acct), rules: inboxPieDb.getInclusionRules(acct) }; }

      case "setVectorIndexEnabled": {
        const on = !!message.enabled;
        inboxPieDb.setPreference("vector_index_enabled", on ? "yes" : "no");
        if (on) {
          for (const mb of inboxPieDb.getMailboxes()) if (mb.id.startsWith("im_")) scheduleBackground(getMainWindow, mb.id, true);
        } else {
          // Off: the vectors go; the picks and the downloaded text stay, so turning it on again just re-embeds.
          indexQueue.cancel();
          terminateEmbeddingWorker(); terminateRerankerWorker(); modelsWarm = false;
          for (const mb of inboxPieDb.getMailboxes()) {
            try { await lanceStore.deleteByMailbox(mb.id); } catch { /* non-fatal */ }
            inboxPieDb.clearVectorFlags(mb.id);
          }
          // The content download is not part of Deep search — carry it on.
          for (const mb of inboxPieDb.getMailboxes()) if (mb.id.startsWith("im_")) scheduleBackground(getMainWindow, mb.id, true);
        }
        return { success: true, enabled: on };
      }

      case "pauseIndexing": {
        const acct = requireActiveMailboxId();
        pausedAccounts.add(acct);
        indexQueue.cancel(acct);
        return { success: true };
      }

      case "resumeIndexing": {
        const acct = requireActiveMailboxId();
        pausedAccounts.delete(acct);
        scheduleBackground(getMainWindow, acct, true);
        return { success: true };
      }

      case "resetVectorIndex": {
        const acct = requireActiveMailboxId();
        indexQueue.cancel(acct);
        await lanceStore.deleteByMailbox(acct);
        inboxPieDb.clearVectorFlags(acct);
        scheduleBackground(getMainWindow, acct, true);
        return { success: true };
      }

      case "getInclusionRules":
        return inboxPieDb.getInclusionRules(requireActiveMailboxId());

      case "addInclusionDomain":
      case "removeInclusionDomain":
      case "addInclusionSender":
      case "removeInclusionSender":
      case "addInclusionMails":
      case "removeInclusionMails":
      case "clearAllInclusions": {
        const acct = requireActiveMailboxId();
        const m = message as any;
        if (m.action === "addInclusionDomain") inboxPieDb.addInclusionDomain(acct, String(m.domain ?? "").trim().toLowerCase().replace(/^@/, ""));
        else if (m.action === "removeInclusionDomain") inboxPieDb.removeInclusionDomain(acct, String(m.domain ?? ""));
        else if (m.action === "addInclusionSender") inboxPieDb.addInclusionSender(acct, String(m.sender ?? "").trim().toLowerCase());
        else if (m.action === "removeInclusionSender") inboxPieDb.removeInclusionSender(acct, String(m.sender ?? ""));
        else if (m.action === "addInclusionMails") inboxPieDb.addInclusionMails(acct, (m.mailIds ?? []).map(String));
        else if (m.action === "removeInclusionMails") inboxPieDb.removeInclusionMails(acct, (m.mailIds ?? []).map(String));
        else inboxPieDb.clearAllInclusions(acct);
        // Restart the account's job so the picks go first instead of after the running download chunk loop.
        scheduleBackground(getMainWindow, acct, true);
        return { success: true, stats: inboxPieDb.getDeepSearchStats(acct), rules: inboxPieDb.getInclusionRules(acct) };
      }

      case "getMailBody": {
        const id = String(message.mailId ?? "");
        const cached = inboxPieDb.getMailBodyText(requireActiveMailboxId(), id);
        if (cached === undefined) return { error: "Email not found" };
        if (cached) return { body_text: cached };
        const info = inboxPieDb.getMailsProviderInfo([id])[id];
        const mp = info?.identifier_id ? mailProviders.get(info.provider) : undefined;
        if (!mp) return { error: "This email's content can't be read from here" };
        try { return { body_text: await mp.fetchMessageBody(info.identifier_id!) }; }
        catch (e) { return { error: (e as Error).message }; }
      }

      default:
        throw new Error(`Unknown action: ${(message as { action: string }).action}`);
    }
  };
  ipcMain.handle("inboxpie:rpc", async (event, message: RpcAction) => {
    try {
      return await handleRpc(event, message);
    } catch (e) {
      // Any action (folder list, scan, move, …) can hit a dead saved login — one place tells the UI,
      // which shows a "sign in again" banner instead of every call site inventing its own error handling.
      if (e instanceof ImapAuthError) notifyAuthRequired(getMainWindow(), e);
      else if (message.action === "listFoldersForScan" || message.action === "fetchAllMail") {
        // These two announce "working…" — an uncaught failure must replace that, not leave it spinning.
        emitStatus(getMainWindow(), "warn", `Couldn't load mail: ${(e as Error).message}`);
      }
      throw e;
    }
  });

}

function emitProgress(window: BrowserWindow | null, event: ProgressEvent): void {
  window?.webContents.send("inboxpie:event", event);
}

// ── Local-first helpers ────────────────────────────────────────────────────────

/** A one-line progress/outcome message for the status toast (see accounts.js). Never carries mail content. */
function emitStatus(win: BrowserWindow | null, kind: "working" | "ok" | "warn" | "clear", text: string): void {
  win?.webContents.send("inboxpie:event", { action: "syncStatus", kind, text });
}

/** Tell the renderer that one account's saved login stopped working, so it can offer a re-login. */
function notifyAuthRequired(win: BrowserWindow | null, e: ImapAuthError): void {
  win?.webContents.send("inboxpie:event", {
    action: "imapAuthRequired", accountId: e.accountId, email: e.email, authType: e.authType, error: e.message,
  });
}

/** Every folder already scanned for a provider (optionally one account), shaped like a provider's folder list. */
function storedFolders(providerId: string, accountId: string | null): import("../../../shared/message-record").FolderInfo[] {
  return inboxPieDb.getFolderStats()
    .filter((f) => f.mailProvider === providerId && (!accountId || f.mailboxId === accountId))
    .map((f) => ({
      path: f.name, name: f.name.split("/").pop() || f.name, type: "custom", accountId: f.mailboxId,
      accountName: f.mailboxName, depth: 0, totalCount: f.mailCount,
    }));
}

/** Folder selections covering everything stored for one account (or every IMAP account). */
function localSelections(accountId: string | null): Array<{ accountId: string; path: string }> {
  return inboxPieDb.getMailboxes()
    .filter((mb) => mb.mailProvider === IMAP_PROVIDER_ID && (!accountId || mb.id === accountId))
    .flatMap((mb) => inboxPieDb.getFolderNamesForMailbox(mb.id).map((p) => ({ accountId: mb.id, path: p })));
}

// ── populateScanDB ─────────────────────────────────────────────────────────────

function populateScanDB(
  messages: import("../../../shared/message-record").MessageRecord[],
  _options: import("../../../shared/message-record").FetchMailOptions,
  mailProvider = IMAP_PROVIDER_ID,
): void {
  if (!messages.length) return;

  const mailboxMap = new Map<string, string>();
  for (const m of messages) {
    if (m.accountId && !mailboxMap.has(m.accountId)) {
      mailboxMap.set(m.accountId, m.account || m.accountId);
    }
  }
  for (const [id, name] of mailboxMap) {
    inboxPieDb.upsertMailbox(id, name, undefined, mailProvider);
    try { inboxPieDb.seedDefaultCategories(id, DEFAULT_CATEGORIES); } catch { /* non-fatal */ }
  }

  const folderKey = (mb: string, f: string) => `${mb}||${f}`;
  const folderIdMap = new Map<string, number>();
  const folderSet   = new Map<string, { mailboxId: string; name: string }>();
  for (const m of messages) {
    if (!m.accountId || !m.folder) continue;
    const k = folderKey(m.accountId, m.folder);
    if (!folderSet.has(k)) folderSet.set(k, { mailboxId: m.accountId, name: m.folder });
  }
  for (const [k, { mailboxId, name }] of folderSet) {
    const id = inboxPieDb.upsertFolder(mailboxId, name);
    folderIdMap.set(k, id);
  }

  const mailboxIds    = [...mailboxMap.keys()];
  const auditMailboxId = mailboxIds.length === 1 ? mailboxIds[0] : null;
  const folderAuditIds = new Map<number, number>();
  for (const folderId of folderIdMap.values()) {
    const auditId = inboxPieDb.startScanAudit(auditMailboxId, folderId);
    folderAuditIds.set(folderId, auditId);
  }

  const inserts = messages.map((m) => ({
    id:            String(m.id),
    mailboxId:     m.accountId,
    folderId:      folderIdMap.get(folderKey(m.accountId, m.folder)) ?? 0,
    sender:        m.senderEmail || m.author || "",
    domain:        m.domain || "",
    size:          m.size ?? 0,
    subject:       m.subject || "",
    date:          m.date || "",
    // NEW: Store provider and identifier_id for deferred content fetching during indexing
    provider:      m.provider,
    identifier_id: m.identifier_id,
    senderName:    m.senderName,
    author:        m.author,
    read:          m.read,
    flagged:       m.flagged,
    listMail:      m.listMail,
    addressed:     m.addressed,
    inReplyTo:     m.inReplyTo,
    folderType:    m.folderType,
  })).filter((r) => r.mailboxId && r.folderId > 0);

  const mailCountByFolder = new Map<number, number>();
  for (const ins of inserts) {
    mailCountByFolder.set(ins.folderId, (mailCountByFolder.get(ins.folderId) ?? 0) + 1);
  }

  try {
    const inserted = inboxPieDb.insertMails(inserts);
    for (const [folderId, auditId] of folderAuditIds) {
      inboxPieDb.completeScanAudit(auditId, mailCountByFolder.get(folderId) ?? 0);
    }
    console.log(`[inboxpie-db] scan persisted: ${inserted} new mails (${messages.length} total)`);
  } catch (e) {
    for (const [, auditId] of folderAuditIds) {
      inboxPieDb.failScanAudit(auditId, (e as Error).message);
    }
    throw e;
  }
}
