/**
 * Renderer smoke test — drives the real renderer in a headless browser.
 *
 * The renderer is plain browser JavaScript with no build step, no type checking and no
 * unit tests (see AGENTS.md), so a ReferenceError in a click handler is invisible until
 * a user hits it — the app then sits on an empty screen with no error. This runs the
 * real index.html + the real renderer scripts against a stubbed preload, clicks through
 * the app's home screen into an account, and checks that a scan actually completes.
 *
 * It catches the class of bug where a scan dies halfway: the progress bar sticks, the
 * stats bar never appears, and the console holds an uncaught error.
 *
 * Usage: node scripts/renderer-smoke.mjs [--keep]
 * Exits non-zero when the flow breaks.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const RENDERER = path.join(ROOT, "src", "renderer");
const HARNESS = path.join(RENDERER, "__smoke_harness.html");

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];

function findChrome() {
  for (const c of CHROME_CANDIDATES) if (fs.existsSync(c)) return c;
  return null;
}

/** The stubbed preload + the driver that clicks through the app. */
const STUB = `
(function () {
  window.__calls = [];
  window.__errors = [];
  window.__scanOverride = null;
  // Skip the one-time onboarding loader — the app's home screen is what we test.
  try { localStorage.setItem("inboxpie-onboarding-done", "1"); } catch (e) {}
  window.addEventListener("error", function (e) {
    window.__errors.push("error: " + (e.message || String(e.error)) + " STACK " + (e.error && e.error.stack ? e.error.stack.slice(0, 700) : ""));
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    window.__errors.push("unhandledrejection: " + (r && r.message ? r.message : String(r)));
  });

  var ACCOUNTS = [
    { id: "acct_1", name: "one@example.com", type: "imap" },
    { id: "acct_2", name: "two@example.com", type: "imap" },
  ];
  var FOLDERS = [{
    path: "INBOX", name: "INBOX", type: "inbox", accountId: "acct_1",
    accountName: "Test Account", depth: 0, totalCount: 3, unreadCount: 1,
  }];
  function msg(i, subject, sender, day, accountId) {
    return {
      id: i, messageId: "m" + i, subject: subject, author: sender,
      senderName: sender.split("@")[0], senderEmail: sender, domain: sender.split("@")[1],
      date: "2026-10-" + day + "T10:00:00Z", year: 2026, month: 10, monthName: "Oct",
      read: i % 2 === 0, flagged: false, folder: "INBOX", folderType: "inbox",
      account: accountId, accountId: accountId, tags: [], size: 1024,
      addressed: ["to", "cc", "other"][(Number(String(i).slice(-1)) - 1) % 3],
      body_preview: "hello",
    };
  }
  function messagesFor(accountId) {
    var id = accountId || "acct_1";
    return [
      msg(id + "-1", "Invoice for March", "billing@corp.com", "01", id),
      msg(id + "-2", "Lunch on Friday", "sam@example.org", "02", id),
      msg(id + "-3", "Re: Invoice for March", "billing@corp.com", "03", id),
    ];
  }

  var activeAcct = null;
  var SESSIONS = {
    acct_1: [{ id: "11111111-1111-1111-1111-111111111111", title: "Chat in one", updatedAt: "2026-10-24 10:00:00", messageCount: 2, agentId: null, modelChip: null, tags: [] }],
    acct_2: [{ id: "22222222-2222-2222-2222-222222222222", title: "Chat in two", updatedAt: "2026-10-24 11:00:00", messageCount: 2, agentId: null, modelChip: null, tags: [] }],
  };
  var handlers = {
    markAppReady: function () { return { ok: true }; },
    getPreference: function () { return { value: "yes" }; },
    getSetupProgress: function () { return { tasks: [], appReady: true }; },
    getAccounts: function () { return ACCOUNTS; },
    getAccountsForProvider: function () { return ACCOUNTS; },
    getFoldersForAccount: function () { return FOLDERS; },
    listFoldersForScan: function () { return FOLDERS; },
    listFolders: function () { return FOLDERS; },
    getMailboxes: function () {
      return ACCOUNTS.map(function (a) {
        return {
          id: a.id, name: a.name, mailProvider: "imap", canModify: true,
          sync: { status: "ok", lastSyncedAt: "2026-10-20 10:00:00", lastError: null, checkedAt: null },
        };
      });
    },
    getAccountOverview: function () {
      return ACCOUNTS.map(function (a) {
        return {
          id: a.id, name: a.name, mailProvider: "imap", presetId: "gmail",
          canModify: true, scanned: true, mailCount: 3,
          sync: { status: "ok", lastSyncedAt: "2026-10-20 10:00:00", lastError: null, checkedAt: null },
        };
      });
    },
    getAccountResumeState: function (m) {
      var id = (m && m.accountId) || "acct_1";
      return {
        accountId: id, providerId: "imap",
        folderSelections: [{ accountId: id, path: "INBOX" }],
      };
    },
    getResumeState: function () { return null; },
    setActiveProvider: function () { return { success: true }; },
    setActiveAccount: function (m) { activeAcct = m && m.accountId; return { success: true }; },
    // AgentChat sessions: one list per account, like the real store.
    listChatSessions: function () { return SESSIONS[activeAcct] || []; },
    getChatSession: function (m) {
      var all = (SESSIONS.acct_1).concat(SESSIONS.acct_2);
      var s = all.filter(function (x) { return x.id === m.sessionId; })[0];
      if (!(SESSIONS[activeAcct] || []).some(function (x) { return x.id === m.sessionId; })) throw new Error("not this account's");
      // asked with an agent: the restored chat pins it in the input and badges the question
      return { id: s.id, title: s.title, agentId: "builtin:cleanup", modelChip: null, tags: [], messages: [
        { role: "user", content: "question in " + s.title, meta: { agentId: "builtin:cleanup" } },
        { role: "assistant", content: "answer in " + s.title, meta: { responseType: "text",
          // one email found by meaning (Deep search): its source row carries the marker
          sources: { kind: "found", items: [{ id: activeAcct + "-2", value: "found by meaning" }, { id: activeAcct + "-1", value: "matched words" }] },
          // an agent's review groups, saved with the answer: the restored chat must show them as a report
          selections: [
            { label: "Newsletters", needsCare: false, ids: [activeAcct + "-2"], stats: { emails: 1, unread: 1, size: 1024, oldest: 0, newest: 0, topSenders: [{ sender: "sam@example.org", name: "", count: 1 }] } },
            { label: "Bills", needsCare: true, ids: [activeAcct + "-1", activeAcct + "-3"], stats: { emails: 2, senders: 1, unread: 1, size: 2048, oldest: 0, newest: 0, topSenders: [{ sender: "billing@corp.com", name: "Corp Billing", count: 2 }] } },
          ] } },
      ] };
    },
    deleteChatSession: function () { return { success: true }; },
    getFolderStats: function () { return []; },
    // DailyPie (counted in the main process): one new sender, one other, nothing on the list.
    getDailyPie: function (m) {
      window.__dpDaysAgo = m && m.daysAgo;
      var day0 = new Date(); day0.setHours(0, 0, 0, 0);
      var f = function (id, sender, read) { return { id: activeAcct + id, senderEmail: sender, senderName: "", domain: sender.split("@")[1], subject: "s" + id, time: day0.getTime() + 3600000, read: read, size: 1, listMail: null, addressed: "to" }; };
      var a = f("-1", "billing@corp.com", false), b = f("-2", "sam@example.org", true);
      return { day: { from: day0.getTime(), to: day0.getTime() + 86400000 }, stats: { total: 2, unread: 1, newSenders: 1, priority: 0, others: 1 },
        today: [a, b], priority: [], newSenders: [b], otherGroups: [{ senderEmail: a.senderEmail, senderName: "", count: 1, unread: 1, ids: [a.id] }],
        byDomain: [], prioritySenders: [] };
    },
    getDailyList: function () { return []; },
    setExcludedFolders: function () { return { success: true }; },
    cancelSync: function () { return { ok: true }; },
    getActivity: function (m) {
      return [{ kind: "action", action: "trash", summary: "Moved 1 of 1 email to Trash", count: 1, status: "success", error: null,
        at: "2026-12-01 10:00:00", mailbox_id: "acct_1", account: m && m.all ? "two@x.com" : "one@x.com", action_id: 7, email_count: 1 }];
    },
    getActionMails: function () { return [{ id: "e1", subject: "Old promo", sender: "p@x.com", senderName: "Promo", folder: "Trash" }]; },
    getTrends: function () {
      var d0 = new Date(); d0.setHours(0, 0, 0, 0); var day = 86400000, t0 = d0.getTime() - 6 * day;
      return { ranges: { current: [t0, t0 + 7 * day], previous: [t0 - 7 * day, t0] },
        current: { total: 232, unread: 200, senders: 108, newSenders: 5 }, previous: { total: 267, unread: 230, senders: 119, newSenders: 5 },
        days: [0, 1, 2, 3, 4, 5, 6].map(function (i) { return t0 + i * day; }), currentPerDay: [30, 42, 39, 45, 36, 29, 11], previousPerDay: [26, 34, 46, 56, 35, 37, 33],
        topSenders: [{ email: "news@et.com", current: 33, previous: 37 }] };
    },
    // Deep search: one email of the account added (and indexed); the switch is on until the test turns it off.
    getDeepSearchIds: function () {
      return { enabled: window.__dsOn !== false, queued: [], indexed: [activeAcct + "-2"], rules: { senders: [], domains: [], mailIds: [activeAcct + "-2"] } };
    },
    getIndexStatus: function () {
      return { enabled: window.__dsOn !== false, paused: false, busy: false,
        content: { total: 3, stored: 2, failed: 0, bytes: 4096 }, deepSearch: { marked: 1, indexed: 1, withBody: 1 },
        rules: { senders: [], domains: [], mailIds: [activeAcct + "-2"] },
        model: { ready: true, downloaded: true, downloadedMB: 110, totalMB: 110, rerankerReady: true } };
    },
    setVectorIndexEnabled: function (m) { window.__dsOn = !!m.enabled; return { success: true, enabled: !!m.enabled }; },
    addInclusionMails: function () { return { success: true }; },
    getSourceMails: function (m) {
      return (m.ids || []).map(function (id) { return { id: id, subject: "subject " + id, sender: "sam@example.org", senderName: "Sam", date: "2026-10-20T10:00:00Z", folder: "INBOX" }; });
    },
    getPrioritySenders: function () { return []; },
    fetchAllMail: function (m) {
      var opts = (m && m.options) || {};
      var id = opts.accountId || "acct_1";
      var msgs = messagesFor(id);
      return { messages: msgs, total: msgs.length, accounts: ACCOUNTS };
    },
    getSavedMail: function () { return []; },   // nothing saved yet: the scan shows its progress bar
    enrichMessages: function () { return { ok: true }; },
    getMailBody: function () { return { body_text: "Hello body" }; },
    getFeatures: function () { return { agents: true }; },
    getAISettings: function () { return { provider: "ollama", model: "llama3" }; },
    getMailCount: function () { return 3; },
    searchSenders: function () { return []; },
    topDomains: function () { return []; },
    checkOllama: function () { return window.__ollama || { available: false }; },
    setPreference: function (m) { (window.__prefs = window.__prefs || {})[m.key] = m.value; return { success: true }; },
    testAIModel: function (m) { return m.model === "nope" ? { valid: false, error: "model not found" } : { valid: true }; },
    setActiveModel: function () { return { success: true }; },
    listAgents: function () { return [
      { id: "builtin:finance", slug: "finance", name: "Finance", icon: "💰", description: "Spending", prompt: "How much did I spend each month?", instructions: "# Role. Finance", builtin: true, kind: "agent", pipeline: "auto" },
      { id: "builtin:cleanup", slug: "cleanup", name: "Cleanup", icon: "🧹", description: "Finds the clutter", prompt: "Find the clutter in my inbox and group it for review.", instructions: "# Role", builtin: true, kind: "action", pipeline: "tools" },
    ]; },
    imapListPresets: function () { return []; },
    imapListAccounts: function () { return []; },
    imapMsOAuthStatus: function () { return { configured: false }; },
  };

  function send(msg) {
    var action = msg && msg.action;
    window.__calls.push(action);
    // The real preload injects the armed scan into the next fetchAllMail.
    if (action === "fetchAllMail" && window.__scanOverride) {
      var override = window.__scanOverride;
      window.__scanOverride = null;
      msg = Object.assign({}, msg, {
        options: Object.assign({}, msg.options || {}, {
          accountId: override.accountId !== undefined ? override.accountId : (msg.options || {}).accountId,
          folderSelections: override.folderSelections !== undefined ? override.folderSelections : (msg.options || {}).folderSelections,
        }),
      });
    }
    if (action === "fetchAllMail") {
      window.__fetchOptions = msg.options;
      window.__fetches = window.__fetches || [];
      window.__fetches.push(msg.options);
    }
    var h = handlers[action];
    if (!h) {
      window.__errors.push("no stub for action: " + action);
      return Promise.resolve({});
    }
    return Promise.resolve(h(msg));
  }

  window.addEventListener("error", function (e) { document.documentElement.setAttribute("data-smoke-err", (e.message || "") + " @ " + String(e.filename || "").split("/").pop() + ":" + e.lineno); });
  window.addEventListener("unhandledrejection", function (e) { document.documentElement.setAttribute("data-smoke-err", "rejection: " + (e.reason && e.reason.message || e.reason)); });
  window.confirm = function () { return true; };   // the Deep search "turn off?" question
  window.browser = {
    runtime: {
      sendMessage: send,
      // window.__emit(msg) plays a main-process event (e.g. the New mail check) to the page's listeners
      onMessage: { addListener: function (fn) { (window.__listeners = window.__listeners || []).push(fn); }, removeListener: function () {} },
    },
  };
  window.__emit = function (msg) { (window.__listeners || []).forEach(function (fn) { try { fn(msg); } catch (e) {} }); };  window.inboxpie = {
    invoke: send,
    setActiveProvider: function () { return Promise.resolve(handlers.setActiveProvider()); },
    setActiveAccount: function (id) { return Promise.resolve(handlers.setActiveAccount({ accountId: id })); },
    getResumeState: function () { return Promise.resolve(handlers.getResumeState()); },
    getMailboxes: function () { return Promise.resolve(handlers.getMailboxes()); },
    getAccountResumeState: function (id) { return Promise.resolve(handlers.getAccountResumeState({ accountId: id })); },
    getAccountsForProvider: function () { return Promise.resolve(handlers.getAccountsForProvider()); },
    getFoldersForAccount: function () { return Promise.resolve(handlers.getFoldersForAccount()); },
    setScanOverride: function (opts) { window.__scanOverride = opts; },
  };
})();
`;

