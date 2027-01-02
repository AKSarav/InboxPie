// dashboard.js — Mail Audit Dashboard v2
(function () {
  "use strict";
  const escHtml = window.escHtml;
  const escAttr = escHtml;

  let allMessages = [];
  /**
   * Bumped at the start of every startScan() call. A scan captures its own number and
   * checks it's still current before applying results — so a slow scan for an account the
   * user already switched away from can't land its (now-irrelevant) results on top of a
   * newer scan that started after it and finished first.
   */
  let scanGeneration = 0;
  let selectedIds = new Set();
  // Browse (intelligence.js) shares this selection with the floating pill + review modal.
  (window._ip = window._ip || {}).selectedIds = selectedIds;
  let currentView = "sunburst";
  /** Domains expanded in By Domain tab (chevron open). */
  const expandedDomains = new Set();
  /** Sender emails expanded in By Sender (year breakdown). */
  const expandedSenders = new Set();
  /** Sender/year rows expanded in By Sender (month breakdown). */
  const expandedSenderYears = new Set();

  const timelineState = {
    windowMonths: 24,
    offsetMonths: 0,
    selectedMonth: null,
  };
  const reviewState = {
    query: "",
    sort: "date-desc",
    // How the Review list is grouped: "none" | "sender" | "domain" | "agent" (the groups an agent made).
    group: "none",
    agentGroups: null,        // [{ label, needsCare, ids: Set }] — set when an agent's report opened Review
    openGroups: new Set(),    // group keys expanded to their emails
  };
  const reviewCheckedIds = new Set();
  /** Virtual scroll tuning for the selection review table — must match .selection-review-row height in CSS. */
  const SR_ROW_HEIGHT = 54;
  const SR_VIRTUAL_BUFFER = 8;
  let privacyMaskEnabled = false;
  const DEFAULT_FOLDER_TYPES = ["inbox", "sent", "archives", "junk"];
  /** Selected scan folders as `${accountId}::${path}` keys. */
  let selectedFolderKeys = new Set();
  let scanFolderList = [];
  let folderListLoaded = false;
  /** Last domain drill-down shown under PieView (for refresh on privacy toggle). */
  let sunburstDetailState = null;
  
  /** Filter folders for view rendering (subset of scanned data). Empty = show all. */
  let viewFilterFolderKeys = new Set();
  // Expose live reference so intelligence.js can read the active filter without polling.
  window._ipGetViewFilter = function () { return viewFilterFolderKeys; };
  /** Folders present in current scan results (for filter dropdown). */
  let scannedFolderList = [];
  // Session-only view filters (ported from the Thunderbird add-on): a transient "focus on this" view, not a preference.
  let unreadOnlyEnabled = false;
  let sentToFilter = "all";   // "all" | "to" | "cc" | "other" — each record's `addressed`

  const PALETTE = [
    "#3b82f6", "#8b5cf6", "#ec4899", "#14b8a6", "#f97316",
    "#06b6d4", "#a855f7", "#eab308", "#ef4444", "#22c55e",
    "#6366f1", "#f43f5e", "#0ea5e9", "#d946ef", "#84cc16"
  ];
  function colorFor(i) { return PALETTE[i % PALETTE.length]; }
  window._ip.colorFor = colorFor;

  function initViewChart(hostId, option) {
    if (!window.echarts) return;
    const el = document.getElementById(hostId);
    if (!el) return;
    // Theme-aware: re-created when the app theme changed since the chart was first made.
    window._ipChart.mount(el).setOption(option, true);
    // Defer resize until after browser layout (fixes empty chart when view was display:none)
    requestAnimationFrame(() => el._echartsInstance && el._echartsInstance.resize());
  }

  // Theme-aware colors — read CSS vars at render time
  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  // Outside label for donut charts: colour from the app theme, and no outline/shadow (ECharts
  // otherwise adds a text border, which looks smudged on the light background).
  function pieLabel(fontSize) {
    return {
      formatter: "{b}\n{d}%",
      fontSize,
      color: cssVar("--text-secondary") || undefined,
      textBorderWidth: 0,
      textShadowBlur: 0,
    };
  }

  const $ = (s) => document.querySelector(s);
  const scanBtn     = $("#scanBtn");
  const accountSelect = $("#accountSelect");

  /**
   * Fill the account dropdown.
   *
   * The options always describe the provider the dashboard is currently talking to, so
   * they are rebuilt whenever that provider changes (see inboxpiePrepareScan) — a stale
   * list leaves the dropdown claiming "All Accounts" while the app scans one account.
   */
  function populateAccountSelect(accounts) {
    const allOption = accountSelect.querySelector('option[value="all"]');
    accountSelect.innerHTML = "";
    if (allOption) accountSelect.appendChild(allOption);
    accounts.forEach((a) => {
      const opt = document.createElement("option");
      opt.value = a.id;
      const originalText = `${a.name} (${a.type})`;
      opt.dataset.originalText = originalText;
      opt.textContent = privacyMaskEnabled ? maskAccountText(originalText) : originalText;
      accountSelect.appendChild(opt);
    });
  }

  // ══════════════════════════════════════════
  //  INIT
  // ══════════════════════════════════════════
  async function init() {
    // Load saved theme
    const saved = localStorage.getItem("mail-audit-theme") || "dark";
    document.documentElement.setAttribute("data-theme", saved);
    updateThemeIcon(saved);

    // Display the current email provider in the nav footer
    const providerId = localStorage.getItem("inboxpie-selected-provider");
    if (providerId) renderAccountSwitcherBadge(providerId);
    initAccountSwitcher();

    // Load saved privacy mask setting
    privacyMaskEnabled = localStorage.getItem("mail-audit-privacy-mask") === "true";
    updatePrivacyToggle();

    // Theme toggle
    $("#themeToggle").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme");
      const next = cur === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("mail-audit-theme", next);
      updateThemeIcon(next);
      // Re-render current view with new theme colors
      if (allMessages.length > 0) switchView(currentView);
      // Charts a view doesn't redraw itself (AgentChat widgets) are re-themed in place.
      window._ipChart.rethemeAll();
    });

    // Unread only / Sent to — narrow every view, the stats, exports and selections.
    $("#unreadOnlyToggle").addEventListener("change", (e) => {
      unreadOnlyEnabled = e.target.checked;
      if (allMessages.length > 0) { updateStats(); switchView(currentView); }
    });
    $("#sentToFilter").addEventListener("change", (e) => {
      sentToFilter = e.target.value;
      if (allMessages.length > 0) { updateStats(); switchView(currentView); }
    });

    // Sync now — check the server for new mail, like any other mail client.
    //
    // The reset that used to live on this button is destructive and irreversible, so it
    // moved to Settings → Factory settings; this button only ever adds mail.
    const syncBtn = document.getElementById("syncBtn");
    if (syncBtn) syncBtn.addEventListener("click", () => { syncNow(syncBtn); });
    window._ip = window._ip || {};
    window._ip.syncNow = () => syncNow(syncBtn);   // Activity's "Retry" on a failed sync

    // Privacy mask toggle
    $("#privacyToggle").addEventListener("click", () => {
      privacyMaskEnabled = !privacyMaskEnabled;
      localStorage.setItem("mail-audit-privacy-mask", privacyMaskEnabled);
      updatePrivacyToggle();
      updateAccountSelectDisplay();
      const folderDropdown = $("#folderDropdown");
      if (folderDropdown?.style.display === "block") {
        if (isViewFilterMode()) renderViewFilterDropdown();
        else renderScanFolderDropdown();
      } else if (isViewFilterMode()) {
        updateViewFilterLabel();
      }
      const detailSnapshot = sunburstDetailState
        ? { domain: sunburstDetailState.domain, msgs: sunburstDetailState.msgs.slice() }
        : null;
      if (allMessages.length > 0) switchView(currentView);
      if (currentView === "sunburst" && detailSnapshot) {
        showDomainDetail(detailSnapshot.domain, detailSnapshot.msgs);
      }
    });

    $("#legendPanel").addEventListener("click", (e) => {
      const item = e.target.closest(".legend-clickable");
      if (!item) return;
      const matches = legendItemMessages(item.dataset.filterType, item.dataset.filterValue);
      const allSelected = matches.length > 0 && matches.every((m) => selectedIds.has(m.id));
      matches.forEach((m) => { if (allSelected) removeSelectedId(String(m.id)); else selectedIds.add(m.id); });
      updateStats();
      renderSunburst();
    });
    // PieView day filter: All / Today / Yesterday / a picked day (any past day), as in the add-on
    document.querySelectorAll("[data-pie-day]").forEach((b) => b.addEventListener("click", () => {
      setPieDay(b.dataset.pieDay === "all" ? null : pieDayStart(Date.now(), Number(b.dataset.pieDay)));
    }));
    $("#pieDateBtn").addEventListener("click", () => {
      const picker = $("#pieDatePicker");
      const t = new Date();
      picker.max = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
      try { picker.showPicker(); } catch { picker.focus(); }
    });
    $("#pieDatePicker").addEventListener("change", (e) => {
      if (!e.target.value) return;
      const [y, mo, d] = e.target.value.split("-").map(Number);
      setPieDay(new Date(y, mo - 1, d).getTime());
    });
    $("#sunburstResetBtn").addEventListener("click", () => {
      const chart = $("#sunburstChart")?._echartsInstance;
      if (chart) chart.dispatchAction({ type: "sunburstRootToNode" });   // no target = back to the whole chart
    });

    $("#sunburstDetail").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-select-email]");
      if (!btn || !sunburstDetailState) return;
      e.preventDefault();
      selectSenderForReview(btn.getAttribute("data-select-email"), sunburstDetailState.msgs);
    });

    // Floating selection pill — follows the user around the analytics views and opens the review modal
    $("#floatingSelectionBar").addEventListener("click", () => {
      if (selectedIds.size > 0) showSelectionReviewModal();
    });
    $("#floatingSelectionReviewBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      if (selectedIds.size > 0) showSelectionReviewModal();
    });
    $("#floatingSelectionResetBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      if (selectedIds.size > 0) clearSelection();
    });

    // Folder selection
    initFolderSelection();

    // Accounts
    try {
      const accounts = await browser.runtime.sendMessage({ action: "getAccounts" });
      populateAccountSelect(accounts || []);
    } catch (e) {
      console.warn("Could not fetch accounts:", e);
    }

    scanBtn.addEventListener("click", () => startScan());
    accountSelect.addEventListener("change", resetDashboard);
    document.querySelectorAll(".tab").forEach((t) =>
      t.addEventListener("click", () => switchView(t.dataset.view))
    );


    // Sidebar collapse toggle
    const sidebarToggleBtn = document.getElementById("sidebarToggleBtn");
    const leftNav = document.getElementById("leftNav");
    if (sidebarToggleBtn && leftNav) {
      // Load collapsed state from localStorage
      const isCollapsed = localStorage.getItem("sidebar-collapsed") === "true";
      if (isCollapsed) {
        leftNav.classList.add("collapsed");
        updateSidebarToggleIcon(true);
      }
      
      sidebarToggleBtn.addEventListener("click", () => {
        const collapsed = leftNav.classList.toggle("collapsed");
        localStorage.setItem("sidebar-collapsed", collapsed);
        updateSidebarToggleIcon(collapsed);
      });
    }

    // Export buttons
    $("#exportCsvBtn").addEventListener("click", exportCSV);
    $("#exportJsonBtn").addEventListener("click", exportJSON);

    // Click a row (not its checkbox) to read it in the pane beside the list.
    $("#selectionReviewTable").addEventListener("click", (e) => {
      const row = e.target.closest(".selection-review-row");
      if (!row || e.target.closest(".sr-col-check")) return;
      e.preventDefault();
      openReviewPane(row.getAttribute("data-id"));
    });
    $("#selectionReviewPane").addEventListener("click", (e) => {
      if (e.target.closest("[data-close-pane]")) closeReviewPane();
    });

    $("#app").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const act = btn.getAttribute("data-action");
      if (act === "bulk-review") {
        e.preventDefault();
        showSelectionReviewModal();
      }
    });

    // Progress listener
    browser.runtime.onMessage.addListener((msg) => {
      if (msg.action === "progress") {
        if (msg.scanId !== undefined && msg.scanId !== scanGeneration) {
          console.log(`[scan] ignoring progress from stale scanId=${msg.scanId} (current scanGeneration=${scanGeneration})`);
        } else {
          $("#progressText").textContent = `Scanned ${msg.count.toLocaleString()} messages…`;
          $("#progressFill").style.width = "60%";
        }
      }
      if (msg.action === "deleteProgress") {
        $("#progressText").textContent = `Moving ${msg.moved}/${msg.total} to Trash…`;
      }
      if (msg.action === "moveProgress") {
        $("#progressText").textContent = `Moving ${msg.moved}/${msg.total} messages…`;
      }
      // Enrichment indexing events (ADR 001) — share state with intelligence.js via window._ip
      if (msg.action === "enrichmentStarted") {
        window._ip = window._ip || {};
        window._ip.enrichStats = { status: 'indexing', total: msg.total };
        if (window._ip.onEnrichUpdate) window._ip.onEnrichUpdate(window._ip.enrichStats);
      }
      if (msg.action === "enrichmentDone") {
        window._ip = window._ip || {};
        window._ip.enrichStats = {
          status: 'done',
          senders: msg.senders,
          domains: msg.domains,
          edges: msg.edges,
          indexedMessages: msg.indexedMessages,
          totalMessages: msg.totalMessages,
          skipped: msg.totalMessages - msg.indexedMessages,
          indexedAt: new Date().toISOString(),
        };
        if (window._ip.onEnrichUpdate) window._ip.onEnrichUpdate(window._ip.enrichStats);
      }
      // Knowledge extraction progress (ADR 003 Phase 2)
      if (msg.action === "extractionProgress" || msg.action === "extractionComplete" || msg.action === "extractionLog") {
        window._ip = window._ip || {};
        if (window._ip.onExtractionProgress) window._ip.onExtractionProgress(msg);
      }
      // FalkorDB Lite install progress
      if (msg.action === "falkorInstallProgress") {
        window._ip = window._ip || {};
        if (window._ip.onFalkorInstallProgress) window._ip.onFalkorInstallProgress(msg.line);
      }
    });
  }

  function updateThemeIcon(theme) {
    $("#themeToggle").textContent = theme === "dark" ? "☀" : "☾";
    $("#themeToggle").title = theme === "dark" ? "Switch to Light" : "Switch to Dark";
  }

  function updatePrivacyToggle() {
    const btn = $("#privacyToggle");
    if (privacyMaskEnabled) {
      btn.classList.add("active");
      btn.title = "Privacy mode ON — emails masked. Click to show full emails.";
    } else {
      btn.classList.remove("active");
      btn.title = "Privacy mode OFF — full emails shown. Click to mask emails.";
    }
  }

  function updateSidebarToggleIcon(isCollapsed) {
    const collapseIcon = document.querySelector(".toggle-icon-collapse");
    const expandIcon = document.querySelector(".toggle-icon-expand");
    if (collapseIcon && expandIcon) {
      if (isCollapsed) {
        collapseIcon.style.display = "none";
        expandIcon.style.display = "block";
      } else {
        collapseIcon.style.display = "block";
        expandIcon.style.display = "none";
      }
    }
  }

  function updateAccountSelectDisplay() {
    const select = accountSelect;
    Array.from(select.options).forEach((opt) => {
      if (opt.value === "all") return;
      const original = opt.dataset.originalText || opt.textContent;
      opt.dataset.originalText = original;
      opt.textContent = privacyMaskEnabled ? maskAccountText(original) : original;
    });
  }

  function maskAccountText(text) {
    return text.replace(/([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g, (match, local, domain) => {
      return maskEmail(`${local}@${domain}`);
    });
  }

  function maskEmail(email) {
    if (!email || !email.includes("@")) return email;
    const [local, domain] = email.split("@");
    const maskedLocal = local.length <= 1 ? `${local}***` : `${local.charAt(0)}***`;
    return `${maskedLocal}@${maskDomain(domain)}`;
  }

  function maskDomain(domain) {
    if (!domain || typeof domain !== "string") return domain || "";
    const trimmed = domain.trim();
    if (!trimmed || trimmed === "unknown") return domain;
    const parts = trimmed.split(".");
    if (parts.length < 2) return `${trimmed.charAt(0)}***`;
    const tld = parts[parts.length - 1];
    const base = parts.slice(0, -1).join(".");
    return `${base.charAt(0)}***.${tld}`;
  }

  function displayEmail(email) {
    return privacyMaskEnabled ? maskEmail(email) : email;
  }

  function displayDomain(domain) {
    return privacyMaskEnabled ? maskDomain(domain) : domain;
  }

  function displayAccount(account) {
    if (!account) return "";
    if (!privacyMaskEnabled) return account;
    return maskAccountText(String(account));
  }

  function looksLikeEmail(value) {
    return typeof value === "string" && value.includes("@");
  }

  function looksLikeDomain(value) {
    return typeof value === "string" && !value.includes("@") && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value.trim());
  }

  function displayPrivateLabel(label) {
    if (!privacyMaskEnabled || label == null) return label;
    const text = String(label);
    if (looksLikeEmail(text)) return displayEmail(text);
    if (looksLikeDomain(text)) return displayDomain(text);
    return maskAccountText(text);
  }

  function maskFolderName(name) {
    if (!name || typeof name !== "string") return name || "";
    const trimmed = name.trim();
    if (!trimmed) return name;
    if (looksLikeEmail(trimmed)) return maskEmail(trimmed);
    if (looksLikeDomain(trimmed)) return maskDomain(trimmed);
    if (trimmed.length <= 1) return `${trimmed}***`;
    return `${trimmed.charAt(0)}***`;
  }

  function maskFolderPath(path) {
    if (!path || typeof path !== "string") return path || "";
    return path.split("/").map((segment) => maskFolderName(segment)).join("/");
  }

  function displayFolderName(name, path) {
    const leaf = name || (path ? path.split("/").pop() : "") || "";
    if (!privacyMaskEnabled) return leaf;
    return leaf ? maskFolderName(leaf) : "";
  }

  function displaySenderName(name, email) {
    const n = name || "";
    if (!privacyMaskEnabled) return n || displayEmail(email);
    if (looksLikeEmail(n) || n.toLowerCase() === String(email || "").toLowerCase()) {
      return displayEmail(email || n);
    }
    return n;
  }

  // ══════════════════════════════════════════
  //  FOLDER SELECTION
  // ══════════════════════════════════════════
  function folderKey(accountId, path) {
    return `${accountId}::${path}`;
  }

  function parseFolderKey(key) {
    const idx = key.indexOf("::");
    return { accountId: key.slice(0, idx), path: key.slice(idx + 2) };
  }

  function loadSavedFolderSelections() {
    const saved = localStorage.getItem("mail-audit-folder-selections");
    if (!saved) return;
    try {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) {
        selectedFolderKeys = new Set(parsed);
      }
    } catch (e) {
      console.warn("Could not parse saved folder selections:", e);
    }
  }

  function saveFolderSelections() {
    localStorage.setItem("mail-audit-folder-selections", JSON.stringify(Array.from(selectedFolderKeys)));
  }

  function getLegacyFolderTypes() {
    const saved = localStorage.getItem("mail-audit-folder-types");
    if (!saved) return [...DEFAULT_FOLDER_TYPES];
    try {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch (e) {
      console.warn("Could not parse saved folder types:", e);
    }
    return [...DEFAULT_FOLDER_TYPES];
  }

  function applyDefaultFolderSelections() {
    const types = getLegacyFolderTypes();
    const typeMatches = new Set();
    for (const folder of scanFolderList) {
      if (types.includes(folder.type)) {
        typeMatches.add(folderKey(folder.accountId, folder.path));
      }
    }
    selectedFolderKeys.clear();
    for (const folder of scanFolderList) {
      const key = folderKey(folder.accountId, folder.path);
      if (typeMatches.has(key)) {
        selectedFolderKeys.add(key);
        continue;
      }
      for (const matchKey of typeMatches) {
        const { accountId, path } = parseFolderKey(matchKey);
        if (folder.accountId === accountId && folder.path.startsWith(`${path}/`)) {
          selectedFolderKeys.add(key);
          break;
        }
      }
    }
    if (selectedFolderKeys.size === 0) {
      const inbox = scanFolderList.find((f) => f.type === "inbox");
      if (inbox) selectedFolderKeys.add(folderKey(inbox.accountId, inbox.path));
    }
    saveFolderSelections();
  }

  function syncFolderSelectionsToList() {
    const validKeys = new Set(scanFolderList.map((f) => folderKey(f.accountId, f.path)));
    selectedFolderKeys = new Set(Array.from(selectedFolderKeys).filter((key) => validKeys.has(key)));
    if (selectedFolderKeys.size === 0) applyDefaultFolderSelections();
  }

  async function loadScanFolders() {
    const acctVal = accountSelect.value;
    const accountId = acctVal === "all" ? null : acctVal;
    scanFolderList = await browser.runtime.sendMessage({ action: "listFoldersForScan", accountId });
    folderListLoaded = true;
    syncFolderSelectionsToList();
  }

  function isViewFilterMode() {
    return allMessages.length > 0;
  }

  function getFolderCheckboxes() {
    const list = $("#folderDropdownList");
    if (!list) return [];
    if (isViewFilterMode()) {
      return list.querySelectorAll('input[type="checkbox"][data-filterable="true"]');
    }
    return list.querySelectorAll('input[type="checkbox"]');
  }

  function syncSelectedFoldersFromDom() {
    const checkboxes = $("#folderDropdownList")?.querySelectorAll('input[type="checkbox"]') || [];
    // No checkboxes rendered means the dropdown is in its placeholder state (e.g. right
    // after resetDashboard()), not "the user unchecked everything" — syncing from it would
    // silently wipe out a selection a caller (like the account switcher) just set directly.
    if (checkboxes.length === 0) {
      console.log("[folders] syncSelectedFoldersFromDom: no checkboxes in DOM, leaving selectedFolderKeys untouched");
      return;
    }
    selectedFolderKeys.clear();
    checkboxes.forEach((cb) => {
      if (cb.checked) selectedFolderKeys.add(cb.value);
    });
    saveFolderSelections();
    updateFolderBadge();
  }

  function getScannedFolderKeys() {
    return new Set(scannedFolderList.map((f) => folderKey(f.accountId, f.path)));
  }

  function getUnscannedFolderList() {
    const scannedKeys = getScannedFolderKeys();
    return scanFolderList.filter((f) => !scannedKeys.has(folderKey(f.accountId, f.path)));
  }

  async function ensureScanFolderListLoaded() {
    if (!folderListLoaded) await loadScanFolders();
  }

  function appendFolderSectionHeader(list, title, note) {
    const hdr = document.createElement("div");
    hdr.className = "folder-dropdown-section";
    hdr.textContent = title;
    if (note) {
      const noteEl = document.createElement("div");
      noteEl.className = "folder-dropdown-section-note";
      noteEl.textContent = note;
      hdr.appendChild(noteEl);
    }
    list.appendChild(hdr);
  }

  function appendAccountHeader(list, accountName, showAccountGroups, lastAccountIdRef, accountId) {
    if (!showAccountGroups || accountId === lastAccountIdRef.value) return;
    lastAccountIdRef.value = accountId;
    const hdr = document.createElement("div");
    hdr.className = "folder-dropdown-account";
    hdr.textContent = displayAccount(accountName);
    list.appendChild(hdr);
  }

  function renderFolderDropdown() {
    if (isViewFilterMode()) renderViewFilterDropdown();
    else renderScanFolderDropdown();
  }

  function renderScanFolderDropdown() {
    const list = $("#folderDropdownList");
    const header = $("#folderDropdownHeader");
    const footer = $("#folderDropdownFooter");
    if (header) header.textContent = "Select folders to scan";
    if (footer) {
      footer.style.display = "none";
      clearElement(footer);
    }
    clearElement(list);
    if (!scanFolderList.length) {
      const empty = document.createElement("div");
      empty.className = "folder-dropdown-empty";
      empty.textContent = "No folders found";
      list.appendChild(empty);
      return;
    }

    let lastAccountId = null;
    const showAccountGroups = accountSelect.value === "all";
    scanFolderList.forEach((folder) => {
      if (showAccountGroups && folder.accountId !== lastAccountId) {
        lastAccountId = folder.accountId;
        const hdr = document.createElement("div");
        hdr.className = "folder-dropdown-account";
        hdr.textContent = displayAccount(folder.accountName);
        list.appendChild(hdr);
      }

      const key = folderKey(folder.accountId, folder.path);
      const label = document.createElement("label");
      label.className = "folder-option";
      label.style.paddingLeft = `${14 + folder.depth * 16}px`;

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = key;
      cb.checked = selectedFolderKeys.has(key);
      cb.addEventListener("change", function () {
        syncSelectedFoldersFromDom();
      });

      const span = document.createElement("span");
      span.textContent = displayFolderName(folder.name, folder.path);

      label.appendChild(cb);
      label.appendChild(span);

      if (folder.isScanned) {
        const badge = document.createElement("span");
        badge.className = "folder-indexed-badge folder-scanned";
        badge.title = "Already scanned";
        badge.textContent = "scanned";
        label.appendChild(badge);
      }

      list.appendChild(label);
    });
    updateFolderBadge();
  }

  async function refreshFolderDropdown() {
    const list = $("#folderDropdownList");
    clearElement(list);
    const loading = document.createElement("div");
    loading.className = "folder-dropdown-empty";
    loading.textContent = "Loading folders…";
    list.appendChild(loading);
    try {
      await loadScanFolders();
      renderScanFolderDropdown();
    } catch (e) {
      clearElement(list);
      const err = document.createElement("div");
      err.className = "folder-dropdown-empty";
      err.textContent = `Could not load folders: ${e.message}`;
      list.appendChild(err);
    }
  }

  function initFolderSelection() {
    loadSavedFolderSelections();
    updateFolderBadge();

    const dropdown = $("#folderDropdown");
    const list = $("#folderDropdownList");

    $("#folderSelectBtn").addEventListener("click", async (e) => {
      e.stopPropagation();
      const isVisible = dropdown.style.display === "block";
      if (isVisible) {
        dropdown.style.display = "none";
        return;
      }
      dropdown.style.display = "block";
      if (isViewFilterMode()) {
        await renderViewFilterDropdown();
      } else if (!folderListLoaded) {
        await refreshFolderDropdown();
      } else {
        renderScanFolderDropdown();
      }
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".folder-select-wrap")) {
        dropdown.style.display = "none";
      }
    });

    list.addEventListener("change", (e) => {
      if (e.target.type !== "checkbox") return;
      if (isViewFilterMode()) applyViewFilterFromCheckboxes();
      else updateSelectedFolders();
    });

    $("#folderSelectAll").addEventListener("click", (e) => {
      e.preventDefault();
      handleFolderSelectAll();
    });

    $("#folderSelectNone").addEventListener("click", (e) => {
      e.preventDefault();
      handleFolderSelectNone();
    });
  }

  function handleFolderSelectAll() {
    const checkboxes = getFolderCheckboxes();
    checkboxes.forEach((cb) => { cb.checked = true; });
    if (isViewFilterMode()) {
      viewFilterFolderKeys.clear();
      onViewFilterApply();
    } else {
      scanFolderList.forEach((folder) => {
        selectedFolderKeys.add(folderKey(folder.accountId, folder.path));
      });
      updateSelectedFolders();
    }
  }

  function handleFolderSelectNone() {
    const checkboxes = getFolderCheckboxes();
    checkboxes.forEach((cb) => { cb.checked = false; });
    if (isViewFilterMode()) {
      viewFilterFolderKeys.clear();
      onViewFilterApply();
    } else {
      selectedFolderKeys.clear();
      updateSelectedFolders();
    }
  }

  function updateSelectedFolders() {
    const checkboxes = getFolderCheckboxes();
    selectedFolderKeys.clear();
    checkboxes.forEach((cb) => {
      if (cb.checked) selectedFolderKeys.add(cb.value);
    });
    saveFolderSelections();
    updateFolderBadge();
  }

  function updateFolderBadge() {
    const badge = $("#folderCountBadge");
    const label = $("#folderSelectLabel");
    if (label) label.textContent = "Folders";
    if (!badge) return;
    badge.textContent = selectedFolderKeys.size;
    badge.style.display = selectedFolderKeys.size > 0 ? "inline-block" : "none";
  }

  /**
   * Build scannedFolderList from allMessages after a scan.
   */
  function buildScannedFolderList() {
    const folderMap = {};
    allMessages.forEach((m) => {
      const key = folderKey(m.accountId, m.folder);
      if (!folderMap[key]) {
        folderMap[key] = {
          accountId: m.accountId,
          accountName: m.account || m.accountId,
          path: m.folder,
          name: m.folder ? m.folder.split("/").pop() : "(Unknown)",
          count: 0,
        };
      }
      folderMap[key].count++;
    });
    scannedFolderList = Object.values(folderMap).sort((a, b) => b.count - a.count);
  }

  async function renderViewFilterDropdown() {
    const list = $("#folderDropdownList");
    const header = $("#folderDropdownHeader");
    const footer = $("#folderDropdownFooter");
    if (!list) return;

    if (header) header.textContent = "Filter scanned folders";
    clearElement(list);
    if (footer) {
      footer.style.display = "none";
      clearElement(footer);
    }

    if (!scannedFolderList.length) {
      const empty = document.createElement("div");
      empty.className = "folder-dropdown-empty";
      empty.textContent = "No scanned folders available";
      list.appendChild(empty);
      return;
    }

    try {
      await ensureScanFolderListLoaded();
    } catch (e) {
      const err = document.createElement("div");
      err.className = "folder-dropdown-empty";
      err.textContent = `Could not load folder list: ${e.message}`;
      list.appendChild(err);
      return;
    }

    const showAccountGroups = accountSelect.value === "all";
    const unscannedFolders = getUnscannedFolderList();

    appendFolderSectionHeader(
      list,
      "Scanned folders",
      "Toggle folders included in the current report"
    );

    let lastAccountId = { value: null };
    scannedFolderList.forEach((folder) => {
      appendAccountHeader(list, folder.accountName, showAccountGroups, lastAccountId, folder.accountId);

      const key = folderKey(folder.accountId, folder.path);
      const label = document.createElement("label");
      label.className = "folder-option";

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = key;
      cb.dataset.folderName = folder.name;
      cb.dataset.filterable = "true";
      cb.checked = viewFilterFolderKeys.size === 0 || viewFilterFolderKeys.has(key);

      const nameSpan = document.createElement("span");
      nameSpan.textContent = displayFolderName(folder.name, folder.path);
      nameSpan.style.flex = "1";

      const countSpan = document.createElement("span");
      countSpan.textContent = folder.count.toLocaleString();
      countSpan.style.fontSize = "11px";
      countSpan.style.color = "var(--text-muted)";
      countSpan.style.fontFamily = "var(--font-mono)";

      label.appendChild(cb);
      label.appendChild(nameSpan);
      label.appendChild(countSpan);
      list.appendChild(label);
    });

    if (unscannedFolders.length > 0) {
      appendFolderSectionHeader(
        list,
        "Not scanned",
        "These folders were not included in the current scan"
      );

      lastAccountId = { value: null };
      unscannedFolders.forEach((folder) => {
        appendAccountHeader(list, folder.accountName, showAccountGroups, lastAccountId, folder.accountId);

        const row = document.createElement("div");
        row.className = "folder-option folder-option-unscanned";
        row.style.paddingLeft = `${14 + folder.depth * 16}px`;

        const nameSpan = document.createElement("span");
        nameSpan.textContent = displayFolderName(folder.name, folder.path);

        row.appendChild(nameSpan);
        list.appendChild(row);
      });

      if (footer) {
        footer.style.display = "block";
        const note = document.createElement("p");
        note.textContent = `${unscannedFolders.length.toLocaleString()} folder${unscannedFolders.length === 1 ? "" : "s"} not included in this scan. Reset the dashboard to choose folders and scan again.`;
        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "btn btn-secondary btn-small";
        resetBtn.textContent = "Reset & choose folders";
        resetBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const ok = confirm(
            "Reset the dashboard? Scan results will be cleared so you can choose folders and scan again."
          );
          if (!ok) return;
          $("#folderDropdown").style.display = "none";
          resetDashboard();
        });
        footer.appendChild(note);
        footer.appendChild(resetBtn);
      }
    }

    updateViewFilterLabel();
  }

  function applyViewFilterFromCheckboxes() {
    const checkboxes = getFolderCheckboxes();
    const checkedCount = Array.from(checkboxes).filter((cb) => cb.checked).length;
    const totalCount = checkboxes.length;

    viewFilterFolderKeys.clear();
    if (checkedCount !== totalCount && checkedCount !== 0) {
      checkboxes.forEach((cb) => {
        if (cb.checked) viewFilterFolderKeys.add(cb.value);
      });
    }

    onViewFilterApply();
  }

  function onViewFilterApply() {
    expandedDomains.clear();
    expandedSenders.clear();
    expandedSenderYears.clear();
    sunburstDetailState = null;
    timelineState.selectedMonth = null;

    updateViewFilterLabel();
    updateStats();
    switchView(currentView);
  }

  function updateViewFilterLabel() {
    const label = $("#folderSelectLabel");
    const badge = $("#folderCountBadge");
    const checkboxes = getFolderCheckboxes();
    const checkedCount = Array.from(checkboxes).filter((cb) => cb.checked).length;
    const totalCount = checkboxes.length;

    if (label) {
      if (viewFilterFolderKeys.size === 0 || checkedCount === totalCount || checkedCount === 0) {
        label.textContent = "All scanned";
      } else if (viewFilterFolderKeys.size === 1) {
        const checked = Array.from(checkboxes).find((cb) => cb.checked);
        label.textContent = displayFolderName(checked?.dataset.folderName) || "1 folder";
      } else {
        label.textContent = `${viewFilterFolderKeys.size} folders selected`;
      }
    }

    if (badge) {
      const unscannedCount = getUnscannedFolderList().length;
      if (viewFilterFolderKeys.size === 0) {
        badge.textContent = String(scannedFolderList.length);
        badge.title = unscannedCount
          ? `Showing all ${scannedFolderList.length} scanned folder(s). ${unscannedCount} not scanned.`
          : "Showing all scanned folders";
      } else {
        badge.textContent = String(viewFilterFolderKeys.size);
        badge.title = `Filtering to ${viewFilterFolderKeys.size} scanned folder(s)`;
      }
      badge.style.display = "inline-block";
    }
  }

  // ══════════════════════════════════════════
  //  RESET (account change)
  // ══════════════════════════════════════════
  function resetDashboard() {
    // Stop the previous account's sync: otherwise its banner stays and the next scan waits behind it (scanQueue).
    browser.runtime.sendMessage({ action: "cancelSync" }).catch(function () {});
    allMessages = [];
    if (window._ip) window._ip.messages = [];
    // Browse and AgentChat live under Intelligence.
    var navIntelligence = document.getElementById("navIntelligence");
    if (navIntelligence) navIntelligence.style.display = "none";
    selectedIds.clear();
    expandedDomains.clear();
    expandedSenders.clear();
    expandedSenderYears.clear();
    timelineState.windowMonths = 24;
    timelineState.offsetMonths = 0;
    unreadOnlyEnabled = false;
    sentToFilter = "all";
    timelineState.selectedMonth = null;
    reviewState.query = "";
    reviewState.sort = "date-desc";
    currentView = "sunburst";
    sunburstDetailState = null;
    folderListLoaded = false;
    viewFilterFolderKeys.clear();
    scannedFolderList = [];
    scanFolderList = [];
    selectedFolderKeys.clear();
    saveFolderSelections();

    const folderHeader = $("#folderDropdownHeader");
    const folderLabel = $("#folderSelectLabel");
    if (folderHeader) folderHeader.textContent = "Select folders to scan";
    if (folderLabel) folderLabel.textContent = "Folders";
    updateFolderBadge();

    const folderDropdown = $("#folderDropdown");
    if (folderDropdown) folderDropdown.style.display = "none";

    const folderList = $("#folderDropdownList");
    if (folderList) {
      clearElement(folderList);
      const empty = document.createElement("div");
      empty.className = "folder-dropdown-empty";
      empty.textContent = "Open to load folders…";
      folderList.appendChild(empty);
    }

    const folderFooter = $("#folderDropdownFooter");
    if (folderFooter) {
      folderFooter.style.display = "none";
      clearElement(folderFooter);
    }

    $("#selectionReviewModal").style.display = "none";
    $("#deleteModal").style.display = "none";
    $("#folderModal").style.display = "none";

    $("#progressArea").style.display = "none";
    $("#statsBar").style.display = "none";
    $("#viewTabs").style.display = "none";
    $("#exportBar").style.display = "none";
    $("#landingState").style.display = "flex";

    document.querySelectorAll(".view-panel").forEach((p) => (p.style.display = "none"));
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelector('.tab[data-view="sunburst"]')?.classList.add("active");

    $("#statTotal").textContent = "0";
    $("#statSenders").textContent = "0";
    $("#statUnread").textContent = "0";
    $("#statUnreadPct").textContent = "";
    $("#statUnreadFill").style.width = "0%";
    updateHeaderTitle("sunburst");
    $("#floatingSelectionBar").style.display = "none";
    $("#floatingSelectionCount").textContent = "0";
    lastSelectedStatCount = null;

    if ($("#sunburstChart")?._echartsInstance) $("#sunburstChart")._echartsInstance.clear();
    clearElement($("#sunburstCenterStat"));
    clearElement($("#legendPanel"));
    clearElement($("#sunburstDetail"));
    clearElement($("#senderTable"));
    clearElement($("#domainTable"));
    clearElement($("#sizeInsights"));
    clearElement($("#timelineChart"));
    clearElement($("#timelineControls"));
    clearElement($("#timelineInsights"));

    const senderSearch = $("#senderSearch");
    const domainSearch = $("#domainSearch");
    if (senderSearch) senderSearch.value = "";
    if (domainSearch) domainSearch.value = "";

    scanBtn.disabled = false;
    scanBtn.querySelector(".btn-text").style.display = "inline";
    scanBtn.querySelector(".btn-loader").style.display = "none";
    $("#progressFill").style.width = "0%";
  }

  // ══════════════════════════════════════════
  //  ACCOUNT SWITCHER (nav footer) — persistent switcher across every connected account
  // ══════════════════════════════════════════

  function providerBadgeHtml(providerId) {
    const IMAP_BADGE =
      '<svg width="22" height="22" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true" style="display:inline-block;vertical-align:middle;color:var(--text-primary, #111);">' +
        '<rect x="2" y="4" width="16" height="12" rx="2"/><path d="M2.5 5.5l6.3 4.6a2 2 0 0 0 2.4 0l6.3-4.6"/>' +
      '</svg>';
    return IMAP_BADGE;
  }

  function renderAccountSwitcherBadge(providerId) {
    const navBadge = $("#navProviderBadge");
    if (navBadge) navBadge.innerHTML = providerBadgeHtml(providerId);
  }

  // ── Remote-account status subtext ────────────────────────────────────────────
  //
  // IMAP accounts are the only ones with a server to be in sync with, so they — and only
  // they — get a status line under the address. The main process records the outcome of the
  // last real contact with that server (src/main/imap/status.ts), so this is a fact about the
  // account, not a guess: "Connected · 2 min ago", "Sign-in expired", "Connection failed".

  /** "2 min ago" for a SQLite UTC timestamp ("YYYY-MM-DD HH:MM:SS"), null when unusable. */
  function timeAgoShort(iso) {
    if (!iso) return null;
    var then = new Date(String(iso).replace(' ', 'T') + (String(iso).includes('Z') ? '' : 'Z')).getTime();
    if (isNaN(then)) return null;
    var mins = Math.max(0, Math.round((Date.now() - then) / 60000));
    if (mins < 1) return "just now";
    if (mins < 60) return mins + " min ago";
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + (hrs === 1 ? " hr ago" : " hrs ago");
    var days = Math.round(hrs / 24);
    return days + (days === 1 ? " day ago" : " days ago");
  }

  /** The status line under an account's address — null for local accounts, which have no server. */
  function accountStatusSub(m) {
    var sync = m && m.sync;
    if (!sync) return null;
    var when = timeAgoShort(sync.lastSyncedAt);
    if (sync.status === "auth_required") return { kind: "auth_required", text: "Sign-in expired" };
    if (sync.status === "error") return { kind: "error", text: "Connection failed" };
    if (sync.status === "ok") {
      return { kind: "ok", text: when ? "Synced " + when : "Connected · never synced" };
    }
    return { kind: "unknown", text: "Never synced" };
  }

  function closeAccountMenu() {
    const menu = $("#navAccountMenu");
    const btn = $("#navProviderBadge");
    if (menu) menu.style.display = "none";
    if (btn) btn.setAttribute("aria-expanded", "false");
  }

  function openAccountMenu() {
    const menu = $("#navAccountMenu");
    const btn = $("#navProviderBadge");
    if (!menu || !btn || !window.inboxpie || !window.inboxpie.getMailboxes) return;

    menu.innerHTML = '<div class="nav-account-menu-label">Loading accounts…</div>';
    const rect = btn.getBoundingClientRect();
    menu.style.left = `${Math.round(rect.right + 8)}px`;
    menu.style.bottom = `${Math.round(window.innerHeight - rect.bottom)}px`;
    menu.style.display = "block";
    btn.setAttribute("aria-expanded", "true");

    window.inboxpie.getMailboxes().then((mailboxes) => {
      const activeId = localStorage.getItem("inboxpie-selected-account") || "";
      clearElement(menu);

      const label = document.createElement("div");
      label.className = "nav-account-menu-label";
      label.textContent = "Accounts";
      menu.appendChild(label);

      (mailboxes || []).forEach((m) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "nav-account-menu-item" + (m.id === activeId ? " active" : "");
        const icon = document.createElement("span");
        icon.className = "nav-account-menu-item-icon";
        icon.innerHTML = providerBadgeHtml(m.mailProvider);

        // Name, plus a status line for remote accounts (local ones have no server to sync with).
        const body = document.createElement("span");
        body.className = "nav-account-menu-item-body";
        const text = document.createElement("span");
        text.className = "nav-account-menu-item-text";
        text.textContent = displayEmail(m.name);
        body.appendChild(text);

        const sub = accountStatusSub(m);
        if (sub) {
          const subEl = document.createElement("span");
          subEl.className = "nav-account-menu-item-sub";
          const dot = document.createElement("span");
          dot.className = "status-dot " + sub.kind;
          const subText = document.createElement("span");
          subText.className = "nav-account-menu-sub-text";
          subText.textContent = sub.text;
          subEl.appendChild(dot);
          subEl.appendChild(subText);
          body.appendChild(subEl);
        }

        row.appendChild(icon);
        row.appendChild(body);
        row.addEventListener("click", () => switchToAccount(m.id, m.mailProvider));
        menu.appendChild(row);
      });

      const sep = document.createElement("div");
      sep.className = "nav-account-menu-sep";
      menu.appendChild(sep);

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "nav-account-menu-item nav-account-menu-add";
      addBtn.textContent = "+ Add account";
      addBtn.addEventListener("click", () => {
        closeAccountMenu();
        // showScreen/initProviderStep are private to shell.js's own IIFE and were never
        // exposed on window, so calling them bare here (or from the Home button, which has
        // the same bug) is a silent no-op. window.inboxpieOpenImapSetup is the one bridge
        // shell.js actually exposes for "jump back to the provider picker from inside the
        // app shell" (see its definition in shell.js) — use that instead.
        if (window.inboxpieOpenImapSetup) {
          window.inboxpieOpenImapSetup();
        } else {
          console.warn("[switcher] window.inboxpieOpenImapSetup unavailable — cannot open the provider picker");
        }
      });
      menu.appendChild(addBtn);
    }).catch((e) => {
      console.error("[account switcher] could not load accounts:", e);
      clearElement(menu);
      const err = document.createElement("div");
      err.className = "nav-account-menu-label";
      err.textContent = "Could not load accounts";
      menu.appendChild(err);
    });
  }

  let accountSwitchInFlight = false;

  async function switchToAccount(accountId, providerId) {
    closeAccountMenu();
    console.log(`[switcher] clicked account=${accountId} provider=${providerId}`);
    if (accountSwitchInFlight) { console.log("[switcher] ignored — a switch is already in flight"); return; }
    if (accountId === localStorage.getItem("inboxpie-selected-account")) { console.log("[switcher] ignored — already the active account"); return; }
    if (!window.inboxpie || !window.inboxpie.getAccountResumeState) { console.warn("[switcher] window.inboxpie.getAccountResumeState unavailable"); return; }

    accountSwitchInFlight = true;
    const switcherBtn = $("#navProviderBadge");
    if (switcherBtn) switcherBtn.style.opacity = "0.5";
    showToast("Switching account…");

    try {
      const state = await window.inboxpie.getAccountResumeState(accountId);
      console.log("[switcher] getAccountResumeState resolved:", state);
      if (!state) {
        showToast("That account hasn't been scanned yet. Use + Add account to set it up.", { kind: "error" });
        return;
      }

      // Server-side "active account/provider" MUST be committed before the scan fires —
      // every downstream handler (folder listing, fetchAllMail, Virtual Box, graph, …)
      // resolves the account from server state, not from this call's arguments. Racing
      // the scan against these writes is what caused a switch to silently return the
      // wrong (often near-empty) account's mail.
      //
      // inboxpiePrepareScan does the commits, the dashboard reset and the folder
      // selection in one place — the home screen's account chooser uses it too.
      console.log("[switcher] preparing the dashboard for", state.accountId, "...");
      await window.inboxpiePrepareScan({
        providerId: state.providerId,
        accountId: state.accountId,
        folderSelections: state.folderSelections,
      });

      localStorage.setItem("inboxpie-selected-provider", state.providerId);
      localStorage.setItem("inboxpie-selected-account", state.accountId);
      renderAccountSwitcherBadge(state.providerId);
      // Scans are serialized (see startScan()) — if a previous scan is still running this
      // queues behind it rather than running concurrently, so it may sit on "Scanning…"
      // briefly before this account's own scan actually starts.
      console.log(`[switcher] clicking scanBtn to start the scan for ${state.accountId} (queues behind any in-flight scan)`);
      scanBtn.click();
    } catch (e) {
      console.error("[account switcher] switch failed:", e);
      showToast("Could not switch accounts: " + (e && e.message ? e.message : e), { kind: "error" });
    } finally {
      accountSwitchInFlight = false;
      if (switcherBtn) switcherBtn.style.opacity = "1";
    }
  }

  /**
   * Get the dashboard ready to scan one specific account, then let the caller start it.
   *
   * Two callers need this: the home screen's account chooser (shell.js) and the setup
   * wizard's "Start scan" (shell.js). Both must finish BEFORE the scan fires, because
   * everything downstream resolves the account from state the dashboard holds:
   *
   *   - the provider and the account have to be committed server-side — every handler
   *     (folder listing, fetchAllMail, the Virtual Box, the graph) reads them from the
   *     server, not from the call's own arguments;
   *   - the folder selection has to describe THAT account. startScan() starts with an
   *     empty selection, and when it finds one it calls loadScanFolders() with
   *     accountSelect.value="all" — which rebuilds the selection against EVERY account.
   *     That lists folders for accounts the user never picked, and dies outright when
   *     one of them has an expired sign-in: the scan never starts and the dashboard sits
   *     there empty, with no progress and no error.
   *
   * Arming the selection here skips that lookup entirely.
   */
  window.inboxpiePrepareScan = async function (opts) {
    const providerId = opts.providerId;
    const accountId = opts.accountId && opts.accountId !== "all" ? opts.accountId : null;
    const folderSelections = opts.folderSelections || [];

    await Promise.all([
      window.inboxpie.setActiveProvider(providerId).catch(() => {}),
      accountId ? window.inboxpie.setActiveAccount(accountId).catch(() => {}) : Promise.resolve(),
    ]);

    // The dropdown was filled for whichever provider was active when the page loaded.
    // If this account belongs to another provider, rebuild the list now that the
    // provider has been switched server-side.
    if (!Array.from(accountSelect.options).some((o) => o.value === accountId)) {
      try {
        const accounts = await browser.runtime.sendMessage({ action: "getAccounts" });
        populateAccountSelect(accounts || []);
      } catch (e) {
        console.warn("[scan] could not refresh the account list:", e);
      }
    }

    // Remember where the account we are leaving was (rows ticked, the analytics view) — it is put back when we return.
    const leaving = window._ip.activeAccountId;
    if (leaving && leaving !== accountId) {
      const left = window._ip.session(leaving);
      left.selection = Array.from(selectedIds);
      left.view = currentView;
    }

    // Start from a clean dashboard — it also empties the folder dropdown, so the
    // selection below cannot be overwritten by stale checkboxes further down.
    resetDashboard();
    // From here on every part of the page that keeps per-account state works on THIS account's copy.
    window._ip.setActiveAccount(accountId);

    window.inboxpie.setScanOverride({
      accountId: accountId,
      folderSelections: folderSelections,
    });

    // The armed selection. folderListLoaded stays false on purpose: the scan uses this
    // set as-is, and the folder dropdown still loads the account's real folder list
    // when the user opens it.
    selectedFolderKeys.clear();
    folderSelections.forEach((f) => selectedFolderKeys.add(folderKey(f.accountId, f.path)));
    saveFolderSelections();
    updateFolderBadge();

    // No change event — the dashboard was just reset, and the event would reset it again.
    if (accountId && Array.from(accountSelect.options).some((o) => o.value === accountId)) {
      accountSelect.value = accountId;
    }
    console.log(
      `[scan] armed for account=${accountId ?? "all"} provider=${providerId} ` +
      `folders=${selectedFolderKeys.size}`,
    );
  };

  function initAccountSwitcher() {
    const btn = $("#navProviderBadge");
    if (!btn) return;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = $("#navAccountMenu");
      if (menu && menu.style.display === "block") closeAccountMenu();
      else openAccountMenu();
    });
    document.addEventListener("click", (e) => {
      const menu = $("#navAccountMenu");
      if (!menu || menu.style.display !== "block") return;
      if (!menu.contains(e.target) && e.target !== btn) closeAccountMenu();
    });
  }

  // ══════════════════════════════════════════
  //  INDEX MODE MODAL (one-time preference)
  // ══════════════════════════════════════════

  // ══════════════════════════════════════════
  //  SCAN
  // ══════════════════════════════════════════
  /**
   * Serializes every startScan() call through one promise chain — two scans must never run
   * concurrently against the same provider instance. scanGeneration already protects the
   * dashboard's OWN state from a late, stale result, but a provider's fetchMessages() call
   * (one shared provider instance across every account)
   * was never written to be called concurrently for two different accounts at once, and
   * this is the most plausible explanation for cross-account contamination (e.g. only one
   * message coming back) when a switch fires while a previous scan is still in flight.
   */
  let scanQueue = Promise.resolve();
  // The re-login banner (accounts.js) fires this once an account is signed in again — pull new mail now.
  window.addEventListener("inboxpie:reauthed", () => { startScan(); });

  function startScan(opts) {
    scanQueue = scanQueue
      .catch(() => {})
      .then(() => doStartScan(opts));
    return scanQueue;
  }

  let syncInFlight = false;

  /**
   * Sync now — check the mail server for new messages.
   *
   * This re-runs the scan over the same folders, which is what lets the server's
   * incremental sync (see src/main/imap/sync.ts) pick up whatever arrived since the last
   * one. The view the user is on is kept: a refresh should not yank them away from what
   * they were reading.
   */
  async function syncNow(btn) {
    if (syncInFlight) return;
    if (!allMessages.length) {
      showToast("Nothing scanned yet — scan a mailbox first.", { kind: "error" });
      return;
    }
    syncInFlight = true;
    if (btn) { btn.disabled = true; btn.classList.add("is-syncing"); }
    const before = allMessages.length;
    try {
      const result = await startScan({ keepView: true, label: "Checking the server for new mail…" });
      if (result && result.ok === false) {
        showToast("Sync failed: " + (result.error || "unknown error"), { kind: "error", ms: 6000 });
        return;
      }
      const added = allMessages.length - before;
      showToast(added > 0
        ? `Synced — ${added.toLocaleString()} new email${added === 1 ? "" : "s"}`
        : "Synced — no new mail");
    } catch (e) {
      console.error("[sync] failed:", e);
      showToast("Sync failed: " + (e && e.message ? e.message : e), { kind: "error", ms: 6000 });
    } finally {
      syncInFlight = false;
      if (btn) { btn.disabled = false; btn.classList.remove("is-syncing"); }
    }
  }

  /**
   * Reset the active account — destructive, and it cannot be undone.
   *
   * It lives in Settings → Factory settings rather than on a nav button: the circular
   * arrow next to the theme toggle used to wipe an account's scan results, vector index
   * and Virtual Box on a single click.
   */
  function resetActiveAccount() {
    const modal = $("#resetConfirmModal");
    if (!modal) return;
    modal.style.display = "flex";

    const cancelBtn = $("#resetConfirmCancel");
    const okBtn = $("#resetConfirmOk");

    cancelBtn.onclick = () => { modal.style.display = "none"; };

    okBtn.onclick = () => {
      modal.style.display = "none";
      // Clear only the ACTIVE account's data (scan results, stored email text) —
      // other connected accounts are untouched — then reload.
      browser.runtime.sendMessage({ action: "resetAccountData" }).then(() => {
        // Hard reload (Ctrl+Shift+Reload equivalent) — clears browser cache + resets app state.
        // Lands on the account list, where the user can pick an account to carry on with.
        location.reload(true);
      }).catch((err) => {
        console.error("[reset] resetAccountData failed:", err);
        // Fallback: just reload anyway
        location.reload(true);
      });
    };
  }
  window.inboxpieResetAccount = resetActiveAccount;

  /**
   * Put a mail list on screen: the shared message set, the folder filter, the stats bar and the current view.
   * Called with saved mail first (local first) and again with the synced result. `how.first` = this account's mail
   * appears for the first time (restore its ticked rows, land on its last view); `how.quiet` = a refresh of what is
   * already shown.
   */
  function showMessages(messages, opts, how) {
    allMessages = messages;
    // Sign-in problems arrive separately as an `imapAuthRequired` event (see accounts.js's banner).

    // Expose to intelligence.js (ADR 001: progressive enrichment)
    window._ip = window._ip || {};
    window._ip.messages = allMessages;
    // A new mail list (sync, or another account): Deep search marks it with this account's picks and rules
    if (window._ip.refreshDeepSearch) window._ip.refreshDeepSearch();
    window._ip.getFilteredMessages = getFilteredMessages;
    window._ip.openReviewWhere = function (match) {
      getFilteredMessages().filter(match).forEach(function (m) { selectedIds.add(m.id); });
      updateStats();
      if (selectedIds.size > 0) showSelectionReviewModal();
    };
    window._ip.openSenderReview = function (email) {
      window._ip.openReviewWhere(function (m) { return m.senderEmail === email; });
    };

    // Used by intelligence.js category drill-down
    window._ip.openCategoryReview = function (clusterRows) {
      selectedIds.clear();
      var byKey = {};
      allMessages.forEach(function (m) {
        var key = (m.subject || '').trim().toLowerCase() + '|' + (m.senderEmail || '').toLowerCase();
        byKey[key] = m;
      });
      clusterRows.forEach(function (r) {
        var key = (r.subject || '').trim().toLowerCase() + '|' + (r.sender_email || '').toLowerCase();
        if (byKey[key]) selectedIds.add(byKey[key].id);
      });
      updateStats();
      if (selectedIds.size > 0) showSelectionReviewModal();
    };

    // Select mail by id and open Review — DailyPie, Contacts, insight cards and the agents' "Review N emails".
    // Only mail loaded on this page can be reviewed; the result says how many of the ids that was.
    window._ip.reviewIds = function (ids, opts) {
      var byId = new Map(allMessages.map(function (m) { return [String(m.id), m.id]; }));
      var hits = (ids || []).map(String).filter(function (id) { return byId.has(id); });
      if (!opts || opts.replace !== false) selectedIds.clear();
      hits.forEach(function (id) { selectedIds.add(byId.get(id)); });
      // An agent's groups become Review's grouping; a big plain selection is grouped by sender.
      var groups = opts && opts.groups;
      reviewState.agentGroups = groups && groups.length
        ? groups.map(function (g) { return { label: g.label, needsCare: !!g.needsCare, ids: new Set((g.ids || []).map(String)) }; })
        : null;
      reviewState.group = (opts && opts.groupBy) || (reviewState.agentGroups ? "agent" : hits.length > 200 ? "sender" : "none");
      reviewState.openGroups.clear();
      // opened from one report card: show that group already open, at its senders
      if (opts && opts.expand && reviewState.agentGroups) reviewState.agentGroups.forEach(function (_, i) { reviewState.openGroups.add("agent:" + i); });
      updateStats();
      if (hits.length && !(opts && opts.open === false)) showSelectionReviewModal();
      return { selected: hits.length, missing: (ids || []).length - hits.length };
    };
    window._ip.displayEmail = displayEmail;
    window._ip.displayDomain = displayDomain;

    // Used by the Browse view (intelligence.js) to show toasts
    window._ip.showToast = showToast;

    // Show Mailbox + Intelligence nav sections

    var navIntelligence = document.getElementById("navIntelligence");
    if (navIntelligence) navIntelligence.style.display = "block";

    // Build scanned folder list for filtering
    buildScannedFolderList();
    if (!how.quiet) viewFilterFolderKeys.clear(); // a new mailbox shows all folders; a refresh keeps the user's filter

    const paint = () => {
      $("#progressArea").style.display = "none";
      $("#statsBar").style.display = "flex";
      $("#viewTabs").style.display = "flex";
      $("#exportBar").style.display = "flex";
      // Put back the rows this account had ticked when it was last open (only ones that still exist).
      const mine = window._ip.session();
      if (how.first && mine.selection.length) {
        const present = new Set(allMessages.map((m) => m.id));
        mine.selection.forEach((id) => { if (present.has(id)) selectedIds.add(id); });
        mine.selection = [];
      }
      updateStats();
      // Only render the folder dropdown when it is actually open. Rendering it here
      // made every scan list the account's folders over the network — a round trip
      // (and a "Finding your folders…" status) for a dropdown nobody is looking at.
      // The folder button's own handler renders it on demand.
      if ($("#folderDropdown")?.style.display === "block") renderViewFilterDropdown();
      // A sync keeps the user where they are; a scan drops them on the dashboard — on the view this account was last on.
      const lastView = mine.view && document.querySelector(`.tab[data-view="${mine.view}"]`) ? mine.view : "sunburst";
      // A quiet refresh leaves full-page views (Browse, chat, …) alone — re-rendering would lose the open email or
      // scroll position; they read the new mail the next time they render.
      if (how.quiet && isFullPageView(currentView)) return;
      switchView(opts && opts.keepView ? currentView : lastView);
    };
    // A first scan lets "Done — N messages" show for a moment; anything else paints at once.
    if (how.first && $("#progressArea").style.display !== "none") setTimeout(paint, 600); else paint();
  }

  async function doStartScan(opts) {
    const myGeneration = ++scanGeneration;
    console.log(`[scan #${myGeneration}] startScan() called. folderListLoaded=${folderListLoaded} selectedFolderKeys=${selectedFolderKeys.size} accountSelect.value=${accountSelect.value}`);

    if (folderListLoaded && !isViewFilterMode()) {
      syncSelectedFoldersFromDom();
    }

    if (selectedFolderKeys.size === 0) {
      if (!folderListLoaded) {
        console.log(`[scan #${myGeneration}] no folders selected yet — calling loadScanFolders() (uses accountSelect.value="${accountSelect.value}")`);
        try {
          await loadScanFolders();
        } catch (e) {
          // A dead saved login is handled by the "Sign in again" banner (accounts.js) — no
          // blocking alert for it. But the dashboard must not be left looking empty and
          // unexplained, so say what happened.
          if (!/ImapAuthError/.test(String(e && e.message))) {
            alert(`Could not load folders: ${e.message}`);
          } else {
            showToast("Couldn't reach the mail server — sign in again to sync.", { kind: "error", ms: 6000 });
          }
          return;
        }
      }
      if (selectedFolderKeys.size === 0) {
        alert("Please select at least one folder to scan.");
        return;
      }
    }

    if (myGeneration !== scanGeneration) {
      console.log(`[scan #${myGeneration}] superseded by scan #${scanGeneration} while loading folders — abandoning`);
      return;
    }

    const folderSelections = Array.from(selectedFolderKeys).map(parseFolderKey);
    console.log(`[scan #${myGeneration}] requesting fetchAllMail — accountSelect.value=${accountSelect.value} folderSelections=`, folderSelections);

    scanBtn.querySelector(".btn-text").style.display = "none";
    scanBtn.querySelector(".btn-loader").style.display = "inline";
    scanBtn.disabled = true;
    $("#landingState").style.display = "none";

    const acctVal = accountSelect.value;
    // Local first: show the mail already saved for these folders right away, then let the server sync add what is
    // new. Only a first scan (nothing saved) waits behind the progress bar.
    let shownSaved = false;
    if (!allMessages.length) {
      try {
        const saved = await browser.runtime.sendMessage({
          action: "getSavedMail",
          options: { accountId: acctVal === "all" ? null : acctVal, folderSelections },
        });
        if (myGeneration === scanGeneration && Array.isArray(saved) && saved.length) {
          console.log(`[scan #${myGeneration}] showing ${saved.length} saved message(s) while the server sync runs`);
          showMessages(saved, opts, { first: true });
          shownSaved = true;
        }
      } catch (e) {
        console.warn(`[scan #${myGeneration}] could not read saved mail:`, e);
      }
    }
    if (!shownSaved && !allMessages.length) {
      $("#progressArea").style.display = "block";
      $("#progressFill").style.width = "20%";
      $("#progressText").textContent = (opts && opts.label)
        ? opts.label
        : `Scanning ${folderSelections.length.toLocaleString()} folder${folderSelections.length === 1 ? "" : "s"}…`;
    }

    try {
      const result = await browser.runtime.sendMessage({
        action: "fetchAllMail",
        options: {
          accountId: acctVal === "all" ? null : acctVal,
          folderSelections,
          scanId: myGeneration,
        },
      });

      console.log(`[scan #${myGeneration}] fetchAllMail resolved: ${result.messages.length} message(s). current scanGeneration=${scanGeneration}`);
      if (myGeneration !== scanGeneration) {
        console.warn(`[scan #${myGeneration}] DROPPING stale result (${result.messages.length} messages) — a newer scan (#${scanGeneration}) is active. This is what used to silently corrupt the dashboard after a quick account switch.`);
        return;
      }

      const before = allMessages.length;
      const hadMail = before > 0;
      if (!hadMail) {
        $("#progressFill").style.width = "100%";
        $("#progressText").textContent = `Done — ${result.messages.length.toLocaleString()} messages loaded.`;
      }
      // Already showing mail (saved mail, or a sync): swap the data in place and keep the user where they are.
      showMessages(result.messages, hadMail ? { keepView: true } : opts, { first: !hadMail, quiet: hadMail });

      // Trigger background enrichment DB build (ADR 001)
      browser.runtime.sendMessage({ action: "enrichMessages", messages: allMessages })
        .catch(function () { /* enrichment failure is non-fatal */ });

      return { ok: true, count: allMessages.length };
    } catch (e) {
      $("#progressText").textContent = `Error: ${e.message}`;
      $("#progressFill").style.width = "0%";
      return { ok: false, error: e.message };
    } finally {
      scanBtn.querySelector(".btn-text").style.display = "inline";
      scanBtn.querySelector(".btn-loader").style.display = "none";
      scanBtn.disabled = false;
    }
  }

  let lastSelectedStatCount = null;

  // Views that take over the whole content area (no stats bar, and no analytics selection to act on).
  function isFullPageView(view) {
    return view === "smartsearch" || view === "agents" || view === "aisettings"
        || view === "browse" || view === "dailypie" || view === "trends" || view === "deepsearch" || view === "galaxy"
        || view === "accounts" || view === "activity";
  }

  function updateStats() {
    const msgs = getFilteredMessages();
    $("#statTotal").textContent = msgs.length.toLocaleString();
    $("#statSenders").textContent = new Set(msgs.map((m) => m.senderEmail)).size.toLocaleString();
    const unread = msgs.reduce((n, m) => n + (m.read ? 0 : 1), 0);
    $("#statUnread").textContent = unread.toLocaleString();
    const unreadPct = msgs.length ? Math.round((unread / msgs.length) * 100) : 0;
    $("#statUnreadPct").textContent = msgs.length ? `${unreadPct}%` : "";
    $("#statUnreadFill").style.width = unreadPct + "%";
    updateViewFilters();
    updateFloatingSelectionBar();
    updateBulkButtons();
  }

  /**
   * The Unread only and Sent to controls show counts from the folder-filtered pool (not narrowed by themselves), so
   * they stay meaningful either way. Mail synced before "Sent to" was recorded counts as not known yet until the next
   * sync reads it.
   */
  function updateViewFilters() {
    const pool = getFolderFilteredMessages();
    const unreadEl = $("#unreadOnlyCount");
    if (unreadEl) unreadEl.textContent = pool.filter((m) => !m.read).length.toLocaleString();
    const toggle = $("#unreadOnlyToggle");
    if (toggle) toggle.checked = unreadOnlyEnabled;
    const select = $("#sentToFilter");
    if (!select) return;
    const counts = { to: 0, cc: 0, other: 0 };
    let unknown = 0;
    for (const m of pool) { if (m.addressed in counts) counts[m.addressed]++; else if (m.addressed !== "self") unknown++; }
    const labels = { all: "All", to: "To me", cc: "CC'd", other: "Other (lists, BCC)" };
    for (const opt of select.options) {
      opt.textContent = opt.value === "all" ? labels.all : `${labels[opt.value]} (${counts[opt.value].toLocaleString()})`;
    }
    select.value = sentToFilter;
    select.title = unknown ? `${unknown.toLocaleString()} emails aren't sorted yet — the next sync reads who they were sent to.` : "";
  }

  /**
   * Floating selection pill — fixed to the viewport (not the scrolling body) so it stays visible
   * wherever you scroll, and shown on every analytics view while something is selected. Bumps
   * briefly whenever the count changes.
   */
  function updateFloatingSelectionBar() {
    const bar = $("#floatingSelectionBar");
    if (!bar) return;
    const count = selectedIds.size;
    $("#floatingSelectionCount").textContent = count.toLocaleString();
    // Browse is a full-page view too, but it selects emails like the analytics pages do.
    bar.style.display = count > 0 && (!isFullPageView(currentView) || currentView === "browse") ? "flex" : "none";
    if (count > 0 && lastSelectedStatCount !== null && count !== lastSelectedStatCount) {
      bar.classList.remove("bump");
      void bar.offsetWidth; // restart the animation even if it's still running
      bar.classList.add("bump");
    }
    lastSelectedStatCount = count;
  }

  window._ip.selectionChanged = updateFloatingSelectionBar;

  /** Clears the whole selection — shared by the review modal's Clear Selection button and the pill's reset button. */
  function clearSelection() {
    selectedIds.clear();
    updateStats();
    // Browse just repaints its ticks — a full re-render would close the open email and jump to the top.
    if (currentView === "browse" && window.paintBrowse) window.paintBrowse();
    else switchView(currentView);
  }

  function updateBulkButtons() {
    const senderBar = $("#senderBulkButtons");
    const domainBar = $("#domainBulkButtons");
    const sizeBar = $("#sizeBulkButtons");
    const timelineBar = $("#timelineBulkButtons");
    if (senderBar) senderBar.style.display = selectedIds.size > 0 && currentView === "sender" ? "flex" : "none";
    if (domainBar) domainBar.style.display = selectedIds.size > 0 && currentView === "domain" ? "flex" : "none";
    if (sizeBar) sizeBar.style.display = selectedIds.size > 0 && currentView === "size" ? "flex" : "none";
    if (timelineBar) timelineBar.style.display = selectedIds.size > 0 && currentView === "timeline" ? "flex" : "none";
    document.querySelectorAll(".bulk-delete-count").forEach((el) => {
      el.textContent = String(selectedIds.size);
    });
  }

  // One-line description under each analytics page's title.
  const VIEW_TAGLINES = {
    sunburst:      "Your mail by year, month and sending domain — click a slice to drill in",
    sender:        "Who fills your inbox, ranked — select senders to review or clean up",
    domain:        "Your mail grouped by sending domain",
    size:          "Find the emails and senders taking up the most space",
    timeline:      "How much mail arrives over time — click a month to inspect it",
    categories:    "Emails grouped by your Groups — click a category to see what's inside",
    subscriptions: "Recurring senders, detected by how often they email you",
    contacts:      "Every sender as a directory — click one to review their mail",
  };

  // The AI action each analytics page offers in its header (agent/agent-store.ts BUILTIN_ACTIONS).
  const VIEW_AI_ACTIONS = {
    sunburst: ["builtin:cleanup", "Clean up with AI"], sender: ["builtin:cleanup", "Clean up with AI"],
    domain: ["builtin:cleanup", "Clean up with AI"], size: ["builtin:cleanup", "Clean up with AI"],
    timeline: ["builtin:cleanup", "Clean up with AI"], subscriptions: ["builtin:unsubscribe", "Unsubscribe with AI"],
  };

  function updateHeaderTitle(view) {
    const title = $("#anTitle"), tagline = $("#anTagline");
    if (!title) return;
    const tab = document.querySelector(`.tab[data-view="${view}"]`);
    title.textContent = (tab && tab.dataset.label) || view;
    if (tagline) tagline.textContent = VIEW_TAGLINES[view] || "";
    // window._ip may not exist yet: this first runs at startup, before intelligence.js has loaded
    const ai = VIEW_AI_ACTIONS[view], btn = $("#aiActionBtn"), ip = window._ip || {};
    if (btn) {
      btn.hidden = !ai || !ip.runAgentAction || !(ip.agentsOn && ip.agentsOn()) || !allMessages.length;
      if (ai) { btn.dataset.action = ai[0]; $("#aiActionLabel").textContent = ai[1]; }
      btn.onclick = () => window._ip && window._ip.runAgentAction && window._ip.runAgentAction(btn.dataset.action);
    }
  }

  function switchView(view) {
    currentView = view;
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelector(`.tab[data-view="${view}"]`)?.classList.add("active");
    document.querySelectorAll(".view-panel").forEach((p) => (p.style.display = "none"));
    updateHeaderTitle(view);

    // Full-page views (mailbox + intelligence): hide scan header/stats/export chrome
    const isFullPage = isFullPageView(view);
    const anHeader   = $("#anHeader");
    const statsBar   = $("#statsBar");
    const exportBar  = $("#exportBar");
    const header     = $("#header");
    if (anHeader)  anHeader.style.display  = isFullPage ? "none" : "";
    if (statsBar)  statsBar.style.display  = isFullPage ? "none" : "flex";
    if (exportBar) exportBar.style.display = isFullPage ? "none" : "flex";
    if (header)    header.style.display    = isFullPage ? "none" : "";

    const panel = $(`#${view}View`);
    if (panel) {
      panel.style.display = "block";
      if (view === "sunburst") renderSunburst();
      else if (view === "sender") renderSenderTable();
      else if (view === "domain") renderDomainTable();
      else if (view === "size") renderSizeDashboard();
      else if (view === "timeline") renderTimeline();
      else if (view === "categories")   { if (window.renderCategories)   window.renderCategories(); }
      else if (view === "subscriptions"){ if (window.renderSubscriptions) window.renderSubscriptions(); }
      else if (view === "smartsearch")  { if (window.renderSmartSearch)  window.renderSmartSearch(); }
      else if (view === "agents")       { if (window.renderAgents)       window.renderAgents(); }
      else if (view === "aisettings")   { if (window.renderAISettings)   window.renderAISettings(); }
      else if (view === "accounts")     { if (window.renderAccounts)     window.renderAccounts(); }
      else if (view === "activity")     { if (window.renderActivity)     window.renderActivity(); }
      else if (view === "browse")       { if (window.renderBrowse)       window.renderBrowse(); }
      else if (view === "dailypie")     { if (window.renderDailyPie)     window.renderDailyPie(); }
      else if (view === "trends")       { if (window.renderTrends)       window.renderTrends(); }
      else if (view === "contacts")     { if (window.renderContacts)     window.renderContacts(); }
      else if (view === "galaxy")       { if (window.renderGalaxy)       window.renderGalaxy(); }
      else if (view === "deepsearch")   { if (window.renderDeepSearch)   window.renderDeepSearch(); }
    }
    updateBulkButtons();
    updateFloatingSelectionBar();   // hidden on full-page views, shown again when you return
  }

  // ══════════════════════════════════════════
  //  SUNBURST CHART (ECharts: Year → Month → Domain; click a ring to zoom, a domain to list its senders)
  // ══════════════════════════════════════════
  const MONTH_ORDER = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

  let pieDay = null; // local midnight of the day PieView is limited to; null = all loaded mail
  function pieDayStart(now, daysAgo) { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime(); }

  function setPieDay(ms, render = true) {
    pieDay = ms;
    const daysAgo = ms == null ? "all" : String(Math.round((pieDayStart(Date.now(), 0) - ms) / 86400000));
    document.querySelectorAll("[data-pie-day]").forEach((b) => b.classList.toggle("active", b.dataset.pieDay === daysAgo));
    $("#pieDateBtn").classList.toggle("active", ms != null && daysAgo !== "0" && daysAgo !== "1");
    if (render) renderSunburst();
  }

  function renderSunburst() {
    const chartHost = $("#sunburstChart");
    const centerStat = $("#sunburstCenterStat");
    const legend = $("#legendPanel");
    clearElement($("#sunburstDetail"));
    sunburstDetailState = null;
    if (!chartHost) return;

    const msgs = pieDay == null ? getFilteredMessages() : getFilteredMessages().filter((m) => {
      const t = new Date(m.date).getTime();
      return t >= pieDay && t < pieDayStart(pieDay, -1);
    });
    const total = msgs.length;
    if (total === 0) {
      if (chartHost._echartsInstance) chartHost._echartsInstance.clear();
      setHtml(centerStat, `<span class="scs-label">${pieDay == null ? "No messages" : `No email on ${escHtml(new Date(pieDay).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" }))}`}</span>`);
      clearElement(legend);
      return;
    }

    // year → month → domain → messages
    const tree = {};
    msgs.forEach((m) => {
      const y = String(m.year), mo = m.monthName, d = m.domain;
      if (!tree[y]) tree[y] = {};
      if (!tree[y][mo]) tree[y][mo] = {};
      if (!tree[y][mo][d]) tree[y][mo][d] = [];
      tree[y][mo][d].push(m);
    });

    const legendYears = [];
    const legendDomains = {};
    const otherColor = cssVar("--text-muted");

    const data = Object.keys(tree).sort().map((year, yi) => {
      const yearColor = colorFor(yi);
      let yearCount = 0;
      const months = Object.keys(tree[year]).sort((a, b) => MONTH_ORDER.indexOf(a) - MONTH_ORDER.indexOf(b));
      const monthChildren = months.map((month, mi) => {
        const byDomain = tree[year][month];
        const domains = Object.keys(byDomain).sort((a, b) => byDomain[b].length - byDomain[a].length);
        const children = domains.slice(0, 15).map((domain, di) => {
          const dMsgs = byDomain[domain];
          const dColor = colorFor(di + 3);
          yearCount += dMsgs.length;
          if (!legendDomains[domain]) legendDomains[domain] = { color: dColor, count: 0 };
          legendDomains[domain].count += dMsgs.length;
          return { name: displayDomain(domain), value: dMsgs.length, itemStyle: { color: dColor }, __rawDomain: domain, __messages: dMsgs };
        });
        const rest = domains.slice(15).flatMap((d) => byDomain[d]);
        if (rest.length) {
          yearCount += rest.length;
          children.push({ name: "Other", value: rest.length, itemStyle: { color: otherColor, opacity: 0.5 } });
        }
        return { name: month, itemStyle: { color: colorFor(yi * 4 + mi) }, children };
      });
      legendYears.push({ label: year, color: yearColor, count: yearCount });
      return { name: year, itemStyle: { color: yearColor }, children: monthChildren };
    });

    setHtml(centerStat, `<span class="scs-count">${total.toLocaleString()}</span><span class="scs-label">EMAILS</span>`);

    initViewChart("sunburstChart", {
      backgroundColor: "transparent",
      tooltip: {
        formatter: (info) => {
          const value = info.value || 0;
          const pct = ((value / total) * 100).toFixed(1);
          return `<strong>${escHtml(info.name)}</strong><br/>${value.toLocaleString()} emails (${pct}% of total)`;
        },
      },
      series: [{
        type: "sunburst",
        radius: ["14%", "92%"],
        center: ["50%", "50%"],
        data,
        sort: null,   // keep year / month order
        nodeClick: "rootToNode",
        emphasis: { focus: "ancestor" },
        itemStyle: { borderWidth: 1.5, borderColor: cssVar("--bg-primary") || "#fff" },
        label: { show: true, color: "#fff", minAngle: 8, textBorderWidth: 0 },
        levels: [
          {},
          { r0: "14%", r: "40%", label: { rotate: "tangential", fontSize: 13, fontWeight: 700 } },
          { r0: "40%", r: "65%", label: { rotate: "tangential", fontSize: 10, fontWeight: 600 } },
          { r0: "65%", r: "92%", label: { rotate: "radial", fontSize: 9 } },
        ],
      }],
    });

    // Bound once per chart instance (a theme switch makes a new one).
    const chart = chartHost._echartsInstance;
    if (chart && !chart.__ipSunburstClick) {
      chart.__ipSunburstClick = true;
      chart.on("click", (p) => { if (p.data && p.data.__rawDomain) showDomainDetail(p.data.__rawDomain, p.data.__messages); });
    }

    renderLegend(legend, legendYears, legendDomains);
  }

  function legendItemMessages(filterType, filterValue) {
    const msgs = getFilteredMessages();
    if (filterType === "year") return msgs.filter((m) => String(m.year) === filterValue);
    if (filterType === "domain") return msgs.filter((m) => m.domain === filterValue);
    return [];
  }

  // Legend rows select (or clear) every email of that year / domain, like the extension.
  function renderLegend(panel, years, domains) {
    let html = '<div class="legend-title">Chart Legend</div>';
    html += '<div class="legend-section"><div class="legend-section-title">Years (inner ring)</div>';
    years.forEach((y) => { html += renderLegendItem("year", y.label, y.color, y.label, y.count); });
    html += "</div>";
    const topDomains = Object.entries(domains).sort((a, b) => b[1].count - a[1].count).slice(0, 15);
    html += '<div class="legend-section"><div class="legend-section-title">Top Domains (outer ring)</div>';
    topDomains.forEach(([name, d]) => { html += renderLegendItem("domain", name, d.color, displayDomain(name), d.count); });
    html += "</div>";
    setHtml(panel, html);
  }

  function renderLegendItem(filterType, filterValue, color, displayLabel, count) {
    const items = legendItemMessages(filterType, filterValue);
    const selected = items.filter((m) => selectedIds.has(m.id)).length;
    const full = selected > 0 && selected === items.length;
    const partial = selected > 0 && !full;
    const cls = full ? "legend-fully-selected" : partial ? "legend-partially-selected" : "";
    const marker = full ? '<span class="legend-check">✓</span>' : partial ? '<span class="legend-check legend-check-partial">–</span>' : "";
    const title = full ? `Click to unselect all emails from ${escAttr(displayLabel)}` : `Click to select all emails from ${escAttr(displayLabel)}`;
    return `<div class="legend-item legend-clickable ${cls}" data-filter-type="${filterType}" data-filter-value="${escAttr(filterValue)}" title="${title}">${marker}<div class="legend-swatch" style="background:${escAttr(color)}"></div><span class="legend-label">${escHtml(displayLabel)}</span><span class="legend-count">${count.toLocaleString()}</span></div>`;
  }

  function showDomainDetail(domain, msgs) {
    const detail = $("#sunburstDetail");
    sunburstDetailState = { domain, msgs };
    const bySender = {};
    msgs.forEach((m) => {
      if (!bySender[m.senderEmail]) bySender[m.senderEmail] = { name: m.senderName, count: 0, ids: [] };
      bySender[m.senderEmail].count++;
      bySender[m.senderEmail].ids.push(m.id);
    });
    const sorted = Object.entries(bySender).sort((a, b) => b[1].count - a[1].count);

    setHtml(detail, `
      <h3 style="font-size:14px; margin-bottom:10px; color:var(--accent);">${escHtml(displayDomain(domain))} — ${msgs.length} emails</h3>
      <table>
        <thead><tr><th>Sender</th><th>Count</th><th>Select</th></tr></thead>
        <tbody>
          ${sorted.map(([email, data]) => {
            const senderMsgs = msgs.filter((m) => m.senderEmail === email);
            const allSelected = senderMsgs.length > 0 && senderMsgs.every((m) => selectedIds.has(m.id));
            return `
            <tr>
              <td><strong>${escHtml(displaySenderName(data.name, email))}</strong><br><span style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);">${escHtml(displayEmail(email))}</span></td>
              <td style="font-family:var(--font-mono);color:var(--accent);">${data.count}</td>
              <td><button type="button" class="btn btn-secondary" style="font-size:11px;padding:4px 10px;" data-select-email="${escAttr(email)}">${allSelected ? "Selected" : "Select"}</button></td>
            </tr>`;
          }).join("")}
        </tbody>
      </table>
    `);
  }

  function selectSenderForReview(email, scopeMsgs = null) {
    const pool = scopeMsgs || getFilteredMessages();
    const matches = pool.filter((m) => m.senderEmail === email);
    if (!matches.length) return;
    const allSelected = matches.every((m) => selectedIds.has(m.id));
    matches.forEach((m) => {
      if (allSelected) removeSelectedId(String(m.id));
      else selectedIds.add(m.id);
    });
    updateStats();
    if (currentView === "sender") renderSenderTable();
    else if (currentView === "domain") renderDomainTable();
    else if (currentView === "sunburst" && sunburstDetailState) {
      showDomainDetail(sunburstDetailState.domain, sunburstDetailState.msgs);
    }
  }

  // ══════════════════════════════════════════
  //  SENDER TABLE
  // ══════════════════════════════════════════
  function renderSenderTable() {
    const container = $("#senderTable");
    const searchInput = $("#senderSearch");
    const sortSelect = $("#senderSort");

    const bySender = groupBy("senderEmail");
    let entries = Object.entries(bySender);
    const maxCount = Math.max(1, ...entries.map(([, v]) => v.length));

    // Render top-senders donut chart + top-list (matches By Category layout)
    const topSenders = Object.entries(bySender)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10);
    if (topSenders.length) {
      const total = topSenders.reduce((s, [, msgs]) => s + msgs.length, 0);
      const pieData = topSenders.map(([email, msgs]) => ({
        name: msgs[0].senderName || email,
        value: msgs.length,
      }));
      initViewChart("senderChart", {
        backgroundColor: "transparent",
        tooltip: { trigger: "item", formatter: "{b}: {c} ({d}%)" },
        legend: { show: false },
        series: [{
          type: "pie",
          radius: ["42%", "70%"],
          center: ["50%", "50%"],
          data: pieData,
          label: pieLabel(11),
          emphasis: { itemStyle: { shadowBlur: 8, shadowColor: "rgba(0,0,0,0.4)" } }
        }]
      });
      const topListEl = document.getElementById("senderTopList");
      if (topListEl) {
        topListEl.innerHTML = topSenders.slice(0, 8).map(([email, msgs]) => {
          const name = msgs[0].senderName || email;
          const count = msgs.length;
          const pct = total > 0 ? Math.round(count / total * 100) : 0;
          return `<div class="an-top-row">` +
            `<span class="an-top-icon">👤</span>` +
            `<span class="an-top-label">${escHtml(name)}</span>` +
            `<span class="an-top-count">${count.toLocaleString()}</span>` +
            `<div class="an-top-bar"><div class="an-top-bar-fill" style="width:${pct}%"></div></div>` +
            `</div>`;
        }).join("");
      }
    }

    const q = (searchInput.value || "").toLowerCase();
    if (q) entries = entries.filter(([email, msgs]) => email.includes(q) || msgs[0].senderName.toLowerCase().includes(q));

    const sort = sortSelect.value;
    if (sort === "count-desc") entries.sort((a, b) => b[1].length - a[1].length);
    else if (sort === "count-asc") entries.sort((a, b) => a[1].length - b[1].length);
    else if (sort === "name-asc") entries.sort((a, b) => a[0].localeCompare(b[0]));
    else if (sort === "date-desc") entries.sort((a, b) => new Date(b[1][0].date) - new Date(a[1][0].date));

    setHtml(container, entries.map(([email, msgs], i) => {
      const name = msgs[0].senderName || email;
      const count = msgs.length;
      const unread = msgs.filter((m) => !m.read).length;
      const isSelected = msgs.some((m) => selectedIds.has(m.id));
      const pct = ((count / maxCount) * 100).toFixed(0);
      const color = colorFor(i);
      const expanded = expandedSenders.has(email);

      const byYear = {};
      msgs.forEach((m) => {
        const y = m.year;
        if (!byYear[y]) byYear[y] = [];
        byYear[y].push(m);
      });
      const yearEntries = Object.entries(byYear).sort((a, b) => Number(b[0]) - Number(a[0]));
      const yMax = Math.max(1, ...yearEntries.map(([, arr]) => arr.length));

      const yearRowsHtml = expanded
        ? yearEntries
            .map(([year, ymsgs], yi) => {
              const ycount = ymsgs.length;
              const yunread = ymsgs.filter((m) => !m.read).length;
              const ySel = ymsgs.some((m) => selectedIds.has(m.id));
              const ypct = ((ycount / yMax) * 100).toFixed(0);
              const ycolor = colorFor(yi + i * 2);
              const yearKey = senderYearKey(email, year);
              const yearExpanded = expandedSenderYears.has(yearKey);
              const byMonth = {};
              ymsgs.forEach((m) => {
                const monthKey = String(m.month).padStart(2, "0");
                if (!byMonth[monthKey]) byMonth[monthKey] = [];
                byMonth[monthKey].push(m);
              });
              const monthEntries = Object.entries(byMonth).sort((a, b) => Number(b[0]) - Number(a[0]));
              const mMax = Math.max(1, ...monthEntries.map(([, arr]) => arr.length));
              const monthRowsHtml = yearExpanded
                ? monthEntries.map(([month, mmsgs], mi) => {
                    const monthName = mmsgs[0].monthName || month;
                    const mcount = mmsgs.length;
                    const munread = mmsgs.filter((m) => !m.read).length;
                    const mSel = mmsgs.some((m) => selectedIds.has(m.id));
                    const mpct = ((mcount / mMax) * 100).toFixed(0);
                    const mcolor = colorFor(mi + yi * 2 + i);
                    return `
          <div class="sender-month-row ${mSel ? "selected" : ""}" data-email="${escAttr(email)}" data-year="${year}" data-month="${month}">
            <div class="sr-check"></div>
            <div class="sr-info">
              <div class="sr-name">${escHtml(monthName)}</div>
              <div class="sr-email">${year} · ${mcount === 1 ? "1 email" : mcount + " emails"}</div>
            </div>
            <div class="sr-count">${mcount}</div>
            <div class="sr-bar-wrap"><div class="sr-bar" style="width:${mpct}%;background:${mcolor};"></div></div>
            <div class="sr-unread">${munread ? munread + " unread" : ""}</div>
            <div class="sr-expand"></div>
          </div>`;
                  }).join("")
                : "";
              return `
        <div class="sender-year-group" data-email="${escAttr(email)}" data-year="${year}">
          <div class="sender-year-row ${yearExpanded ? "expanded" : ""} ${ySel ? "selected" : ""}" data-email="${escAttr(email)}" data-year="${year}">
            <div class="sr-check"></div>
            <div class="sr-info">
              <div class="sr-name">${escHtml(String(year))}</div>
              <div class="sr-email">this sender · ${ycount === 1 ? "1 email" : ycount + " emails"}</div>
            </div>
            <div class="sr-count">${ycount}</div>
            <div class="sr-bar-wrap"><div class="sr-bar" style="width:${ypct}%;background:${ycolor};"></div></div>
            <div class="sr-unread">${yunread ? yunread + " unread" : ""}</div>
            <div class="sr-expand" title="Show months">›</div>
          </div>
          ${yearExpanded ? `<div class="sender-month-list">${monthRowsHtml}</div>` : ""}
        </div>`;
            })
            .join("")
        : "";

      return `
        <div class="sender-group" data-email="${escAttr(email)}">
          <div class="sender-row sender-head ${expanded ? "expanded" : ""} ${isSelected ? "selected" : ""}" data-email="${escAttr(email)}">
            <div class="sr-check"></div>
            <div class="sr-info"><div class="sr-name">${escHtml(name)}</div><div class="sr-email">${escHtml(displayEmail(email))}</div></div>
            <div class="sr-count">${count}</div>
            <div class="sr-bar-wrap"><div class="sr-bar" style="width:${pct}%;background:${color};"></div></div>
            <div class="sr-unread">${unread ? unread + " unread" : ""}</div>
            <div class="sr-expand" title="Show breakdown by year">›</div>
          </div>
          ${expanded ? `<div class="sender-year-list">${yearRowsHtml}</div>` : ""}
        </div>`;
    }).join(""));

    container.querySelectorAll(".sender-group").forEach((group) => {
      const email = group.dataset.email;
      const head = group.querySelector(".sender-head");
      const chev = head && head.querySelector(".sr-expand");

      if (chev) {
        chev.addEventListener("click", (e) => {
          e.stopPropagation();
          if (expandedSenders.has(email)) expandedSenders.delete(email);
          else expandedSenders.add(email);
          renderSenderTable();
        });
      }

      if (head) {
        head.addEventListener("click", (e) => {
          if (e.target.closest(".sr-expand")) return;
          const msgs = bySender[email];
          if (!msgs) return;
          const allSelected = msgs.every((m) => selectedIds.has(m.id));
          msgs.forEach((m) => {
            if (allSelected) selectedIds.delete(m.id);
            else selectedIds.add(m.id);
          });
          updateStats();
          renderSenderTable();
        });
      }

      group.querySelectorAll(".sender-year-row").forEach((row) => {
        row.addEventListener("click", (e) => {
          if (e.target.closest(".sr-expand")) {
            e.stopPropagation();
            const yearKey = senderYearKey(email, row.dataset.year);
            if (expandedSenderYears.has(yearKey)) expandedSenderYears.delete(yearKey);
            else expandedSenderYears.add(yearKey);
            renderSenderTable();
            return;
          }
          e.stopPropagation();
          const y = Number(row.dataset.year);
          const ymsgs = bySender[email].filter((m) => m.year === y);
          if (!ymsgs.length) return;
          const allSelected = ymsgs.every((m) => selectedIds.has(m.id));
          ymsgs.forEach((m) => {
            if (allSelected) selectedIds.delete(m.id);
            else selectedIds.add(m.id);
          });
          updateStats();
          renderSenderTable();
        });
      });

      group.querySelectorAll(".sender-month-row").forEach((row) => {
        row.addEventListener("click", (e) => {
          e.stopPropagation();
          const y = Number(row.dataset.year);
          const mo = Number(row.dataset.month);
          const mmsgs = bySender[email].filter((m) => m.year === y && m.month === mo);
          if (!mmsgs.length) return;
          const allSelected = mmsgs.every((m) => selectedIds.has(m.id));
          mmsgs.forEach((m) => {
            if (allSelected) selectedIds.delete(m.id);
            else selectedIds.add(m.id);
          });
          updateStats();
          renderSenderTable();
        });
      });
    });

    searchInput.oninput = () => renderSenderTable();
    sortSelect.onchange = () => renderSenderTable();
    updateBulkButtons();
  }

  // ══════════════════════════════════════════
  //  DOMAIN TABLE
  // ══════════════════════════════════════════
  function renderDomainTable() {
    const container = $("#domainTable");
    const searchInput = $("#domainSearch");
    const byDomain = groupBy("domain");
    let entries = Object.entries(byDomain);
    const maxCount = Math.max(1, ...entries.map(([, v]) => v.length));
    const q = (searchInput.value || "").toLowerCase();
    if (q) entries = entries.filter(([domain]) => domain.toLowerCase().includes(q));
    entries.sort((a, b) => b[1].length - a[1].length);

    // Render top-domains donut chart + top-list (matches By Category layout)
    const topDomains = Object.entries(byDomain)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 10);
    if (topDomains.length) {
      const total = topDomains.reduce((s, [, msgs]) => s + msgs.length, 0);
      const pieData = topDomains.map(([domain, msgs]) => ({
        name: displayDomain(domain),
        value: msgs.length,
      }));
      initViewChart("domainChart", {
        backgroundColor: "transparent",
        tooltip: { trigger: "item", formatter: "{b}: {c} ({d}%)" },
        legend: { show: false },
        series: [{
          type: "pie",
          radius: ["42%", "70%"],
          center: ["50%", "50%"],
          data: pieData,
          label: pieLabel(11),
          emphasis: { itemStyle: { shadowBlur: 8, shadowColor: "rgba(0,0,0,0.4)" } }
        }]
      });
      const topListEl = document.getElementById("domainTopList");
      if (topListEl) {
        topListEl.innerHTML = topDomains.slice(0, 8).map(([domain, msgs]) => {
          const name = displayDomain(domain);
          const count = msgs.length;
          const pct = total > 0 ? Math.round(count / total * 100) : 0;
          return `<div class="an-top-row">` +
            `<span class="an-top-icon">🌐</span>` +
            `<span class="an-top-label">${escHtml(name)}</span>` +
            `<span class="an-top-count">${count.toLocaleString()}</span>` +
            `<div class="an-top-bar"><div class="an-top-bar-fill" style="width:${pct}%"></div></div>` +
            `</div>`;
        }).join("");
      }
    }

    setHtml(container, entries.map(([domain, msgs], i) => {
      const count = msgs.length;
      const senderNum = new Set(msgs.map((m) => m.senderEmail)).size;
      const pct = ((count / maxCount) * 100).toFixed(0);
      const color = colorFor(i);
      const expanded = expandedDomains.has(domain);

      const bySender = {};
      msgs.forEach((m) => {
        if (!bySender[m.senderEmail]) bySender[m.senderEmail] = [];
        bySender[m.senderEmail].push(m);
      });
      const senderEntries = Object.entries(bySender).sort((a, b) => b[1].length - a[1].length);
      const subMax = Math.max(1, ...senderEntries.map(([, list]) => list.length));

      const subRows = expanded
        ? senderEntries
            .map(([email, subMsgs], si) => {
              const name = subMsgs[0].senderName || email;
              const subCount = subMsgs.length;
              const unread = subMsgs.filter((m) => !m.read).length;
              const partialSel = subMsgs.some((m) => selectedIds.has(m.id));
              const spct = ((subCount / subMax) * 100).toFixed(0);
              const sc = colorFor(si + i * 3);
              return `
        <div class="sender-row ${partialSel ? "selected" : ""}" data-role="sender" data-email="${escAttr(email)}">
          <div class="sr-check"></div>
          <div class="sr-info"><div class="sr-name">${escHtml(name)}</div><div class="sr-email">${escHtml(displayEmail(email))}</div></div>
          <div class="sr-count">${subCount}</div>
          <div class="sr-bar-wrap"><div class="sr-bar" style="width:${spct}%;background:${sc};"></div></div>
          <div class="sr-unread">${unread ? unread + " unread" : ""}</div>
          <div class="sr-expand"></div>
        </div>`;
            })
            .join("")
        : "";

      const anySel = msgs.some((m) => selectedIds.has(m.id));

      return `
        <div class="domain-group" data-domain="${escAttr(domain)}">
          <div class="sender-row domain-row ${expanded ? "expanded" : ""} ${anySel ? "selected" : ""}" data-role="domain-head">
            <div class="sr-check"></div>
            <div class="sr-info"><div class="sr-name">${escHtml(displayDomain(domain))}</div><div class="sr-email">${senderNum} sender${senderNum > 1 ? "s" : ""} · click › to expand</div></div>
            <div class="sr-count">${count}</div>
            <div class="sr-bar-wrap"><div class="sr-bar" style="width:${pct}%;background:${color};"></div></div>
            <div class="sr-unread"></div>
            <div class="sr-expand" title="Show senders">›</div>
          </div>
          ${expanded ? `<div class="domain-sender-list">${subRows}</div>` : ""}
        </div>`;
    }).join(""));

    searchInput.oninput = () => renderDomainTable();

    container.querySelectorAll(".domain-group").forEach((group) => {
      const domain = group.dataset.domain;
      const head = group.querySelector('[data-role="domain-head"]');
      const chev = head && head.querySelector(".sr-expand");

      if (chev) {
        chev.addEventListener("click", (e) => {
          e.stopPropagation();
          if (expandedDomains.has(domain)) expandedDomains.delete(domain);
          else expandedDomains.add(domain);
          renderDomainTable();
        });
      }

      if (head) {
        head.addEventListener("click", (e) => {
          if (e.target.closest(".sr-expand")) return;
          const list = byDomain[domain];
          if (!list) return;
          const allSelected = list.every((m) => selectedIds.has(m.id));
          list.forEach((m) => {
            if (allSelected) selectedIds.delete(m.id);
            else selectedIds.add(m.id);
          });
          updateStats();
          renderDomainTable();
        });
      }

      group.querySelectorAll('.sender-row[data-role="sender"]').forEach((row) => {
        row.addEventListener("click", () => {
          const email = row.dataset.email;
          const list = getFilteredMessages().filter((m) => m.domain === domain && m.senderEmail === email);
          if (!list.length) return;
          const allSelected = list.every((m) => selectedIds.has(m.id));
          list.forEach((m) => {
            if (allSelected) selectedIds.delete(m.id);
            else selectedIds.add(m.id);
          });
          updateStats();
          renderDomainTable();
        });
      });
    });

    updateBulkButtons();
  }

  // ══════════════════════════════════════════
  //  SIZE DASHBOARD
  // ══════════════════════════════════════════
  function renderSizeDashboard() {
    const container = $("#sizeInsights");
    const summary = $("#sizeSummaryLabel");
    if (!container) return;

    const filteredMsgs = getFilteredMessages();
    const knownMessages = filteredMsgs.filter((m) => messageSize(m) > 0);
    const totalBytes = knownMessages.reduce((sum, m) => sum + messageSize(m), 0);
    const unknownCount = filteredMsgs.length - knownMessages.length;
    const largest = knownMessages.slice().sort((a, b) => messageSize(b) - messageSize(a));
    const topLargest = largest.slice(0, 12).map((m) => ({
      title: m.subject || "(No Subject)",
      subtitle: `${m.senderName || displayEmail(m.senderEmail)} · ${displayFolderName("", m.folder) || "Unknown folder"} · ${formatDate(m.date)}`,
      count: messageSize(m),
      value: String(m.id),
      messages: [m],
    }));

    const buckets = buildSizeBuckets(knownMessages);
    const heavySenders = groupBySize(knownMessages, (m) => m.senderEmail, (m) => ({
      title: m.senderName || displayEmail(m.senderEmail),
      subtitle: displayEmail(m.senderEmail),
      value: m.senderEmail,
    })).slice(0, 8);
    const heavyDomains = groupBySize(knownMessages, (m) => m.domain, (m) => ({
      title: displayDomain(m.domain),
      subtitle: "domain storage",
      value: m.domain,
    })).slice(0, 8);
    const largeOld = knownMessages
      .filter((m) => ageDays(m.date) >= 365 && messageSize(m) >= 1024 * 1024)
      .sort((a, b) => messageSize(b) - messageSize(a))
      .slice(0, 8)
      .map((m) => ({
        title: m.subject || "(No Subject)",
        subtitle: `${m.senderName || displayEmail(m.senderEmail)} · ${Math.floor(ageDays(m.date) / 365)}y old`,
        count: messageSize(m),
        value: String(m.id),
        messages: [m],
      }));

    // Top donut chart: storage by domain
    if (heavyDomains.length) {
      initViewChart("sizeChart", {
        backgroundColor: "transparent",
        tooltip: { trigger: "item", formatter: (p) => `${p.name}: ${formatBytes(p.value)} (${p.percent}%)` },
        legend: { show: false },
        series: [{
          type: "pie", radius: ["42%", "70%"], center: ["50%", "50%"],
          data: heavyDomains.map((d, i) => ({ name: d.title, value: d.count, itemStyle: { color: colorFor(i) } })),
          label: pieLabel(11),
          emphasis: { itemStyle: { shadowBlur: 8, shadowColor: "rgba(0,0,0,0.4)" } }
        }]
      });
      const topListEl = document.getElementById("sizeTopList");
      if (topListEl) {
        const maxBytes = heavyDomains[0] ? heavyDomains[0].count : 1;
        topListEl.innerHTML = heavyDomains.map((d, i) => {
          const pct = Math.round(d.count / maxBytes * 100);
          return `<div class="an-top-row">` +
            `<span class="an-top-icon">🌐</span>` +
            `<span class="an-top-label">${escHtml(d.title)}</span>` +
            `<span class="an-top-count">${formatBytes(d.count)}</span>` +
            `<div class="an-top-bar"><div class="an-top-bar-fill" style="width:${pct}%;background:${colorFor(i)}"></div></div>` +
            `</div>`;
        }).join("");
      }
    }

    if (summary) {
      summary.textContent = `${formatBytes(totalBytes)} · ${knownMessages.length.toLocaleString()} messages · Largest: ${formatBytes(largest[0] ? messageSize(largest[0]) : 0)}`;
    }

    // Build mini pie chart HTML (placeholder divs initialized after setHtml)
    const bucketColors = ["#ef4444", "#f97316", "#eab308", "#3b82f6", "#22c55e"];
    function miniPieCard(id, title, subtitle, kind, items, labelFn) {
      const rows = items.map((item) => {
        const allSel = item.messages.length > 0 && item.messages.every((m) => selectedIds.has(m.id));
        return `<div class="size-mini-row ${allSel ? "selected" : ""}">` +
          `<span class="size-mini-label">${escHtml(labelFn(item))}</span>` +
          `<span class="size-mini-val">${formatBytes(item.count)}</span>` +
          `<button type="button" class="btn btn-secondary size-mini-btn" data-size-kind="${kind}" data-value="${escAttr(item.value || "")}">${allSel ? "Selected" : "Select"}</button>` +
          `</div>`;
      }).join("");
      return `<section class="insight-card size-mini-card">` +
        `<div class="insight-card-head"><h3>${escHtml(title)}</h3><p>${escHtml(subtitle)}</p></div>` +
        `<div id="${id}" class="size-mini-echarts"></div>` +
        `<div class="size-mini-list">${rows}</div>` +
        `</section>`;
    }

    setHtml(container, `
      <div class="insight-grid size-grid">
        ${miniPieCard("sizeBucketChart", "Size Buckets", "Storage by message size range",
            "bucket", buckets, (b) => b.title)}
        ${miniPieCard("sizeSenderChart", "Top Senders by Space", "Senders consuming most storage",
            "sender", heavySenders.slice(0, 6), (s) => s.title)}
        <section class="insight-card size-wide-card">
          <div class="insight-card-head">
            <h3>Large Old Messages</h3>
            <p>Large messages older than one year.</p>
          </div>
          <div class="insight-rows">
            ${largeOld.length ? largeOld.map((row) => renderSizeRow(row, "message")).join("") : `<div class="insight-empty">No large old messages found.</div>`}
          </div>
        </section>
      </div>
    `);

    // Init mini pie charts after DOM is set
    if (buckets.length) {
      initViewChart("sizeBucketChart", {
        backgroundColor: "transparent",
        tooltip: { trigger: "item", formatter: (p) => `${p.name}: ${formatBytes(p.value)} (${p.percent}%)` },
        legend: { show: false },
        series: [{
          type: "pie", radius: ["38%", "68%"], center: ["50%", "50%"],
          data: buckets.map((b, i) => ({ name: b.title, value: b.count, itemStyle: { color: bucketColors[i % bucketColors.length] } })),
          label: pieLabel(10),
          emphasis: { itemStyle: { shadowBlur: 6, shadowColor: "rgba(0,0,0,0.4)" } }
        }]
      });
    }
    if (heavySenders.length) {
      initViewChart("sizeSenderChart", {
        backgroundColor: "transparent",
        tooltip: { trigger: "item", formatter: (p) => `${p.name}: ${formatBytes(p.value)} (${p.percent}%)` },
        legend: { show: false },
        series: [{
          type: "pie", radius: ["38%", "68%"], center: ["50%", "50%"],
          data: heavySenders.slice(0, 6).map((s, i) => ({ name: s.title, value: s.count, itemStyle: { color: colorFor(i) } })),
          label: pieLabel(10),
          emphasis: { itemStyle: { shadowBlur: 6, shadowColor: "rgba(0,0,0,0.4)" } }
        }]
      });
    }

    container.querySelectorAll("[data-size-kind]").forEach((btn) => {
      btn.addEventListener("click", () => selectSizeInsight(btn, knownMessages));
    });
    updateBulkButtons();
  }

  function renderSizeCard(title, subtitle, rows, kind) {
    const body = rows.length
      ? rows.map((row) => renderSizeRow(row, kind)).join("")
      : `<div class="insight-empty">No matching messages.</div>`;
    return `
      <section class="insight-card">
        <div class="insight-card-head">
          <h3>${escHtml(title)}</h3>
          <p>${escHtml(subtitle)}</p>
        </div>
        <div class="insight-rows">${body}</div>
      </section>`;
  }

  function renderSizeRow(row, kind) {
    const allSelected = row.messages.length > 0 && row.messages.every((m) => selectedIds.has(m.id));
    return `
      <div class="insight-row size-row ${allSelected ? "selected" : ""}">
        <div>
          <strong>${escHtml(row.title)}</strong>
          <span>${escHtml(row.subtitle || "")} · ${row.messages.length.toLocaleString()} message${row.messages.length === 1 ? "" : "s"}</span>
        </div>
        <div class="insight-row-meta">
          <span>${formatBytes(row.count)}</span>
          <button type="button" class="btn btn-secondary" data-size-kind="${kind}" data-value="${escAttr(row.value || "")}">${allSelected ? "Selected" : "Select"}</button>
        </div>
      </div>`;
  }

  function buildSizeBuckets(messages) {
    const mb = 1024 * 1024;
    const buckets = [
      { value: "25mb-plus", title: "> 25 MB", subtitle: "Very large messages", min: 25 * mb, max: Infinity, messages: [] },
      { value: "10-25mb", title: "10-25 MB", subtitle: "Large messages", min: 10 * mb, max: 25 * mb, messages: [] },
      { value: "5-10mb", title: "5-10 MB", subtitle: "Attachment-heavy", min: 5 * mb, max: 10 * mb, messages: [] },
      { value: "1-5mb", title: "1-5 MB", subtitle: "Medium storage impact", min: mb, max: 5 * mb, messages: [] },
      { value: "under-1mb", title: "< 1 MB", subtitle: "Small messages", min: 1, max: mb, messages: [] },
    ];
    messages.forEach((m) => {
      const size = messageSize(m);
      const bucket = buckets.find((b) => size >= b.min && size < b.max);
      if (bucket) bucket.messages.push(m);
    });
    return buckets
      .map((b) => ({ ...b, count: b.messages.reduce((sum, m) => sum + messageSize(m), 0) }))
      .filter((b) => b.messages.length > 0);
  }

  function groupBySize(messages, keyFn, metaFn) {
    const grouped = {};
    messages.forEach((m) => {
      const key = keyFn(m);
      if (!grouped[key]) grouped[key] = { ...metaFn(m), key, count: 0, messages: [] };
      grouped[key].messages.push(m);
      grouped[key].count += messageSize(m);
    });
    return Object.values(grouped).sort((a, b) => b.count - a.count);
  }

  function selectSizeInsight(btn, knownMessages) {
    const kind = btn.dataset.sizeKind;
    const value = btn.dataset.value;
    let matches = [];

    if (kind === "bucket") {
      matches = buildSizeBuckets(knownMessages).find((b) => b.value === value)?.messages || [];
    } else if (kind === "sender") {
      matches = knownMessages.filter((m) => m.senderEmail === value);
    } else if (kind === "domain") {
      matches = knownMessages.filter((m) => m.domain === value);
    } else if (kind === "message") {
      matches = knownMessages.filter((m) => String(m.id) === value);
    }

    toggleMessageSelection(matches.map((m) => m.id));
    updateStats();
    renderSizeDashboard();
  }

  // ══════════════════════════════════════════
  //  TIMELINE
  // ══════════════════════════════════════════
  function renderTimeline() {
    const container = $("#timelineChart");
    const controls = $("#timelineControls");
    const insights = $("#timelineInsights");
    const label = $("#timelineRangeLabel");
    const textMuted = cssVar("--text-muted");
    const border = cssVar("--border");
    const accent = cssVar("--accent");
    const textPrimary = cssVar("--text-primary");

    const months = buildTimelineMonths();
    if (!months.length) {
      if (controls) clearElement(controls);
      if (insights) clearElement(insights);
      if (label) label.textContent = "No timeline data";
      setHtml(container, `<p style="color:${textMuted};">No data</p>`);
      updateBulkButtons();
      return;
    }

    const visible = getVisibleTimelineMonths(months);
    const selected = timelineState.selectedMonth && months.find((m) => m.key === timelineState.selectedMonth);
    const messagesInRange = selected ? selected.messages : messagesForMonths(visible);
    const activeLabel = selected
      ? `${selected.label} selected · ${selected.count.toLocaleString()} emails`
      : `${visible[0].label} - ${visible[visible.length - 1].label} · ${messagesInRange.length.toLocaleString()} emails`;
    if (label) label.textContent = activeLabel;

    setHtml(controls, `
      <div class="timeline-control-group">
        <button class="btn btn-secondary ${timelineState.windowMonths === null ? "active" : ""}" data-timeline-action="window" data-window="all">All</button>
        <button class="btn btn-secondary ${timelineState.windowMonths === 12 ? "active" : ""}" data-timeline-action="window" data-window="12">12M</button>
        <button class="btn btn-secondary ${timelineState.windowMonths === 24 ? "active" : ""}" data-timeline-action="window" data-window="24">24M</button>
        <button class="btn btn-secondary ${timelineState.windowMonths === 60 ? "active" : ""}" data-timeline-action="window" data-window="60">5Y</button>
      </div>
      <div class="timeline-control-group">
        <button class="btn btn-secondary" data-timeline-action="prev">Previous</button>
        <button class="btn btn-secondary" data-timeline-action="next">Next</button>
        <button class="btn btn-secondary" data-timeline-action="zoom-in">Zoom In</button>
        <button class="btn btn-secondary" data-timeline-action="zoom-out">Zoom Out</button>
        <button class="btn btn-secondary" data-timeline-action="reset">Reset</button>
      </div>
    `);

    const maxVal = Math.max(1, ...visible.map((m) => m.count));
    const svgW = Math.max(760, visible.length * 34 + 70);
    const svgH = 300, chartH = 210;
    const barGap = 6;
    const barW = Math.max(10, Math.min(34, (svgW - 70) / visible.length - barGap));

    let bars = "";
    visible.forEach((m, i) => {
      const h = Math.max(2, (m.count / maxVal) * chartH);
      const unreadH = m.count ? Math.max(1, (m.unread / m.count) * h) : 0;
      const x = 48 + i * (barW + barGap);
      const y = svgH - 48 - h;
      const unreadY = svgH - 48 - unreadH;
      const isSelected = timelineState.selectedMonth === m.key;
      const color = colorFor(i % 12);
      bars += `
        <g class="timeline-month ${isSelected ? "selected" : ""}" data-month="${escAttr(m.key)}">
          <rect x="${x}" y="${y}" width="${barW}" height="${h}" fill="${color}" opacity="${isSelected ? "0.95" : "0.68"}" rx="4"></rect>
          <rect x="${x}" y="${unreadY}" width="${barW}" height="${unreadH}" fill="${accent}" opacity="0.9" rx="4"></rect>
          <title>${m.label}: ${m.count.toLocaleString()} total, ${m.unread.toLocaleString()} unread</title>
          <text x="${x + barW / 2}" y="${svgH - 30}" text-anchor="middle" fill="${textMuted}" font-size="8" transform="rotate(-45, ${x + barW / 2}, ${svgH - 30})">${m.shortLabel}</text>
        </g>`;
    });

    setHtml(container, `
      <svg viewBox="0 0 ${svgW} ${svgH}" width="${svgW}">
        <line x1="44" y1="${svgH - 48}" x2="${svgW - 10}" y2="${svgH - 48}" stroke="${border}" stroke-width="1"/>
        <text x="44" y="20" fill="${textPrimary}" font-size="12" font-weight="600">Monthly volume</text>
        <text x="44" y="38" fill="${textMuted}" font-size="11">Click a month to focus cleanup insights</text>
        ${bars}
      </svg>
    `);

    renderTimelineInsights(messagesInRange, selected ? selected.key : null);

    controls.querySelectorAll("[data-timeline-action]").forEach((btn) => {
      btn.addEventListener("click", () => handleTimelineAction(btn.dataset.timelineAction, btn.dataset.window, months.length));
    });
    container.querySelectorAll(".timeline-month").forEach((el) => {
      el.addEventListener("click", (event) => {
        event.stopPropagation();
        const month = el.dataset.month;
        timelineState.selectedMonth = timelineState.selectedMonth === month ? null : month;
        renderTimeline();
      });
    });
    if (insights) {
      insights.querySelectorAll("[data-select-kind]").forEach((btn) => {
        btn.addEventListener("click", () => selectTimelineInsight(btn, messagesInRange));
      });
    }

    updateBulkButtons();
  }

  function buildTimelineMonths() {
    const filteredMsgs = getFilteredMessages();
    if (!filteredMsgs.length) return [];
    const byMonth = {};
    filteredMsgs.forEach((m) => {
      const key = monthKey(m);
      if (!byMonth[key]) {
        byMonth[key] = {
          key,
          year: m.year,
          month: m.month,
          date: new Date(m.year, m.month - 1, 1),
          label: `${m.monthName} ${m.year}`,
          shortLabel: `${m.monthName} '${String(m.year).slice(-2)}`,
          messages: [],
          count: 0,
          unread: 0,
        };
      }
      byMonth[key].messages.push(m);
      byMonth[key].count++;
      if (!m.read) byMonth[key].unread++;
    });

    const sorted = Object.values(byMonth).sort((a, b) => a.key.localeCompare(b.key));
    const filled = [];
    let cursor = new Date(sorted[0].date);
    const end = new Date(sorted[sorted.length - 1].date);
    while (cursor <= end) {
      const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}`;
      filled.push(byMonth[key] || {
        key,
        year: cursor.getFullYear(),
        month: cursor.getMonth() + 1,
        date: new Date(cursor),
        label: cursor.toLocaleString("default", { month: "short", year: "numeric" }),
        shortLabel: `${cursor.toLocaleString("default", { month: "short" })} '${String(cursor.getFullYear()).slice(-2)}`,
        messages: [],
        count: 0,
        unread: 0,
      });
      cursor.setMonth(cursor.getMonth() + 1);
    }
    return filled;
  }

  function getVisibleTimelineMonths(months) {
    if (timelineState.windowMonths === null || timelineState.windowMonths >= months.length) return months;
    const size = Math.max(1, Math.min(timelineState.windowMonths, months.length));
    const end = Math.max(size, months.length - timelineState.offsetMonths);
    const start = Math.max(0, end - size);
    return months.slice(start, end);
  }

  function handleTimelineAction(action, windowValue, totalMonths) {
    timelineState.selectedMonth = null;
    if (action === "window") {
      timelineState.windowMonths = windowValue === "all" ? null : Number(windowValue);
      timelineState.offsetMonths = 0;
    } else if (action === "prev" && timelineState.windowMonths !== null) {
      timelineState.offsetMonths = Math.min(Math.max(0, totalMonths - timelineState.windowMonths), timelineState.offsetMonths + timelineState.windowMonths);
    } else if (action === "next" && timelineState.windowMonths !== null) {
      timelineState.offsetMonths = Math.max(0, timelineState.offsetMonths - timelineState.windowMonths);
    } else if (action === "zoom-in") {
      const current = timelineState.windowMonths || totalMonths;
      timelineState.windowMonths = Math.max(3, Math.floor(current / 2));
      timelineState.offsetMonths = 0;
    } else if (action === "zoom-out") {
      const current = timelineState.windowMonths || totalMonths;
      timelineState.windowMonths = Math.min(totalMonths, current * 2);
      if (timelineState.windowMonths >= totalMonths) timelineState.windowMonths = null;
      timelineState.offsetMonths = 0;
    } else if (action === "reset") {
      timelineState.windowMonths = Math.min(24, totalMonths);
      timelineState.offsetMonths = 0;
    }
    renderTimeline();
  }

  function messagesForMonths(months) {
    const keys = new Set(months.map((m) => m.key));
    return getFilteredMessages().filter((m) => keys.has(monthKey(m)));
  }

  function monthKey(m) {
    return `${m.year}-${String(m.month).padStart(2, "0")}`;
  }

  function renderTimelineInsights(messages, selectedMonthKey) {
    const insights = $("#timelineInsights");
    const unread = messages.filter((m) => !m.read);
    const total = messages.length;
    const unreadPct = total ? Math.round((unread.length / total) * 100) : 0;

    const topUnreadSenders = groupTimeline(messages.filter((m) => !m.read), (m) => m.senderEmail, (m) => ({
      title: m.senderName || displayEmail(m.senderEmail),
      subtitle: displayEmail(m.senderEmail),
      value: m.senderEmail,
    })).slice(0, 8);

    const ageBuckets = buildAgeBuckets(messages);

    const noisyDomains = groupTimeline(messages, (m) => m.domain, (m) => ({
      title: displayDomain(m.domain),
      subtitle: "domain volume",
      value: m.domain,
    }))
      .map((row) => ({
        ...row,
        unreadCount: row.messages.filter((m) => !m.read).length,
        unreadPct: row.count ? Math.round((row.messages.filter((m) => !m.read).length / row.count) * 100) : 0,
      }))
      .sort((a, b) => (b.unreadCount + b.count * 0.2) - (a.unreadCount + a.count * 0.2))
      .slice(0, 8);

    const folderHotspots = groupTimeline(messages, (m) => `${m.accountId}::${m.folder}`, (m) => ({
      title: displayFolderName("", m.folder) || "(Unknown folder)",
      subtitle: displayAccount(m.account || m.accountId),
      value: m.folder || "",
      accountId: m.accountId,
    })).slice(0, 8);

    setHtml(insights, `
      <div class="timeline-kpis">
        <div class="timeline-kpi"><span>${total.toLocaleString()}</span><label>Emails in range</label></div>
        <div class="timeline-kpi"><span>${unread.length.toLocaleString()}</span><label>Unread</label></div>
        <div class="timeline-kpi"><span>${unreadPct}%</span><label>Unread rate</label></div>
        <div class="timeline-kpi"><span>${new Set(messages.map((m) => m.senderEmail)).size.toLocaleString()}</span><label>Senders</label></div>
      </div>
      <div class="insight-grid">
        ${renderInsightCard("Top Unread Senders", "Prioritize senders creating unread backlog.", topUnreadSenders, "sender")}
        ${renderInsightCard("Old Unread Mail", "Find stale unread groups by age.", ageBuckets, "age")}
        ${renderInsightCard("Noisy Domains", "High-volume domains with cleanup potential.", noisyDomains, "domain")}
        ${renderInsightCard("Folder Hotspots", "Where inbox clutter is concentrated.", folderHotspots, "folder")}
      </div>
      ${selectedMonthKey ? `<div class="timeline-note">Showing insights for ${escHtml(selectedMonthKey)}. Click the month again to return to the visible range.</div>` : ""}
    `);
  }

  function renderInsightCard(title, subtitle, rows, kind) {
    const body = rows.length
      ? rows.map((row) => renderInsightRow(row, kind)).join("")
      : `<div class="insight-empty">No matching messages in this range.</div>`;
    return `
      <section class="insight-card">
        <div class="insight-card-head">
          <h3>${escHtml(title)}</h3>
          <p>${escHtml(subtitle)}</p>
        </div>
        <div class="insight-rows">${body}</div>
      </section>`;
  }

  function renderInsightRow(row, kind) {
    const unreadText = row.unreadCount !== undefined ? ` · ${row.unreadCount.toLocaleString()} unread` : "";
    const pctText = row.unreadPct !== undefined ? ` · ${row.unreadPct}% unread` : "";
    const accountAttr = row.accountId ? ` data-account-id="${escAttr(row.accountId)}"` : "";
    const bucketAttr = row.bucket ? ` data-bucket="${escAttr(row.bucket)}"` : "";
    const value = row.value === undefined ? row.bucket : row.value;
    const allSelected = row.messages.length > 0 && row.messages.every((m) => selectedIds.has(m.id));
    return `
      <div class="insight-row ${allSelected ? "selected" : ""}">
        <div>
          <strong>${escHtml(row.title)}</strong>
          <span>${escHtml(row.subtitle || "")}${unreadText}${pctText}</span>
        </div>
        <div class="insight-row-meta">
          <span>${row.count.toLocaleString()}</span>
          <button type="button" class="btn btn-secondary" data-select-kind="${kind}" data-value="${escAttr(value || "")}"${accountAttr}${bucketAttr}>${allSelected ? "Selected" : "Select"}</button>
        </div>
      </div>`;
  }

  function groupTimeline(messages, keyFn, metaFn) {
    const byKey = {};
    messages.forEach((m) => {
      const key = keyFn(m);
      if (!byKey[key]) byKey[key] = { ...metaFn(m), key, count: 0, messages: [] };
      byKey[key].count++;
      byKey[key].messages.push(m);
    });
    return Object.values(byKey).sort((a, b) => b.count - a.count);
  }

  function buildAgeBuckets(messages) {
    const now = Date.now();
    const buckets = [
      { bucket: "0-30", title: "0-30 days", subtitle: "Recent unread", min: 0, max: 30, messages: [] },
      { bucket: "31-90", title: "31-90 days", subtitle: "Needs review", min: 31, max: 90, messages: [] },
      { bucket: "91-365", title: "91-365 days", subtitle: "Likely stale", min: 91, max: 365, messages: [] },
      { bucket: "1y-plus", title: "1 year+", subtitle: "Old unread backlog", min: 366, max: Infinity, messages: [] },
    ];

    messages.filter((m) => !m.read).forEach((m) => {
      const ageDays = Math.floor((now - new Date(m.date).getTime()) / 86400000);
      const bucket = buckets.find((b) => ageDays >= b.min && ageDays <= b.max);
      if (bucket) bucket.messages.push(m);
    });

    return buckets
      .map((b) => ({ ...b, value: b.bucket, count: b.messages.length }))
      .filter((b) => b.count > 0);
  }

  function selectTimelineInsight(btn, rangeMessages) {
    const kind = btn.dataset.selectKind;
    const value = btn.dataset.value;
    const bucket = btn.dataset.bucket;
    const accountId = btn.dataset.accountId;
    let matches = [];

    if (kind === "sender") {
      matches = rangeMessages.filter((m) => m.senderEmail === value && !m.read);
    } else if (kind === "domain") {
      matches = rangeMessages.filter((m) => m.domain === value);
    } else if (kind === "folder") {
      matches = rangeMessages.filter((m) => m.accountId === accountId && (m.folder || "") === value);
    } else if (kind === "age") {
      matches = messagesForAgeBucket(rangeMessages, bucket || value);
    }

    toggleMessageSelection(matches.map((m) => m.id));
    updateStats();
    renderTimeline();
  }

  function messagesForAgeBucket(messages, bucket) {
    const now = Date.now();
    return messages.filter((m) => {
      if (m.read) return false;
      const ageDays = Math.floor((now - new Date(m.date).getTime()) / 86400000);
      if (bucket === "0-30") return ageDays >= 0 && ageDays <= 30;
      if (bucket === "31-90") return ageDays >= 31 && ageDays <= 90;
      if (bucket === "91-365") return ageDays >= 91 && ageDays <= 365;
      if (bucket === "1y-plus") return ageDays >= 366;
      return false;
    });
  }

  function toggleMessageSelection(ids) {
    if (!ids.length) return;
    const allSelected = ids.every((id) => selectedIds.has(id));
    ids.forEach((id) => {
      if (allSelected) selectedIds.delete(id);
      else selectedIds.add(id);
    });
  }

  // opts.ms = how long it stays (default 2.5s); opts.kind = "error" for failures the user must not miss.
  function showToast(msg, opts) {
    opts = opts || {};
    var t = document.createElement("div");
    t.className = "vb-toast" + (opts.kind === "error" ? " vb-toast-error" : "");
    t.textContent = msg;
    document.body.appendChild(t);
    requestAnimationFrame(() => { t.classList.add("vb-toast-in"); });
    setTimeout(() => { t.classList.remove("vb-toast-in"); setTimeout(() => t.remove(), 300); }, opts.ms || 2500);
  }

  // ══════════════════════════════════════════
  //  SELECTION REVIEW
  // ══════════════════════════════════════════

  /**
   * Close the review modal and forget its checked rows.
   *
   * Called when an action changes the selection the modal was showing (a move to Trash or
   * to a folder) — leaving it open would show a table of messages that are no longer there.
   */
  function closeSelectionReviewModal() {
    const modal = $("#selectionReviewModal");
    if (modal) modal.style.display = "none";
    reviewCheckedIds.clear();
  }

  /**
   * Which accounts can move their mail on the server (accountId → true/false).
   *
   * Only IMAP can today; the local readers are read-only here. Fetched when the review
   * modal opens so the move buttons can be disabled where they cannot work.
   */
  let reviewAccountCaps = new Map();

  function _loadReviewAccountCaps() {
    if (!window.inboxpie || !window.inboxpie.getMailboxes) return Promise.resolve();
    return window.inboxpie.getMailboxes().then((boxes) => {
      reviewAccountCaps = new Map((boxes || []).map((b) => [b.id, b.canModify === true]));
    }).catch((e) => {
      console.warn("[review] could not read account capabilities:", e);
      reviewAccountCaps = new Map();
    });
  }

  /**
   * Refresh the footer's checked-action buttons: what they will act on, and whether the
   * move actions are available.
   */
  function _updateCheckedActions() {
    const n = reviewCheckedIds.size;
    const actionsEl = $("#selectionReviewCheckedActions");
    if (!actionsEl) return;
    actionsEl.style.display = n > 0 ? "" : "none";
    // No count badge over the icons — it read as decoration and crowded the glyph. How
    // many rows a button will act on goes in its hover text instead; the table's own
    // checkboxes show the selection.
    const counted = n > 0 ? ` (${n.toLocaleString()})` : "";
    const labels = {
      selectionReviewExcludeChecked: "Exclude checked from selection",
      selectionReviewKeepChecked: "Keep only checked",
      selectionReviewDeepSearch: "Add checked to Deep search",
    };
    Object.keys(labels).forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.dataset.tip = labels[id] + counted;
    });
    _updateMoveActionAvailability();
  }

  /**
   * The move actions need checked rows from accounts whose provider can move mail; otherwise the buttons are
   * dimmed, with the reason in their tooltip rather than failing after the click.
   *
   * `aria-disabled` rather than the `disabled` attribute on purpose: a disabled button
   * swallows its mouse events, and with them the hover that shows the explanation.
   */
  function _updateMoveActionAvailability() {
    const trashBtn = $("#selectionReviewMoveTrash");
    const folderBtn = $("#selectionReviewMoveFolder");
    if (!trashBtn || !folderBtn) return;

    const checked = allMessages.filter((m) => reviewCheckedIds.has(String(m.id)));
    const canModify = checked.length > 0 && checked.every((m) => reviewAccountCaps.get(m.accountId) === true);

    trashBtn.setAttribute("aria-disabled", String(!canModify));
    folderBtn.setAttribute("aria-disabled", String(!canModify));
    const counted = reviewCheckedIds.size > 0 ? ` (${reviewCheckedIds.size.toLocaleString()})` : "";
    trashBtn.dataset.tip = canModify
      ? `Move checked to Trash${counted}`
      : "Move checked to Trash — not available for this mail provider";
    folderBtn.dataset.tip = canModify
      ? `Move checked to a folder…${counted}`
      : "Move checked to a folder — not available for this mail provider";
  }

  let reviewOpenId = null;   // the email shown in the review dialog's reading pane

  function openReviewPane(id) {
    const m = allMessages.find((x) => String(x.id) === id);
    const pane = $("#selectionReviewPane");
    if (!m || !pane || !window._ip.readMailInto) return;
    reviewOpenId = id;
    pane.hidden = false;
    $("#selectionReviewModal .selection-review-modal").classList.add("sr-reading");
    document.querySelectorAll("#selectionReviewTable .selection-review-row").forEach((r) => r.classList.toggle("sr-row-open", r.getAttribute("data-id") === id));
    window._ip.readMailInto($("#selectionReviewPaneBody"), m, () => reviewOpenId === id);
  }

  function closeReviewPane() {
    reviewOpenId = null;
    const pane = $("#selectionReviewPane");
    if (pane) { pane.hidden = true; clearElement($("#selectionReviewPaneBody")); }
    $("#selectionReviewModal .selection-review-modal")?.classList.remove("sr-reading");
    document.querySelectorAll("#selectionReviewTable .sr-row-open").forEach((r) => r.classList.remove("sr-row-open"));
  }

  function showSelectionReviewModal() {
    if (selectedIds.size === 0) return;
    reviewCheckedIds.clear();
    closeReviewPane();
    const modal = $("#selectionReviewModal");
    modal.style.display = "flex";
    renderSelectionReview();

    // The move actions depend on the provider's write support — fetched in the background
    // and the buttons re-evaluated when it lands.
    _loadReviewAccountCaps().then(() => {
      if (modal.style.display === "flex") _updateCheckedActions();
    });

    $("#selectionReviewClose").onclick = () => { modal.style.display = "none"; };
    $("#selectionReviewClear").onclick = () => {
      modal.style.display = "none";
      clearSelection();
    };
    $("#selectionReviewExport").onclick = () => {
      exportSelectedCSV();
    };
    // Move the CHECKED rows — the review table is a per-row workspace, so these act on
    // what the user ticked here, not on the whole selection behind the modal.
    const trashBtn = $("#selectionReviewMoveTrash");
    if (trashBtn) {
      trashBtn.onclick = () => {
        if (reviewCheckedIds.size === 0) return;
        if (trashBtn.getAttribute("aria-disabled") === "true") {
          showToast("This account's mail provider can't move messages — only IMAP accounts can.", { kind: "error" });
          return;
        }
        showDeleteModal(new Set(reviewCheckedIds));
      };
    }
    const folderBtn = $("#selectionReviewMoveFolder");
    if (folderBtn) {
      folderBtn.onclick = () => {
        if (reviewCheckedIds.size === 0) return;
        if (folderBtn.getAttribute("aria-disabled") === "true") {
          showToast("This account's mail provider can't move messages — only IMAP accounts can.", { kind: "error" });
          return;
        }
        showMoveFolderModal(new Set(reviewCheckedIds)).catch((e) => {
          console.error("[review] could not open the folder picker:", e);
          showToast("Could not open the folder picker: " + (e && e.message ? e.message : e), { kind: "error" });
        });
      };
    }
  }

  function renderSelectionReview() {
    const selected = getReviewedSelectedMessages();
    const table = $("#selectionReviewTable");
    const hasQuery = reviewState.query.trim().length > 0;

    // Title + summary change based on whether a search is active
    const titleEl = $("#selectionReviewTitle");
    if (titleEl) titleEl.textContent = hasQuery ? "Search results" : "Review selected emails";

    if (hasQuery) {
      $("#selectionReviewSummary").textContent =
        `${selectedIds.size.toLocaleString()} selected · ${selected.length.toLocaleString()} matched`;
    } else {
      const totalBytes = selected.reduce((sum, m) => sum + messageSize(m), 0);
      const unread = selected.filter((m) => !m.read).length;
      const accounts = new Set(selected.map((m) => m.account || m.accountId));
      $("#selectionReviewSummary").textContent =
        `${selectedIds.size.toLocaleString()} selected · ${unread.toLocaleString()} unread · ${formatBytes(totalBytes)} known size · ${accounts.size} account${accounts.size === 1 ? "" : "s"}`;
    }

    const search = $("#selectionReviewSearch");
    const sort = $("#selectionReviewSort");
    const groupSel = $("#selectionReviewGroup");
    search.value = reviewState.query;
    sort.value = reviewState.sort;
    if (groupSel) {
      const agentOpt = groupSel.querySelector('option[value="agent"]');
      if (agentOpt) agentOpt.hidden = !reviewState.agentGroups;
      if (reviewState.group === "agent" && !reviewState.agentGroups) reviewState.group = "sender";
      groupSel.value = reviewState.group;
      groupSel.onchange = () => { reviewState.group = groupSel.value; reviewState.openGroups.clear(); renderSelectionReview(); };
    }
    search.oninput = () => {
      reviewState.query = search.value;
      renderSelectionReview();
    };
    sort.onchange = () => {
      reviewState.sort = sort.value;
      renderSelectionReview();
    };

    // Search no longer has its own Keep only/Exclude buttons — the checkbox-driven
    // "Exclude checked"/"Keep only checked" footer actions (combined with select-all)
    // cover the same job without a redundant second set of controls.

    if (selectedIds.size === 0) {
      setHtml(table, `<div class="selection-empty">No messages selected.</div>`);
      return;
    }

    if (selected.length === 0) {
      setHtml(table, `<div class="selection-empty">No selected messages match your search.</div>`);
      return;
    }

    // Virtual scroll: only the rows currently in view are ever rendered, but
    // select-all / checkbox-sync operate on the full filtered+sorted list so
    // "select all" genuinely covers everything, not just what's on screen.
    const allIds = selected.map((m) => String(m.id));
    const allChecked = allIds.length > 0 && allIds.every((id) => reviewCheckedIds.has(id));
    const someChecked = allIds.some((id) => reviewCheckedIds.has(id));
    // Grouped: one header row per group (sender, domain or the agent's group), its emails shown when expanded.
    const rows = reviewRows(selected);
    const totalHeight = rows.length * SR_ROW_HEIGHT;

    setHtml(table, `
      <div class="selection-review-table-head">
        <span class="sr-col-check"><input type="checkbox" id="srSelectAll" ${allChecked ? "checked" : ""}></span>
        <span>Subject</span><span>Sender</span><span>Date</span><span>Size</span>
      </div>
      <div class="sr-virtual-spacer" id="srVirtualSpacer" style="height:${totalHeight}px;"></div>
    `);

    const selAllCb = table.querySelector("#srSelectAll");
    if (selAllCb && someChecked && !allChecked) selAllCb.indeterminate = true;
    const spacer = table.querySelector("#srVirtualSpacer");
    const headEl = table.querySelector(".selection-review-table-head");

    function _groupHtml(g, idx) {
      const ids = g.msgs.map((m) => String(m.id));
      const n = ids.filter((id) => reviewCheckedIds.has(id)).length;
      const open = reviewState.openGroups.has(g.key);
      const unread = g.msgs.filter((m) => !m.read).length;
      const bytes = g.msgs.reduce((t, m) => t + messageSize(m), 0);
      const newest = g.msgs.reduce((a, m) => (m.date > a ? m.date : a), "");
      return `
        <div class="selection-review-row sr-group-row${g.depth ? " sr-group-sub" : ""}${g.needsCare ? " sr-group-care" : ""}${n === ids.length ? " sr-row-checked" : ""}" data-group-key="${escAttr(g.key)}" style="top:${idx * SR_ROW_HEIGHT}px;">
          <div class="sr-col-check"><input type="checkbox" class="sr-group-cb" data-group-key="${escAttr(g.key)}" ${n === ids.length ? "checked" : ""} ${n && n < ids.length ? 'data-partial="1"' : ""} aria-label="Check every email in this group"></div>
          <div class="selection-subject">
            <button type="button" class="sr-group-toggle${open ? " open" : ""}" title="${open ? "Hide" : "Show"} these emails"><svg class="sr-caret" viewBox="0 0 20 20" aria-hidden="true"><path d="M7 5l5 5-5 5"/></svg><span class="sr-group-name">${escHtml(g.label)}</span>${g.needsCare ? '<span class="sr-care-tag">Check yourself</span>' : ""}</button>
            <span>${escHtml(g.sub || "")}</span>
          </div>
          <div class="selection-sender"><strong>${g.msgs.length.toLocaleString()} email${g.msgs.length === 1 ? "" : "s"}</strong><span>${unread.toLocaleString()} unread${n ? ` · ${n.toLocaleString()} checked` : ""}</span></div>
          <div class="selection-date">${escHtml(newest ? formatDate(newest) : "")}</div>
          <div class="selection-size">${formatBytes(bytes)}</div>
        </div>`;
    }

    function _rowHtml(m, idx, depth) {
      const mid = String(m.id);
      return `
        <div class="selection-review-row${depth ? ` sr-row-in-group sr-depth-${depth}` : ""}${reviewCheckedIds.has(mid) ? " sr-row-checked" : ""}${reviewOpenId === mid ? " sr-row-open" : ""}" data-id="${escAttr(mid)}" style="top:${idx * SR_ROW_HEIGHT}px;">
          <div class="sr-col-check"><input type="checkbox" class="sr-row-cb" data-id="${escAttr(mid)}" ${reviewCheckedIds.has(mid) ? "checked" : ""}></div>
          <div class="selection-subject">
            <button type="button" class="selection-open-link" title="Read this email">${escHtml(m.subject || "(No Subject)")}</button>
            <span>${window._ip.dsChip ? window._ip.dsChip(m) : ""}${escHtml(displayFolderName("", m.folder) || "Unknown folder")} · ${escHtml(displayAccount(m.account || ""))}</span>
          </div>
          <div class="selection-sender">
            <strong>${escHtml(m.senderName || displayEmail(m.senderEmail))}</strong>
            <span>${escHtml(displayEmail(m.senderEmail) || "")}</span>
          </div>
          <div class="selection-date">${escHtml(formatDate(m.date))}</div>
          <div class="selection-size">${formatBytes(messageSize(m))}</div>
        </div>`;
    }

    let rafPending = false;
    function _renderVirtualRows() {
      rafPending = false;
      const headH = headEl ? headEl.offsetHeight : 0;
      const relTop = Math.max(0, table.scrollTop - headH);
      const startIndex = Math.max(0, Math.floor(relTop / SR_ROW_HEIGHT) - SR_VIRTUAL_BUFFER);
      const visibleCount = Math.ceil(table.clientHeight / SR_ROW_HEIGHT) + SR_VIRTUAL_BUFFER * 2;
      const endIndex = Math.min(rows.length, startIndex + visibleCount);
      let html = "";
      for (let i = startIndex; i < endIndex; i++) html += rows[i].group ? _groupHtml(rows[i].group, i) : _rowHtml(rows[i].m, i, rows[i].depth);
      setHtml(spacer, html);
      spacer.querySelectorAll('.sr-group-cb[data-partial]').forEach((cb) => { cb.indeterminate = true; });
    }
    function _scheduleRenderVirtualRows() {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(_renderVirtualRows);
    }
    table.onscroll = _scheduleRenderVirtualRows;
    _renderVirtualRows();

    // Select-all: operates on the full filtered/sorted list, not just the rendered window.
    if (selAllCb) {
      selAllCb.addEventListener("change", () => {
        allIds.forEach((id) => selAllCb.checked ? reviewCheckedIds.add(id) : reviewCheckedIds.delete(id));
        _updateCheckedActions();
        _renderVirtualRows();
      });
    }

    // A group row: its checkbox checks every email in it; clicking the row opens or closes it.
    const groupByKey = new Map(rows.filter((r) => r.group).map((r) => [r.group.key, r.group]));
    spacer.addEventListener("click", (e) => {
      const row = e.target.closest(".sr-group-row");
      if (!row || e.target.closest(".sr-col-check")) return;
      const key = row.dataset.groupKey;
      reviewState.openGroups.has(key) ? reviewState.openGroups.delete(key) : reviewState.openGroups.add(key);
      const keepTop = table.scrollTop;
      renderSelectionReview();
      table.scrollTop = keepTop;
    });
    spacer.addEventListener("change", (e) => {
      const gcb = e.target.closest(".sr-group-cb");
      if (gcb) {
        const g = groupByKey.get(gcb.dataset.groupKey);
        if (g) g.msgs.forEach((m) => gcb.checked ? reviewCheckedIds.add(String(m.id)) : reviewCheckedIds.delete(String(m.id)));
        const allNow = allIds.every((vid) => reviewCheckedIds.has(vid));
        const someNow = allIds.some((vid) => reviewCheckedIds.has(vid));
        if (selAllCb) { selAllCb.checked = allNow; selAllCb.indeterminate = someNow && !allNow; }
        _updateCheckedActions();
        _renderVirtualRows();
      }
    });

    // Per-row checkbox — delegated on the spacer since rows are recreated as the user scrolls.
    spacer.addEventListener("change", (e) => {
      const cb = e.target.closest(".sr-row-cb");
      if (!cb) return;
      const id = cb.dataset.id;
      cb.checked ? reviewCheckedIds.add(id) : reviewCheckedIds.delete(id);
      const row = cb.closest(".selection-review-row");
      if (row) row.classList.toggle("sr-row-checked", cb.checked);
      const allNow = allIds.every((vid) => reviewCheckedIds.has(vid));
      const someNow = allIds.some((vid) => reviewCheckedIds.has(vid));
      if (selAllCb) { selAllCb.checked = allNow; selAllCb.indeterminate = someNow && !allNow; }
      _updateCheckedActions();
    });

    _updateCheckedActions();

    // Footer: Exclude checked
    const excCheckedBtn = $("#selectionReviewExcludeChecked");
    if (excCheckedBtn) {
      excCheckedBtn.onclick = () => {
        const toRemove = Array.from(reviewCheckedIds);
        toRemove.forEach((id) => removeSelectedId(id));
        reviewCheckedIds.clear();
        updateStats();
        showToast(`Excluded ${toRemove.length.toLocaleString()} · ${selectedIds.size.toLocaleString()} remaining`);
        if (selectedIds.size === 0) { $("#selectionReviewModal").style.display = "none"; switchView(currentView); }
        else { renderSelectionReview(); switchView(currentView); $("#selectionReviewModal").style.display = "flex"; }
      };
    }

    // Footer: Add checked to Deep search (the emails stay selected — this only tells search to find them by meaning)
    const deepBtn = $("#selectionReviewDeepSearch");
    if (deepBtn) {
      deepBtn.onclick = () => {
        if (!reviewCheckedIds.size) { showToast("Check the emails to add first"); return; }
        if (window._ip.deepSearchAddMails) window._ip.deepSearchAddMails(Array.from(reviewCheckedIds)).then(() => renderSelectionReview());
      };
    }

    // Footer: Keep only checked
    const keepCheckedBtn = $("#selectionReviewKeepChecked");
    if (keepCheckedBtn) {
      keepCheckedBtn.onclick = () => {
        const keepIds = new Set(reviewCheckedIds);
        const removedCount = Array.from(selectedIds).filter((id) => !keepIds.has(String(id))).length;
        Array.from(selectedIds).forEach((id) => { if (!keepIds.has(String(id))) removeSelectedId(id); });
        reviewCheckedIds.clear();
        updateStats();
        showToast(`Kept ${keepIds.size.toLocaleString()} · removed ${removedCount.toLocaleString()} from selection`);
        if (selectedIds.size === 0) { $("#selectionReviewModal").style.display = "none"; switchView(currentView); }
        else { renderSelectionReview(); switchView(currentView); $("#selectionReviewModal").style.display = "flex"; }
      };
    }
  }

  /**
   * The Review list as rows: plain emails, or one header per group followed by its emails when expanded. Groups are
   * the agent's own (in its order, with anything left over as "Also selected"), or the sender / domain, biggest first
   * — "Largest first" orders them by size and "Sender A→Z" by name.
   */
  function reviewRows(selected) {
    const mode = reviewState.group;
    if (mode === "none") return selected.map((m) => ({ m }));
    let groups;
    if (mode === "agent" && reviewState.agentGroups) {
      const placed = new Set();
      groups = reviewState.agentGroups.map((ag, i) => {
        const msgs = selected.filter((m) => ag.ids.has(String(m.id)));
        msgs.forEach((m) => placed.add(String(m.id)));
        return { key: `agent:${i}`, label: ag.label, sub: ag.needsCare ? "May hold financial or personal mail" : "Picked by the agent", needsCare: ag.needsCare, msgs };
      });
      const rest = selected.filter((m) => !placed.has(String(m.id)));
      if (rest.length) groups.push({ key: "agent:rest", label: "Also selected", sub: "Not in any of the agent's groups", msgs: rest });
      groups = groups.filter((g) => g.msgs.length);
    } else {
      const by = new Map();
      for (const m of selected) {
        const key = mode === "domain" ? (m.domain || "(unknown domain)") : (m.senderEmail || "(unknown sender)");
        let g = by.get(key);
        if (!g) {
          g = mode === "domain"
            ? { key: `domain:${key}`, label: displayDomain(key), sub: "", msgs: [], senders: new Set() }
            : { key: `sender:${key}`, label: m.senderName || displayEmail(key), sub: displayEmail(key), msgs: [] };
          by.set(key, g);
        }
        g.msgs.push(m);
        if (g.senders) g.senders.add(m.senderEmail);
      }
      groups = [...by.values()];
      for (const g of groups) if (g.senders) g.sub = `${g.senders.size.toLocaleString()} sender${g.senders.size === 1 ? "" : "s"}`;
      const bytes = (g) => g.msgs.reduce((t, m) => t + messageSize(m), 0);
      groups.sort(reviewState.sort === "size-desc" ? (a, b) => bytes(b) - bytes(a)
        : reviewState.sort === "sender-asc" ? (a, b) => a.label.localeCompare(b.label)
        : (a, b) => b.msgs.length - a.msgs.length);
    }
    const out = [];
    for (const g of groups) {
      out.push({ group: g });
      if (!reviewState.openGroups.has(g.key)) continue;
      // An open agent group shows its senders (biggest first), each opening to its emails — one sender: just the emails.
      const subs = mode === "agent" ? sendersOf(g) : [];
      if (subs.length < 2) { for (const m of g.msgs) out.push({ m, depth: 1 }); continue; }
      for (const sg of subs) {
        out.push({ group: sg });
        if (reviewState.openGroups.has(sg.key)) for (const m of sg.msgs) out.push({ m, depth: 2 });
      }
    }
    return out;
  }

  /** One agent group's emails split by sender — the second level of "Agent's groups" in Review. */
  function sendersOf(g) {
    const by = new Map();
    for (const m of g.msgs) {
      const key = m.senderEmail || "(unknown sender)";
      if (!by.has(key)) by.set(key, { key: `${g.key}|sender:${key}`, label: m.senderName || displayEmail(key), sub: displayEmail(key), msgs: [], depth: 1 });
      by.get(key).msgs.push(m);
    }
    return [...by.values()].sort((a, b) => b.msgs.length - a.msgs.length);
  }

  function removeSelectedId(rawId) {
    selectedIds.delete(rawId);
    const numericId = Number(rawId);
    if (!Number.isNaN(numericId)) selectedIds.delete(numericId);
    // The review table keys its checked rows by the STRING form of the id.
    reviewCheckedIds.delete(String(rawId));
  }

  function getReviewedSelectedMessages() {
    const q = reviewState.query.trim().toLowerCase();
    let selected = allMessages.filter((m) => selectedIds.has(m.id));
    if (q) selected = selected.filter((m) => matchesReviewQuery(m, q));

    const sort = reviewState.sort;
    selected.sort((a, b) => {
      if (sort === "date-asc") return new Date(a.date) - new Date(b.date);
      if (sort === "size-desc") return messageSize(b) - messageSize(a);
      if (sort === "sender-asc") return (a.senderEmail || "").localeCompare(b.senderEmail || "");
      if (sort === "subject-asc") return (a.subject || "").localeCompare(b.subject || "");
      return new Date(b.date) - new Date(a.date);
    });
    return selected;
  }

  function matchesReviewQuery(m, q) {
    return (
      (m.subject || "").toLowerCase().includes(q) ||
      (m.senderName || "").toLowerCase().includes(q) ||
      (m.senderEmail || "").toLowerCase().includes(q) ||
      (m.domain || "").toLowerCase().includes(q) ||
      (m.folder || "").toLowerCase().includes(q) ||
      (m.account || "").toLowerCase().includes(q)
    );
  }

  // ══════════════════════════════════════════
  //  DELETE (modal-based)
  // ══════════════════════════════════════════

  /**
   * Move messages to Trash.
   *
   * `targetIds` is what to act on: the whole selection by default, but the review modal
   * passes the rows the user ticked there — in that table, "move to trash" means the
   * ticked ones, not everything behind the modal.
   *
   * Ids are compared as strings throughout: the review table keys its rows by the string
   * form, while a message's own id may arrive as a number.
   */
  function showDeleteModal(targetIds) {
    const ids = new Set(Array.from(targetIds || selectedIds).map(String));
    const targets = allMessages.filter((m) => ids.has(String(m.id)));
    const count = targets.length;
    const senders = new Set(targets.map((m) => m.senderEmail));

    setHtml($("#deleteModalText"), `
      You're about to move <strong>${count.toLocaleString()} email(s)</strong> from
      <strong>${senders.size} sender(s)</strong> to Trash.
    `);

    const modal = $("#deleteModal");
    modal.style.display = "flex";

    $("#modalCancel").onclick = () => { modal.style.display = "none"; };
    $("#modalConfirm").onclick = async () => {
      modal.style.display = "none";
      // The review modal was showing a selection this action is about to change.
      closeSelectionReviewModal();
      $("#progressArea").style.display = "block";
      $("#progressText").textContent = `Moving ${count} emails to Trash…`;
      $("#progressFill").style.width = "30%";

      try {
        const result = await browser.runtime.sendMessage({
          action: "deleteMessages",
          messageIds: targets.map((m) => m.id),
        });

        if (result && result.success) {
          const movedIds = Array.isArray(result.movedIds) ? result.movedIds : Array.from(ids);
          const movedSet = new Set(movedIds.map(String));
          allMessages = allMessages.filter((m) => !movedSet.has(String(m.id)));
          movedIds.forEach((id) => removeSelectedId(id));
          updateStats();
          $("#progressFill").style.width = "100%";
          $("#progressText").textContent = result.count === result.total
            ? `Done — moved ${result.count} of ${result.total} to Trash.`
            : `Partial — moved ${result.count} of ${result.total} to Trash. Review remaining selections.`;
          if (result.errors) {
            console.warn("Some batches had errors:", result.errors);
          }
          setTimeout(() => {
            $("#progressArea").style.display = "none";
            switchView(currentView);
          }, 1500);
        } else {
          const msg = result?.error || result?.errors?.[0] || "Could not move selected messages to Trash.";
          $("#progressText").textContent = `Error: ${msg}`;
          showToast(msg, { kind: "error", ms: 6000 });
        }
      } catch (e) {
        $("#progressText").textContent = `Error: ${e.message}`;
        showToast(e.message, { kind: "error", ms: 6000 });
      }
    };
  }

  // ══════════════════════════════════════════
  //  MOVE TO FOLDER (modal + background)
  // ══════════════════════════════════════════

  /**
   * Pick a destination folder and move messages into it.
   *
   * `targetIds` is what to act on: the whole selection by default, but the review modal
   * passes the rows the user ticked there. Ids are compared as strings — the review table
   * keys its rows that way, while a message's own id may be a number.
   */
  async function showMoveFolderModal(targetIds) {
    const ids = new Set(Array.from(targetIds || selectedIds).map(String));
    const totalSel = ids.size;
    if (totalSel === 0) return;

    const selectedMsgs = allMessages.filter((m) => ids.has(String(m.id)));
    const accountIds = [...new Set(selectedMsgs.map((m) => m.accountId))];

    const modal = $("#folderModal");
    const select = $("#folderModalSelect");
    const confirmBtn = $("#folderModalConfirm");

    setHtml($("#folderModalText"),
      accountIds.length > 1
        ? `You have <strong>${totalSel.toLocaleString()} email(s)</strong> selected across <strong>${accountIds.length} accounts</strong>. Pick a destination folder — only messages that belong to that account will be moved.`
        : `You are moving <strong>${totalSel.toLocaleString()} email(s)</strong>. Pick a destination folder under <strong>${escHtml(displayAccount(selectedMsgs[0].account))}</strong>.`);

    clearElement(select);
    confirmBtn.disabled = true;
    modal.style.display = "flex";

    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Loading folders…";
    placeholder.disabled = true;
    placeholder.selected = true;
    select.appendChild(placeholder);

    try {
      for (const aid of accountIds) {
        const folders = await browser.runtime.sendMessage({ action: "listFolders", accountId: aid });
        const acctName = selectedMsgs.find((m) => m.accountId === aid)?.account || aid;
        const og = document.createElement("optgroup");
        og.label = displayAccount(acctName);
        let n = 0;
        folders.forEach((f) => {
          const opt = document.createElement("option");
          opt.textContent = privacyMaskEnabled
            ? `${displayAccount(acctName)} — ${maskFolderPath(f.path)}`
            : f.displayPath;
          opt.dataset.accountId = f.accountId;
          opt.dataset.folderPath = f.path;
          og.appendChild(opt);
          n++;
        });
        if (n === 0) {
          const opt = document.createElement("option");
          opt.disabled = true;
          opt.textContent = "(No folders)";
          og.appendChild(opt);
        }
        select.appendChild(og);
      }
    } catch (e) {
      clearElement(select);
      const err = document.createElement("option");
      err.textContent = `Could not load folders: ${e.message}`;
      err.disabled = true;
      select.appendChild(err);
    }

    if (placeholder.parentNode === select) select.removeChild(placeholder);

    const firstReal = select.querySelector("option[data-folder-path]");
    if (firstReal) {
      firstReal.selected = true;
      confirmBtn.disabled = false;
    }

    select.onchange = () => {
      const opt = select.selectedOptions[0];
      confirmBtn.disabled = !(opt && opt.dataset.folderPath);
    };

    $("#folderModalCancel").onclick = () => { modal.style.display = "none"; };

    $("#folderModalConfirm").onclick = async () => {
      const opt = select.selectedOptions[0];
      if (!opt || !opt.dataset.folderPath) return;

      const accountId = opt.dataset.accountId;
      const folderPath = opt.dataset.folderPath;
      const idsToMove = allMessages
        .filter((m) => ids.has(String(m.id)) && m.accountId === accountId)
        .map((m) => m.id);

      modal.style.display = "none";

      if (idsToMove.length === 0) {
        alert("None of the selected messages belong to the account for that folder. Pick a folder under another account or adjust your selection.");
        return;
      }

      // The review modal was showing a selection this action is about to change.
      closeSelectionReviewModal();

      $("#progressArea").style.display = "block";
      $("#progressText").textContent = `Moving ${idsToMove.length} message(s)…`;
      $("#progressFill").style.width = "30%";

      try {
        const result = await browser.runtime.sendMessage({
          action: "moveMessagesToFolder",
          messageIds: idsToMove,
          accountId,
          folderPath,
        });

        if (result && result.success) {
          const movedIds = Array.isArray(result.movedIds) ? result.movedIds : idsToMove;
          const movedSet = new Set(movedIds.map(String));
          allMessages = allMessages.filter((m) => !movedSet.has(String(m.id)));
          movedIds.forEach((id) => removeSelectedId(id));
          updateStats();
          $("#progressFill").style.width = "100%";
          $("#progressText").textContent = result.count === result.total
            ? `Done — moved ${result.count} of ${result.total} message(s).`
            : `Partial — moved ${result.count} of ${result.total} message(s). Review remaining selections.`;
          if (result.errors) console.warn("Some batches had errors:", result.errors);
          setTimeout(() => {
            $("#progressArea").style.display = "none";
            switchView(currentView);
          }, 1500);
        } else {
          const msg = result?.error || result?.errors?.[0] || "Move failed";
          $("#progressText").textContent = `Error: ${msg}`;
          showToast(msg, { kind: "error", ms: 6000 });
        }
      } catch (e) {
        $("#progressText").textContent = `Error: ${e.message}`;
        showToast(e.message, { kind: "error", ms: 6000 });
      }
    };
  }

  // ══════════════════════════════════════════
  //  EXPORT
  // ══════════════════════════════════════════
  /**
   * One CSV cell, always quoted. Names and subjects come from whoever emailed you, so a value starting
   * with = + - @ is defused (a leading ') — a spreadsheet would otherwise run it as a formula.
   */
  function csvCell(v) {
    let s = String(v ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  }
  window._ip.csvCell = csvCell;
  window._ip.downloadFile = (content, filename, mimeType) => downloadFile(content, filename, mimeType);

  function exportCSV() {
    const msgs = getFilteredMessages();
    const header = "Sender Email,Sender Name,Domain,Subject,Date,Year,Month,Read,Folder,Account\n";
    const rows = msgs.map((m) =>
      [m.senderEmail, m.senderName, m.domain, m.subject, m.date, m.year, m.monthName, m.read, m.folder, m.account].map(csvCell).join(",")
    ).join("\n");
    downloadFile(header + rows, "mail-audit-report.csv", "text/csv");
  }

  function exportJSON() {
    const bySender = groupBy("senderEmail"); // Already uses filtered messages
    const report = Object.entries(bySender).map(([email, msgs]) => ({
      email,
      name: msgs[0].senderName,
      domain: msgs[0].domain,
      count: msgs.length,
      unread: msgs.filter((m) => !m.read).length,
      oldest: msgs.reduce((a, m) => (new Date(m.date) < new Date(a.date) ? m : a)).date,
      newest: msgs.reduce((a, m) => (new Date(m.date) > new Date(a.date) ? m : a)).date,
    })).sort((a, b) => b.count - a.count);
    downloadFile(JSON.stringify(report, null, 2), "mail-audit-report.json", "application/json");
  }

  function exportSelectedCSV() {
    const selected = getReviewedSelectedMessages();
    if (selected.length === 0) {
      alert("No selected messages to export.");
      return;
    }
    const header = "Subject,Sender Name,Sender Email,Domain,Date,Size (bytes),Read,Folder,Account\n";
    const rows = selected.map((m) =>
      [m.subject, m.senderName, m.senderEmail, m.domain, m.date, messageSize(m), m.read ? "Yes" : "No", m.folder, m.account]
        .map(csvCell).join(",")
    ).join("\n");
    const timestamp = new Date().toISOString().slice(0, 10);
    downloadFile(header + rows, `inboxpie-selected-${timestamp}.csv`, "text/csv");
  }

  function downloadFile(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ══════════════════════════════════════════
  //  HELPERS
  // ══════════════════════════════════════════
  function groupBy(key) {
    const g = {};
    const msgs = getFilteredMessages();
    msgs.forEach((m) => { const k = m[key]; if (!g[k]) g[k] = []; g[k].push(m); });
    return g;
  }

  function messageSize(m) {
    return Number(m.size) > 0 ? Number(m.size) : 0;
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function formatDate(dateValue) {
    const d = new Date(dateValue);
    if (Number.isNaN(d.getTime())) return "Unknown date";
    return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }

  function ageDays(dateValue) {
    const d = new Date(dateValue);
    if (Number.isNaN(d.getTime())) return 0;
    return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
  }

  function senderYearKey(email, year) {
    return `${email}::${year}`;
  }

  /**
   * Get messages filtered by viewFilterFolderKeys.
   * If viewFilterFolderKeys is empty, returns all messages.
   */
  function getFolderFilteredMessages() {
    if (viewFilterFolderKeys.size === 0) return allMessages;
    return allMessages.filter((m) => {
      const key = folderKey(m.accountId, m.folder);
      return viewFilterFolderKeys.has(key);
    });
  }

  /**
   * Folder-filtered messages, narrowed by Unread only and Sent to. Nearly every view, the stats, exports and selection
   * read through this one function, so the filters scope all of them.
   */
  function getFilteredMessages() {
    let msgs = getFolderFilteredMessages();
    if (unreadOnlyEnabled) msgs = msgs.filter((m) => !m.read);
    if (sentToFilter !== "all") msgs = msgs.filter((m) => m.addressed === sentToFilter);
    return msgs;
  }

  function clearElement(el) {
    if (el) el.replaceChildren();
  }

  // NOT a sanitiser: nodes moved out of a DOMParser document still fire handlers (<img onerror>) once they are
  // in the page. Every caller must escape what it interpolates (escHtml / escAttr).
  function setHtml(el, html) {
    if (!el) return;
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
    el.replaceChildren(...Array.from(doc.body.childNodes));
  }


  init();
})();