/** Clicks through the home screen into an account and checks that a scan completes. */
const DRIVER = `
(function () {
  var result = { steps: [], scenarios: {} };
  function step(s) { result.steps.push(s); document.documentElement.setAttribute("data-smoke-steps", result.steps.join("|")); }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  async function until(fn, timeout) {
    var t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      var v = fn();
      if (v) return v;
      await wait(30);
    }
    return null;
  }
  function statsVisible() {
    var el = document.getElementById("statsBar");
    return !!(el && el.style.display === "flex");
  }
  function fetchCount() { return (window.__fetches || []).length; }

  (async function () {
    // ── 1. The home screen ──────────────────────────────────────────────────
    // The account screen is the app's home — a card per account.
    var card = await until(function () { return document.querySelector(".account-list-card"); }, 6000);
    step("accountCard:" + !!card);
    if (card) card.click();

    // The scan must finish: the stats bar appears, the progress bar goes away.
    var stats = await until(statsVisible, 12000);
    step("statsBar:" + !!stats);
    result.scenarios.home = {
      fetches: (window.__fetches || []).slice(),
      total: (document.getElementById("statTotal") || {}).textContent,
    };

    // ── 2. The in-app account switcher ─────────────────────────────────────
    var badge = document.getElementById("navProviderBadge");
    if (badge) badge.click();
    var other = await until(function () {
      var items = document.querySelectorAll(".nav-account-menu-item");
      for (var i = 0; i < items.length; i++) {
        if ((items[i].textContent || "").indexOf("two@example.com") >= 0) return items[i];
      }
      return null;
    }, 6000);
    step("switcherItem:" + !!other);
    var before = fetchCount();
    if (other) other.click();
    var scanned = await until(function () { return fetchCount() > before && statsVisible(); }, 12000);
    step("switchedScan:" + !!scanned);
    result.scenarios.switch = {
      fetches: (window.__fetches || []).slice(),
      total: (document.getElementById("statTotal") || {}).textContent,
    };

    // ── 3. Sync now ────────────────────────────────────────────────────────
    // "Sync now" re-runs the scan over the same folders and must KEEP the view the
    // user is on — that is what startScan({keepView: true}) is for.
    var domainTab = document.querySelector('.tab[data-view="domain"]');
    if (domainTab) domainTab.click();
    await wait(200);
    step("viewBeforeSync:" + (document.querySelector('.tab.active') || {}).getAttribute?.("data-view"));
    var syncBefore = fetchCount();
    var syncBtn = document.getElementById("syncBtn");
    if (syncBtn) syncBtn.click();
    var synced = await until(function () { return fetchCount() > syncBefore; }, 12000);
    step("syncFetched:" + !!synced);
    // The scan hides the progress area 600 ms after the fetch lands.
    await wait(1200);
    step("viewAfterSync:" + (document.querySelector(".tab.active") || {}).getAttribute?.("data-view"));
    result.scenarios.sync = {
      fetches: (window.__fetches || []).slice(),
      total: (document.getElementById("statTotal") || {}).textContent,
    };

    var progress = document.getElementById("progressArea");
    step("progressHidden:" + (progress ? progress.style.display === "none" : false));

    var sunburst = document.getElementById("sunburstChart");
    step("sunburstChart:" + !!(sunburst && sunburst._echartsInstance));

    // PieView day filter: a picked day with no mail says so; All brings the whole chart back
    var piePicker = document.getElementById("pieDatePicker");
    if (piePicker) { piePicker.value = "2001-01-01"; piePicker.dispatchEvent(new Event("change", { bubbles: true })); }
    await wait(100);
    var pieEmpty = ((document.getElementById("sunburstCenterStat") || {}).textContent || "").indexOf("No email on") >= 0
      && document.getElementById("pieDateBtn").classList.contains("active");
    var pieAll = document.querySelector('[data-pie-day="all"]'); if (pieAll) pieAll.click();
    await wait(100);
    step("pieDayPicker:" + !!(pieEmpty && pieAll.classList.contains("active")
      && ((document.getElementById("sunburstCenterStat") || {}).textContent || "").indexOf("No email on") < 0));

    var total = document.getElementById("statTotal");
    step("statTotal:" + (total ? total.textContent : "?"));

    // ── 4. Browse: lives under Analytics, reads in a pane, selects through the shared pill ──
    var browseTab = document.querySelector('.tab[data-view="browse"]');
    step("browseInAnalytics:" + !!(browseTab && browseTab.closest("#navAnalytics")));
    if (browseTab) browseTab.click();
    var brRow = await until(function () { return document.querySelector("#brList .br-row"); }, 6000);
    step("browseRows:" + !!brRow);
    // grouped by when (the default) and each row shows its time, not only the date
    var brHead = document.querySelector("#browseView .br-group-label");
    var brWhen = (document.querySelector("#browseView .br-date") || {}).textContent || "";
    step("browseWhen:" + !!(brHead && ["Today", "Yesterday", "Earlier this week", "Last week", "Earlier this month", "Older"].indexOf(brHead.textContent) >= 0 && brWhen.indexOf(":") > 0));
    await wait(100); // let the rows paint — click the painted one
    brRow = document.querySelector("#brList .br-row");
    if (brRow) brRow.click();
    var brRead = await until(function () {
      var d = document.getElementById("brDetail");
      return d && d.textContent.indexOf("Hello body") >= 0;
    }, 6000);
    step("browseReads:" + !!brRead);
    var brBox = document.querySelector("#brList .br-row .br-check input");
    if (brBox) brBox.click();
    await wait(100);
    var pill = document.getElementById("floatingSelectionBar");
    step("browsePill:" + !!(pill && pill.style.display === "flex"));

    // ── 4b. Sent to: narrows every view; DailyPie and Contacts draw and select for Review ──
    var sentTo = document.getElementById("sentToFilter");
    if (sentTo) { sentTo.value = "cc"; sentTo.dispatchEvent(new Event("change")); }
    await wait(150);
    step("sentToFilters:" + ((document.getElementById("statTotal") || {}).textContent === "1"));
    if (sentTo) { sentTo.value = "all"; sentTo.dispatchEvent(new Event("change")); }
    await wait(150);

    var reviewModal = document.getElementById("selectionReviewModal");
    var closeReview = function () { var c = document.getElementById("selectionReviewClose"); if (c) c.click(); };
    var dpTab = document.querySelector('.tab[data-view="dailypie"]');
    if (dpTab) dpTab.click();
    var dpTile = await until(function () { return document.querySelector('#dpBody [data-dp-select="today"]'); }, 6000);
    step("dailyPieRenders:" + !!(dpTile && dpTile.textContent.indexOf("2") >= 0 && document.querySelector("#dpNew .dp-row")));
    if (dpTile) dpTile.click();
    await wait(150);
    step("dailyPieReview:" + !!(reviewModal && reviewModal.style.display === "flex"));
    closeReview();
    await wait(100);
    // A picked day 40 days back (past the old 30-day cap) asks the main process for that day and says "on <date>"
    var dpPicker = document.getElementById("dpDatePicker"), d40 = new Date(); d40.setDate(d40.getDate() - 40);
    if (dpPicker) {
      dpPicker.value = d40.getFullYear() + "-" + String(d40.getMonth() + 1).padStart(2, "0") + "-" + String(d40.getDate()).padStart(2, "0");
      dpPicker.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await until(function () { return window.__dpDaysAgo === 40 && document.querySelector('#dpBody [data-dp-select="today"]'); }, 4000);
    step("dailyPieDatePicker:" + !!(window.__dpDaysAgo === 40 && (document.getElementById("dpDateBtn") || { classList: { contains: function () { return false; } } }).classList.contains("active")
      && ((document.getElementById("dpSummary") || {}).textContent || "").indexOf(" on ") >= 0));

    var ctTab = document.querySelector('.tab[data-view="contacts"]');
    if (ctTab) ctTab.click();
    var ctRows = await until(function () { var r = document.querySelectorAll("#contactsList .contact-row"); return r.length ? r : null; }, 6000);
    step("contactsList:" + !!(ctRows && ctRows.length === 2 && document.querySelector('#contactsAzIndex [data-target]')));

    // Activity: each row names its account; "All accounts" reloads; "Show emails" lists the emails a move touched
    var acTab = document.querySelector('.tab[data-view="activity"]');
    if (acTab) acTab.click();
    var acBtn = await until(function () { return document.querySelector("#activityView [data-emails]"); }, 4000);
    var acOneAccount = !!(acBtn && (document.querySelector("#activityView .act-account") || {}).textContent);
    if (acBtn) acBtn.click();
    var acEmail = await until(function () { return document.querySelector("#activityView .act-email"); }, 3000);
    var acAll = document.getElementById("actAll");
    if (acAll) { acAll.checked = true; acAll.dispatchEvent(new Event("change", { bubbles: true })); }
    var acMerged = await until(function () { var a = document.querySelector("#activityView .act-account"); return a && a.textContent.indexOf("two") >= 0 ? a : null; }, 3000);
    step("activityAudit:" + !!(acOneAccount && acEmail && acEmail.textContent.indexOf("Old promo") >= 0 && acMerged
      && document.querySelector('#activityView .act-filter[data-f="failed"]') && document.getElementById("actExport")));

    // New mail: the check's counts become a popup for this account (others summed); Show runs the sync and closes it
    var nmAcct = window._ip.activeAccountId;
    var nmCounts = {}; nmCounts[nmAcct] = 27; nmCounts["other_acct"] = 4;
    window.__emit({ action: "newMail", counts: nmCounts });
    var nmPop = document.getElementById("newMailPopup");
    var nmText = nmPop ? nmPop.textContent : "";
    var nmShow = nmPop && nmPop.querySelector(".newmail-show");
    if (nmShow) nmShow.click();
    window.__emit({ action: "newMail", counts: { other_acct: 4 } });   // another account's mail: no popup (it syncs in the background)
    step("newMailPopup:" + !!(nmText.indexOf("27 new emails") >= 0 && nmText.indexOf("other accounts") < 0
      && nmShow && nmShow.textContent.trim() === "Sync" && !document.getElementById("newMailPopup")));
    await wait(300);

    // Network drops (the Mac just woke): an offline line in the banner that stays; back online replaces it
    window.dispatchEvent(new Event("offline"));
    var offText = ((document.getElementById("authBanner") || {}).textContent || "");
    window.dispatchEvent(new Event("online"));
    var onText = ((document.getElementById("authBanner") || {}).textContent || "");
    step("offlineBanner:" + !!(offText.indexOf("You're offline") >= 0 && onText.indexOf("Back online") >= 0));

    // Update available: the popup names the version; Download opens the link in the browser; × puts it off for the session
    var upOpened = [];
    var realOpen = window.open; window.open = function (u) { upOpened.push(u); return null; };
    window.__emit({ action: "updateAvailable", version: "0.2.0", current: "0.1.0", notes: "Faster sync", url: "https://inboxpie.com/InboxPie-0.2.0.dmg", guide: "https://inboxpie.com/update" });
    var upPop = document.getElementById("updatePopup");
    var upText = upPop ? upPop.textContent : "";
    var upDl = upPop && upPop.querySelector("[data-update-download]"); if (upDl) upDl.click();
    var upLater = upPop && upPop.querySelector("[data-update-later]"); if (upLater) upLater.click();
    window.__emit({ action: "updateAvailable", version: "0.2.0", current: "0.1.0", url: "https://inboxpie.com/InboxPie-0.2.0.dmg" });
    window.open = realOpen;
    step("updatePopup:" + !!(upText.indexOf("0.2.0 is available") >= 0 && upText.indexOf("Faster sync") >= 0
      && upOpened[0] === "https://inboxpie.com/InboxPie-0.2.0.dmg" && !document.getElementById("updatePopup")));

    // Galaxy: the tab shows when its Settings switch is on (the stub says yes), and draws you + domains + senders
    var gxTab = document.querySelector('.tab[data-view="galaxy"]');
    if (gxTab) gxTab.click();
    var gxHost = await until(function () { var c = document.getElementById("galaxyChart"); return c && c._echartsInstance && c._galaxy ? c : null; }, 4000);
    var gx = gxHost && gxHost._galaxy;
    step("galaxyRenders:" + !!(gxTab && gxTab.style.display !== "none" && gxHost.offsetHeight >= 300 && gx.senders === 2
      && gx.nodes.length === 1 + gx.domains + gx.senders && gx.links.length === gx.nodes.length - 1));

    // ── Deep search: the page, the chip and filter in Browse, and the switch in Settings ──

    var dsTab = document.querySelector('.tab[data-view="deepsearch"]');
    if (dsTab) dsTab.click();
    var dsCard = await until(function () { return document.querySelector("#deepsearchView .ds-card"); }, 6000);
    var dsText = (document.getElementById("deepsearchView") || {}).textContent || "";
    step("deepSearchPage:" + !!(dsCard && dsText.indexOf("of 3 emails") >= 0 && dsText.indexOf("of 1 ready") >= 0));

    var brTab = document.querySelector('.tab[data-view="browse"]');
    if (brTab) brTab.click();
    await until(function () { return document.querySelector("#brList .br-row"); }, 6000);
    var chips = document.querySelectorAll("#brList .ds-chip").length;
    var deepFilter = document.getElementById("brDeep");
    if (deepFilter) deepFilter.click();
    await wait(100);
    step("browseDeepChip:" + (chips === 1 && document.querySelectorAll("#brList .br-row").length === 1));
    if (deepFilter) deepFilter.click();

    var setTab = document.querySelector('.tab[data-view="aisettings"]');
    if (setTab) setTab.click();
    var dsSwitch = await until(function () { return document.getElementById("dsSettingsSwitch"); }, 6000);
    if (dsSwitch) { dsSwitch.checked = false; dsSwitch.dispatchEvent(new Event("change")); }
    await until(function () { return document.body.classList.contains("ds-off"); }, 3000);
    var offOk = window.__calls.indexOf("setVectorIndexEnabled") >= 0 && document.body.classList.contains("ds-off");
    dsSwitch = document.getElementById("dsSettingsSwitch");
    if (dsSwitch) { dsSwitch.checked = true; dsSwitch.dispatchEvent(new Event("change")); }
    await until(function () { return !document.body.classList.contains("ds-off"); }, 3000);
    step("deepSearchSwitch:" + (offOk && !document.body.classList.contains("ds-off")));

    // Ollama in Settings: one row per model (Delete only on added ones); Add model saves a name only after its test passes
    window.__ollama = { available: true, models: ["llama3", "gpt-oss:120b-cloud"], custom: ["gpt-oss:120b-cloud"] };
    window.renderAISettings();
    var olAdd = await until(function () { return document.getElementById("aisOllamaAdd"); }, 4000);
    var olRows = document.querySelectorAll("#aisCard_ollama .ais-key-saved-row").length;
    var olDeletes = document.querySelectorAll("#aisCard_ollama .ais-ollama-delete").length;
    if (olAdd) olAdd.click();
    var olInput = await until(function () { return document.getElementById("aisModel_ollama"); }, 2000);
    var olSaved = function () { return String((window.__prefs || {}).ollama_custom_models || ""); };
    if (olInput) { olInput.value = "nope"; document.getElementById("aisOllamaSave").click(); }
    var olErr = await until(function () { var r = document.getElementById("aisOllamaResult"); return r && r.textContent.indexOf("model not found") >= 0; }, 2000);
    var badKept = olSaved().indexOf("nope") >= 0;
    if (olInput) { olInput.value = "qwen3:8b"; document.getElementById("aisOllamaSave").click(); }
    await until(function () { return olSaved().indexOf("qwen3:8b") >= 0; }, 2000);
    step("ollamaAddModel:" + (olRows === 2 && olDeletes === 1 && !!olErr && !badKept && olSaved().indexOf("gpt-oss:120b-cloud") >= 0 && olSaved().indexOf("qwen3:8b") >= 0));
    window.__ollama = null;

    // ── 5. The shared helpers: one escape function, and CSV cells that cannot split or run ──
    var q = String.fromCharCode(34);
    var csv = window._ip && window._ip.csvCell;
    step("csvCell:" + !!(csv
      && csv("Doe, Jane") === q + "Doe, Jane" + q
      && csv("=1+1") === q + "'=1+1" + q
      && csv("say " + q + "hi" + q) === q + "say " + q + q + "hi" + q + q + q));
    step("escHtml:" + (typeof window.escHtml === "function" && window.escHtml("<" + q + "'&") === "&lt;&quot;&#39;&amp;"));

    // ── 6. Each account has its own chat: its own saved sessions, kept while you switch away and back ──
    async function switchTo(email) {
      var badge2 = document.getElementById("navProviderBadge");
      if (badge2) badge2.click();
      var target = await until(function () {
        var items = document.querySelectorAll(".nav-account-menu-item");
        for (var i = 0; i < items.length; i++) {
          if ((items[i].textContent || "").indexOf(email) >= 0) return items[i];
        }
        return null;
      }, 6000);
      var before2 = fetchCount();
      if (target) target.click();
      await until(function () { return fetchCount() > before2 && statsVisible(); }, 12000);
      await wait(1200);   // the scan's own 600 ms settle
    }
    function chatText() { return (document.getElementById("ssChatMessages") || {}).textContent || ""; }
    function listText() { return (document.getElementById("ssHistoryList") || {}).textContent || ""; }

    var chatTab = document.querySelector('.tab[data-view="smartsearch"]');
    if (chatTab) chatTab.click();
    // the empty chat: grouped starter questions, and Send on the same row as the text box
    await until(function () { return document.querySelector("#ssChatMessages .ss-suggest-group"); }, 3000);
    var sendR = (document.getElementById("ssChatSend") || { getBoundingClientRect: function () { return {}; } }).getBoundingClientRect();
    var inR = (document.getElementById("ssChatInput") || { getBoundingClientRect: function () { return {}; } }).getBoundingClientRect();
    step("chatStarters:" + (document.querySelectorAll("#ssChatMessages .ss-suggest-group").length === 5
      && !!document.querySelector('#ssChatMessages .ss-suggest[data-q^="Show my payment and renewal reminders"]')
      && sendR.top < inR.bottom && sendR.bottom > inR.top && sendR.left >= inR.right));
    var chatItem = await until(function () { return document.querySelector("#ssHistoryList .ss-history-item"); }, 6000);
    step("chatListsOwnSessions:" + !!(chatItem && listText().indexOf("Chat in two") >= 0 && listText().indexOf("Chat in one") < 0));
    if (chatItem) chatItem.click();
    await until(function () { return chatText().indexOf("answer in Chat in two") >= 0; }, 6000);
    step("chatRestores:" + (chatText().indexOf("answer in Chat in two") >= 0));
    var pinEl = document.getElementById("ssAgentPin");
    var badgeEl = document.querySelector("#ssChatMessages .ss-user-agent");
    step("agentPinned:" + !!(pinEl && !pinEl.hidden && pinEl.textContent.indexOf("Cleanup") >= 0
      && badgeEl && badgeEl.textContent.indexOf("Cleanup") >= 0
      && (document.getElementById("ssChatInput") || {}).placeholder.indexOf("Ask Cleanup") === 0));
    var reviewAll = await until(function () { return document.querySelector("#ssChatMessages .ss-rep-review-all"); }, 3000);
    step("chatReport:" + (document.querySelectorAll("#ssChatMessages .ss-rep-card").length === 2 && !!document.querySelector("#ssChatMessages .ss-rep-care")));
    if (reviewAll) reviewAll.click();
    await wait(150);
    var rm = document.getElementById("selectionReviewModal");
    var groupRows = document.querySelectorAll("#selectionReviewTable .sr-group-row");
    // "Review all" leaves out the needs-care group and opens Review grouped by the agent's groups
    step("chatReviewButton:" + !!(reviewAll && reviewAll.textContent.indexOf("Review all 1") >= 0 && rm && rm.style.display === "flex"
      && groupRows.length === 1 && groupRows[0].textContent.indexOf("Newsletters") >= 0));
    var gcb = document.querySelector("#selectionReviewTable .sr-group-cb");
    if (gcb) { gcb.checked = true; gcb.dispatchEvent(new Event("change", { bubbles: true })); }
    await wait(50);
    var before3 = window.__calls.filter(function (c) { return c === "addInclusionMails"; }).length;
    var addDeep = document.getElementById("selectionReviewDeepSearch");
    if (addDeep) addDeep.click();
    await wait(100);
    step("reviewAddDeep:" + (window.__calls.filter(function (c) { return c === "addInclusionMails"; }).length === before3 + 1));
    var gsel = document.getElementById("selectionReviewGroup");
    if (gsel) { gsel.value = "sender"; gsel.dispatchEvent(new Event("change")); }
    await wait(100);
    var senderRows = document.querySelectorAll("#selectionReviewTable .sr-group-row");
    step("reviewGroupsBySender:" + (senderRows.length === 1 && senderRows[0].textContent.indexOf("1 email") >= 0));
        var rc = document.getElementById("selectionReviewClose"); if (rc) rc.click();
    await wait(100);
    // The report's cards line up (same row → buttons at the same height), and a sender row opens just its emails
    var cardsEl = document.querySelectorAll("#ssChatMessages .ss-rep-card");
    var btns = document.querySelectorAll("#ssChatMessages .ss-rep-card .ss-rep-review");
    // one group per row: the second card sits below the first, full width
    var r0 = cardsEl[0] && cardsEl[0].getBoundingClientRect(), r1 = cardsEl[1] && cardsEl[1].getBoundingClientRect();
    step("reportAligned:" + !!(cardsEl.length === 2 && btns.length === 2 && r0 && r1 && r1.top >= r0.bottom && Math.abs(r0.width - r1.width) < 1));
    var senderBtn = document.querySelector('#ssChatMessages .ss-rep-sender[data-sender="billing@corp.com"]');
    if (senderBtn) senderBtn.click();
    await wait(150);
    var rm2 = document.getElementById("selectionReviewModal");
    step("reportSenderClick:" + !!(senderBtn && rm2 && rm2.style.display === "flex"
      && document.querySelectorAll("#selectionReviewTable .selection-review-row").length === 2
      && document.querySelectorAll("#selectionReviewTable .sr-group-row").length === 0));
    var rc2 = document.getElementById("selectionReviewClose"); if (rc2) rc2.click();
    await wait(100);
    var srcLink = document.querySelector("#ssChatMessages .ss-sources-link");
    if (srcLink) srcLink.click();
    var found = await until(function () { return document.querySelector("#ssSourcesModal .ds-found"); }, 3000);
    var srcHead = ((document.querySelector("#ssSourcesModal .ss-src-head") || {}).textContent || "");
    step("sourcesFoundByMeaning:" + !!(found && document.querySelectorAll("#ssSourcesModal .ds-found").length === 1 && srcHead.indexOf("1 found by meaning") >= 0));
    var srcClose = document.querySelector("#ssSourcesModal [data-src-close]"); if (srcClose) srcClose.click();
    await wait(50);

    var layout = document.getElementById("ssLayout");
    var toggle = document.getElementById("ssHistoryToggle");
    if (toggle) toggle.click();
    var hiddenAfter = layout.classList.contains("ss-history-hidden");
    if (toggle) toggle.click();
    step("chatSidebarToggles:" + (hiddenAfter !== layout.classList.contains("ss-history-hidden")));

    await switchTo("one@example.com");
    chatTab = document.querySelector('.tab[data-view="smartsearch"]');
    if (chatTab) chatTab.click();
    await until(function () { return document.querySelector("#ssHistoryList .ss-history-item"); }, 6000);
    chatTab = document.querySelector('.tab[data-view="smartsearch"]');
    if (chatTab) chatTab.click();
    await until(function () { return document.querySelector("#ssHistoryList .ss-history-item"); }, 6000);
    step("chatSwitchedAccount:" + (listText().indexOf("Chat in one") >= 0 && listText().indexOf("Chat in two") < 0 && chatText().indexOf("Chat in two") < 0));

    await switchTo("two@example.com");
    chatTab = document.querySelector('.tab[data-view="smartsearch"]');
    if (chatTab) chatTab.click();
    await wait(300);
    step("chatRetainedOnReturn:" + (chatText().indexOf("answer in Chat in two") >= 0));

    // ── The page's AI action, and the Agent Hub's read-only preview of a built-in ──
    try {
    var sunTab = document.querySelector('.tab[data-view="sunburst"]');
    if (sunTab) sunTab.click();
    await wait(150);
    var aiBtn = document.getElementById("aiActionBtn");
    var aiShown = !!(aiBtn && !aiBtn.hidden && aiBtn.textContent.indexOf("Clean up with AI") >= 0);
    if (aiBtn) aiBtn.click();
    await until(function () { return (document.getElementById("ssChatInput") || {}).value === "Find the clutter in my inbox and group it for review."; }, 4000);
    step("aiActionRuns:" + (aiShown && (document.getElementById("ssChatInput") || {}).value === "Find the clutter in my inbox and group it for review."));
    var ci = document.getElementById("ssChatInput"); if (ci) ci.value = "";
    var agTab = document.querySelector('.tab[data-view="agents"]');
    if (agTab) agTab.click();
    var agCard = await until(function () { return document.querySelector('#agList .ag-card[data-id="builtin:finance"]'); }, 4000);
    if (agCard) agCard.click();
    await wait(100);
    var agDetail = (document.getElementById("agDetail") || {});
    step("agentPreviewOnly:" + !!(agCard && !document.querySelector('#agList .ag-card[data-id="builtin:cleanup"]')
      && !agDetail.querySelector('[data-tab="edit"]') && !agDetail.querySelector('#agSaveBtn')
      && (agDetail.textContent || "").indexOf("How much did I spend each month?") >= 0));
    } catch (err) { step("aiBlockError:" + (err && err.message)); }

    // Trends has its own tab: comparison cards and a chart that actually has height
    var trTab = document.querySelector('.tab[data-view="trends"]');
    if (trTab) trTab.click();
    var trChart = await until(function () { var c = document.getElementById("trendChart"); return c && c._echartsInstance ? c : null; }, 4000);
    step("trendsTab:" + !!(trChart && trChart.offsetHeight >= 200 && document.querySelectorAll("#trendsView .dp-stat").length === 4
      && !document.querySelector('#dailypieView [data-dp-page="trends"]')));

    // Review: an agent group with two senders opens at its senders; a sender opens to its emails (left open, last)
    var allIds3 = (window._ip.messages || []).map(function (m) { return String(m.id); });
    window._ip.reviewIds(allIds3, { groups: [{ label: "Frequent mail you rarely open", needsCare: false, ids: allIds3 }], groupBy: "agent", expand: true });
    await wait(150);
    var subRows = document.querySelectorAll("#selectionReviewTable .sr-group-sub");
    var billing = Array.prototype.filter.call(subRows, function (r) { return r.textContent.indexOf("billing@corp.com") >= 0; })[0];
    if (billing) billing.click();
    await wait(150);
    step("reviewNestedSenders:" + (document.querySelectorAll("#selectionReviewTable .sr-group-row:not(.sr-group-sub)").length === 1
      && subRows.length === 2 && document.querySelectorAll("#selectionReviewTable .sr-depth-2").length === 2));

    result.calls = window.__calls;
    result.errors = window.__errors;
    result.fetchOptions = window.__fetchOptions || null;

    var pre = document.createElement("pre");
    pre.id = "__smoke_result";
    pre.textContent = JSON.stringify(result);
    document.body.appendChild(pre);
  })();
})();
`;

function build() {
  let html = fs.readFileSync(path.join(RENDERER, "index.html"), "utf8");
  // The renderer scripts live in public/ and electron-vite copies that folder to the
  // renderer root — in the source tree they are one level down.
  html = html.replace(/<script src="([^"]+)"><\/script>/g, '<script src="public/$1"></script>');
  // The stub has to exist before the renderer scripts run; the driver after them.
  html = html.replace(
    /<script src="public\/shell\.js"><\/script>/,
    `<script>${STUB}</script>\n  <script src="public/shell.js"></script>`,
  );
  html = html.replace(
    /<\/body>/,
    `  <script>${DRIVER}</script>\n  </body>`,
  );
  fs.writeFileSync(HARNESS, html);
}

function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.log("SKIP: no Chrome/Chromium found — cannot run the renderer smoke test.");
    process.exit(0);
  }
  build();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "inboxpie-smoke-"));
  let dom = "";
  let stderr = "";
  try {
    const res = execFileSync(
      chrome,
      [
        "--headless",
        "--disable-gpu",
        "--no-sandbox",
        "--allow-file-access-from-files",
        "--enable-logging=stderr",
        "--v=0",
        `--user-data-dir=${userDataDir}`,
        "--virtual-time-budget=60000",
        "--dump-dom",
        `file://${HARNESS}`,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000, maxBuffer: 64 * 1024 * 1024 },
    );
    // execFileSync returns stdout as a string; spawnSync-style errors carry it on .stdout.
    dom = typeof res === "string" ? res : res.stdout || "";
    stderr = typeof res === "string" ? "" : res.stderr || "";
  } catch (e) {
    dom = e.stdout || "";
    stderr = e.stderr || "";
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    if (!process.argv.includes("--keep")) fs.rmSync(HARNESS, { force: true });
  }

  if (process.env.SMOKE_VERBOSE) {
    const lines = stderr.split("\n").filter((l) => /CONSOLE|ERROR:.*\.js/.test(l));
    console.log(lines.slice(0, 60).join("\n"));
  }

  const match = dom.match(/<pre id="__smoke_result">([\s\S]*?)<\/pre>/);
  if (!match) {
    console.error("FAIL: the driver never reported a result — the renderer did not get that far.");
    console.error("dom bytes:", dom.length);
    const progress = dom.match(/data-smoke-steps="([^"]*)"/);
    const err = dom.match(/data-smoke-err="([^"]*)"/);
    console.error("page error:", err ? err[1] : "(none)");
    console.error("last steps:", progress ? progress[1].split("|").join(" | ") : "(none)");
    const lines = stderr.split("\n").filter((l) => /CONSOLE|Uncaught|Failed to load/.test(l));
    console.error(lines.slice(0, 40).join("\n"));
    process.exit(1);
  }
  const result = JSON.parse(
    match[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"),
  );

  console.log("steps:", result.steps.join(" | "));
  console.log("calls:", [...new Set(result.calls)].join(", "));
  for (const [name, sc] of Object.entries(result.scenarios || {})) {
    const accounts = (sc.fetches || []).map((f) => f.accountId);
    console.log(`  ${name}: fetched ${accounts.join(", ") || "nothing"} — dashboard shows ${sc.total} message(s)`);
  }
  if (result.errors.length) console.log("errors:", JSON.stringify(result.errors, null, 2));

  const problems = [];
  if (result.errors.length) problems.push("renderer errors: " + result.errors.join("; "));
  if (!result.steps.includes("accountCard:true")) problems.push("no account card rendered on the home screen");
  if (!result.steps.includes("statsBar:true")) problems.push("the scan never completed (no stats bar)");
  if (!result.steps.includes("progressHidden:true")) problems.push("the progress bar is still showing");
  if (!result.steps.includes("switcherItem:true")) problems.push("the account switcher listed no other account");
  if (!result.steps.includes("switchedScan:true")) problems.push("switching account did not start a scan");
  if (!result.steps.includes("syncFetched:true")) problems.push("Sync now did not fetch anything");
  for (const [key, why] of [
    ["browseInAnalytics", "Browse is not in the Analytics nav section"],
    ["browseRows", "Browse rendered no rows"],
    ["browseReads", "clicking a Browse row did not show its content in the reading pane"],
    ["browsePill", "selecting a Browse row did not show the floating selection pill"],
    ["csvCell", "a CSV cell does not quote commas or defuse a leading ="],
    ["chatListsOwnSessions", "the chat sidebar did not list only the active account's sessions"],
    ["chatRestores", "clicking a saved session did not restore its messages"],
    ["chatSidebarToggles", "the chat history toggle did not hide/show the panel"],
    ["chatSwitchedAccount", "after switching account the chat still showed the other account's sessions or messages"],
    ["chatRetainedOnReturn", "switching back to an account did not bring its open chat back"],
    ["escHtml", "the shared escHtml helper is missing or does not escape quotes"],
    ["sentToFilters", "choosing Sent to: CC'd did not narrow the stats to the CC'd email"],
    ["dailyPieRenders", "DailyPie did not draw its tiles and new-sender row"],
    ["dailyPieReview", "clicking a DailyPie tile did not open Review"],
    ["dailyPieDatePicker", "picking a day 40 days back in DailyPie did not ask for that day, mark the date button, or say \"on <date>\""],
    ["pieDayPicker", "PieView did not say \"No email on\" for a picked day with no mail, or All did not bring the chart back"],
    ["contactsList", "Contacts did not list one row per sender with an A–Z index"],
    ["activityAudit", "Activity did not name the account, list a move's emails, merge all accounts, or offer the Problems filter and CSV export"],
    ["newMailPopup", "a New mail event did not show the popup for this account only, or Show did not close it, or another account's mail opened one"],
    ["browseWhen", "Browse was not grouped by when (Today, Yesterday, …) or its rows showed no time of arrival"],
    ["offlineBanner", "going offline did not show the offline line in the banner, or coming back did not say Back online"],
    ["updatePopup", "an update event did not show the version and notes, Download did not open the link, or Later did not keep it away"],
    ["galaxyRenders", "the Galaxy tab did not show, or did not draw you, the domains and their senders"],
    ["chatReport", "an agent answer did not show its review groups as report cards"],
    ["reviewGroupsBySender", "Review's \"Group by sender\" did not show one row per sender"],
    ["chatReviewButton", "an agent report's \"Review all\" did not open Review grouped by the agent's groups"],
    ["aiActionRuns", "\"Clean up with AI\" in the analytics header did not open AgentChat with the cleanup request"],
    ["agentPreviewOnly", "the Agent Hub listed a page action, or showed Edit/Save for a built-in agent instead of a preview with its request"],
    ["chatStarters", "the empty chat did not show the five groups of starter questions, or Send is not on the text box's row"],
    ["trendsTab", "the Trends tab did not show its four comparison cards and a chart with height"],
    ["agentPinned", "a chat asked with an agent did not pin the agent in the input, or its question had no agent badge"],
    ["reportAligned", "the report's groups are not laid out one per row, full width"],
    ["reportSenderClick", "clicking a sender on a report card did not open Review with just that sender's emails"],
    ["reviewNestedSenders", "an open agent group in Review did not show its senders, or a sender did not open to its emails"],
    ["deepSearchPage", "the Deep search page did not show the text download and Deep search counts"],
    ["browseDeepChip", "Browse did not mark the Deep search email, or \"In Deep search\" did not filter to it"],
    ["ollamaAddModel", "Settings did not list the Ollama models with Delete on added ones, or Add model saved a name whose test failed / did not save one that passed"],
    ["deepSearchSwitch", "the Settings switch did not turn Deep search off (and hide its controls) and back on"],
    ["reviewAddDeep", "\"Add checked to Deep search\" in Review did not ask the main process to add the emails"],
    ["sourcesFoundByMeaning", "chat sources did not mark the email found by meaning, or the header did not count it"],
  ]) {
    if (!result.steps.includes(key + ":true")) problems.push(why);
  }
  const viewBefore = (result.steps.find((s) => s.startsWith("viewBeforeSync:")) || "").split(":")[1];
  const viewAfter = (result.steps.find((s) => s.startsWith("viewAfterSync:")) || "").split(":")[1];
  if (viewBefore && viewBefore !== viewAfter) {
    problems.push(`Sync now moved the user off ${viewBefore} (it must keep the view — startScan({keepView:true}))`);
  }

  // The scan must not look the folders up for every account — that is what happens when
  // the dashboard was not armed for the account the user picked.
  const fetchAt = result.calls.indexOf("fetchAllMail");
  const lookupAt = result.calls.indexOf("listFoldersForScan");
  if (fetchAt < 0) problems.push("the scan never asked for mail");
  if (lookupAt >= 0 && (fetchAt < 0 || lookupAt < fetchAt)) {
    problems.push("the scan looked the folders up for every account before fetching (listFoldersForScan came first)");
  }

  // Each fetch must carry the account the user picked.
  const home = result.scenarios.home || { fetches: [] };
  if (!home.fetches.length) problems.push("the home screen did not fetch any mail");
  else {
    const opts = home.fetches[home.fetches.length - 1];
    if (opts.accountId !== "acct_1") problems.push("the home screen scanned the wrong account (" + JSON.stringify(opts.accountId) + ")");
    if (!Array.isArray(opts.folderSelections) || !opts.folderSelections.length) {
      problems.push("the home screen scan carried no folder selection");
    }
  }
  const sw = result.scenarios.switch || { fetches: [] };
  if (sw.fetches.length > 1) {
    const opts = sw.fetches[sw.fetches.length - 1];
    if (opts.accountId !== "acct_2") problems.push("the switcher scanned the wrong account (" + JSON.stringify(opts.accountId) + ")");
  }
  const total = result.steps.find((s) => s.startsWith("statTotal:"));
  if (total && total === "statTotal:0") problems.push("the dashboard shows no messages");

  if (problems.length) {
    console.error("FAIL:\n - " + problems.join("\n - "));
    process.exit(1);
  }
  console.log("OK: the home screen → account → scan flow works.");
}

main();
