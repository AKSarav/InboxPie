// shell.js — onboarding, 3-step account/folder setup, left-nav sync
(function () {
  "use strict";
  const escHtml = window.escHtml;

  var ONBOARDING_KEY = "inboxpie-onboarding-done";
  var ACCOUNT_KEY    = "inboxpie-selected-account";
  var PROVIDER_KEY   = "inboxpie-selected-provider";
  // Whether this machine has any account set up. Cached so the provider screen can
  // show the right heading on its FIRST frame — the account list arrives over IPC, and
  // a heading that flips a moment later reads as a flicker.
  var HAS_ACCOUNTS_KEY = "inboxpie-has-accounts";

  // ── Screen management ──────────────────────────────────────────────────────

  var SCREENS = ["onboardingScreen", "accountScreen", "appShell"];

  function showScreen(id) {
    SCREENS.forEach(function (name) {
      var el = document.getElementById(name);
      if (el) el.classList.toggle("screen-active", el.id === id);
    });
    // transitionToAppAndScan() fades the account screen out on the way to the app and
    // never undoes it — coming back to it (Add account from the nav) would show an
    // invisible screen, i.e. a blank window. Clear the fade whenever it is shown again.
    if (id === "accountScreen") {
      var acct = document.getElementById("accountScreen");
      if (acct) {
        acct.style.opacity = "";
        acct.style.transition = "";
      }
    }
  }

  // Steps live inside #accountScreen
  var STEPS = ["providerStep", "imapStep", "accountStep", "folderStep"];

  function showStep(id) {
    STEPS.forEach(function (name) {
      var el = document.getElementById(name);
      if (el) el.style.display = el.id === id ? "" : "none";
    });
    // Only the provider picker needs the wider card-grid layout — every other step
    // (account/folder) keeps the narrower default width.
    var acctScreen = document.getElementById("accountScreen");
    if (acctScreen) acctScreen.classList.toggle("provider-step-active", id === "providerStep");
  }

  // ── After-setup transition (to normal onboarding → account flow) ───────────

  function enterApp() {
    browser.runtime.sendMessage({ action: "markAppReady" }).catch(function () {});
    if (!localStorage.getItem(ONBOARDING_KEY)) {
      showScreen("onboardingScreen");
      var fill = document.querySelector(".onboarding-loader-fill");
      if (fill) {
        requestAnimationFrame(function () {
          fill.style.transition = "width 1.4s cubic-bezier(0.4, 0, 0.2, 1)";
          fill.style.width = "100%";
        });
      }
      setTimeout(function () {
        localStorage.setItem(ONBOARDING_KEY, "1");
        var onb = document.getElementById("onboardingScreen");
        if (onb) { onb.style.opacity = "0"; onb.style.transition = "opacity 0.4s ease"; }
        setTimeout(function () { showAccountHomeScreen(); }, 420);
      }, 1600);
    } else {
      showAccountHomeScreen();
    }
  }

  /**
   * The app's home screen: the accounts you already have, plus the provider cards to add
   * another one.
   *
   * It used to resume the last account automatically and open straight into a scanning
   * dashboard — which meant the very first thing on screen was a blank white page with a
   * progress bar on it. Choosing the account to work with is a deliberate, visible act,
   * and the same screen is where a new mailbox gets added.
   */
  function showAccountHomeScreen() {
    showScreen("accountScreen");
    initProviderStep();
  }

  // ── Boot ───────────────────────────────────────────────────────────────────
  // Nothing has to be prepared before the first account: straight to onboarding / the account screen — once this
  // whole script has run (the state further down must exist first).
  Promise.resolve().then(enterApp);

  // ── Step 1: Provider selection ─────────────────────────────────────────────

  /**
   * The provider step doubles as the "choose one of your accounts" screen.
   *
   * `mode` decides what it shows:
   *   "choose" (default) — the accounts the user already has, then the provider cards
   *                        under "Add a new account". This is where a reset lands: the
   *                        account they cleared is gone, the others are still there.
   *   "add"              — the provider cards only, under the "Connect your email"
   *                        heading. This is the "+ Add account" path, where the user has
   *                        already said they want a NEW account.
   */
  function initProviderStep(mode) {
    var addMode = mode === "add";

    // Each button jumps straight to that provider's own instructions, skipping a selection grid.
    wireImapEntryButton("imapGoogleBtn", "gmail");
    wireImapMicrosoftButton();
    wireImapEntryButton("imapCustomBtn", "custom");

    renderExistingAccounts(addMode);
  }

  // ── The accounts the user already has ───────────────────────────────────────

  /**
   * Render the "Your accounts" list above the provider cards.
   *
   * Empty in "add" mode — the user came here to add, so showing what they already have
   * is a step backwards. In "choose" mode the list appears only if there IS something
   * to choose from; with no accounts at all the screen stays the plain provider picker.
   */
  function renderExistingAccounts(addMode) {
    var block    = document.getElementById("existingAccountsBlock");
    var list     = document.getElementById("accountListCards");
    var label    = document.getElementById("existingAccountsLabel");
    var loading  = document.getElementById("accountListLoading");
    var addLabel = document.getElementById("addAccountLabel");
    if (!block || !list) return;

    function resetLabels() {
      if (addLabel)  addLabel.style.display  = "none";
    }

    function showLoading(on) {
      if (loading) loading.style.display = on ? "" : "none";
      if (label)   label.style.display   = on ? "none" : "";
    }

    if (addMode) {
      block.style.display = "none";
      showLoading(false);
      resetLabels();
      setProviderStepHeading("Connect your email", "Choose your email app to get started");
      return;
    }

    if (!window.inboxpie || !window.inboxpie.invoke) {
      resetLabels();
      return;
    }

    // First frame: go with what we knew last time, so the heading does not flip under
    // the user while the list is still in flight — and show the progress bar rather
    // than an empty half-panel.
    var known = localStorage.getItem(HAS_ACCOUNTS_KEY) === "1";
    if (known) {
      block.style.display = "";
      showLoading(true);
      if (addLabel) addLabel.style.display = "";
      setProviderStepHeading("Select an account", "Choose an account to continue");
    }

    Promise.all([
      window.inboxpie.invoke({ action: "getAccountOverview" }),
      // Which account was in use last — it gets marked, so the usual one is easy to
      // pick out of the list.
      window.inboxpie.getResumeState ? window.inboxpie.getResumeState().catch(function () { return null; }) : Promise.resolve(null),
    ]).then(function (results) {
      var rows = results[0] || [];
      var resume = results[1];
      localStorage.setItem(HAS_ACCOUNTS_KEY, rows.length ? "1" : "0");
      showLoading(false);
      if (!rows.length) {
        block.style.display = "none";
        resetLabels();
        setProviderStepHeading("Connect your email", "Choose your email app to get started");
        return;
      }

      block.style.display = "";
      if (addLabel) addLabel.style.display = "";
      setProviderStepHeading("Select an account", "Choose an account to continue");

      var lastUsedId = resume && resume.accountId ? resume.accountId : null;
      list.innerHTML = "";
      rows.forEach(function (account) {
        list.appendChild(buildExistingAccountCard(account, account.id === lastUsedId));
      });
    }).catch(function (err) {
      console.warn("[accounts] could not load the account list:", err);
      block.style.display = "none";
      showLoading(false);
      resetLabels();
    });
  }

  function setProviderStepHeading(title, sub) {
    var t = document.getElementById("accountPickerTitle");
    var s = document.getElementById("accountPickerSub");
    if (t) t.textContent = title;
    if (s) s.textContent = sub;
  }

  /**
   * The provider's own icon, reused from the cards already on screen.
   *
   * A Gmail account should show the same Google mark as the "Add a new account" card, so
   * the icon markup is cloned from that card rather than written out a second time.
   */
  function providerIconHtml(account) {
    if (account.presetId === "gmail")  return iconFromCard("imapGoogleBtn");
    if (account.presetId === "outlook") return iconFromCard("imapMicrosoftBtn");
    return '<svg viewBox="0 0 20 20" width="42" height="42" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true" style="color:var(--text-primary, #111);">' +
      '<rect x="2" y="4" width="16" height="12" rx="2"/><path d="M2.5 5.5l6.3 4.6a2 2 0 0 0 2.4 0l6.3-4.6"/>' +
    '</svg>';
  }

  function iconFromCard(buttonId) {
    var btn = document.getElementById(buttonId);
    if (!btn) return "";
    var icon = btn.querySelector(".provider-card-icon");
    return icon ? icon.innerHTML : "";
  }

  /** One line describing the account's state — its sync status, and how much mail it holds. */
  function accountStatusLine(account) {
    var parts = [];

    if (account.sync) {
      var status = account.sync.status;
      var when = timeAgoShort(account.sync.lastSyncedAt);
      if (status === "auth_required")      parts.push('<span class="status-dot auth_required"></span> Sign-in expired');
      else if (status === "error")         parts.push('<span class="status-dot error"></span> Connection failed');
      else if (status === "ok" && when)    parts.push('<span class="status-dot ok"></span> Synced ' + escHtml(when));
      else if (status === "ok")            parts.push('<span class="status-dot ok"></span> Connected');
      else                                 parts.push('<span class="status-dot unknown"></span> Not synced yet');
    } else {
      parts.push('<span class="status-dot unknown"></span> Local mailbox');
    }

    if (account.mailCount > 0) {
      parts.push(escHtml(account.mailCount.toLocaleString() + " email" + (account.mailCount === 1 ? "" : "s")));
    } else if (account.scanned === false && account.mailProvider === "imap") {
      parts.push("Never scanned");
    }

    return parts.join(" &middot; ");
  }

  function buildExistingAccountCard(account, isLastUsed) {
    var card = document.createElement("button");
    card.type = "button";
    card.className = "provider-card account-list-card";

    card.innerHTML =
      '<div class="provider-card-icon">' + providerIconHtml(account) + '</div>' +
      '<div class="provider-card-text">' +
        '<div class="provider-card-name">' +
          '<span class="account-list-card-name">' + escHtml(displayText(account.name)) + '</span>' +
          (isLastUsed ? '<span class="account-list-card-lastused">Last used</span>' : '') +
        '</div>' +
        '<div class="provider-card-desc account-list-card-status">' + accountStatusLine(account) + '</div>' +
      '</div>';

    card.addEventListener("click", function () { continueWithAccount(account); });
    return card;
  }

  /** "2 min ago" for a SQLite UTC timestamp ("YYYY-MM-DD HH:MM:SS"), null when unusable. */
  function timeAgoShort(iso) {
    if (!iso) return null;
    var then = new Date(String(iso).replace(" ", "T") + (String(iso).includes("Z") ? "" : "Z")).getTime();
    if (isNaN(then)) return null;
    var mins = Math.max(0, Math.round((Date.now() - then) / 60000));
    if (mins < 1) return "just now";
    if (mins < 60) return mins + " min ago";
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + (hrs === 1 ? " hr ago" : " hrs ago");
    var days = Math.round(hrs / 24);
    return days + (days === 1 ? " day ago" : " days ago");
  }

  /**
   * Continue with an account from the "Your accounts" list.
   *
   * An account that still holds mail resumes straight into the app — the same hand-off
   * the account switcher uses. One with no mail (the account the user just reset, or one
   * that was connected but never scanned) goes to the folder step so it can be scanned.
   */
  function continueWithAccount(account) {
    if (!account.scanned) {
      showFolderStep(account.mailProvider, account.id, account.name);
      return;
    }
    if (!window.inboxpie || !window.inboxpie.getAccountResumeState) {
      showFolderStep(account.mailProvider, account.id, account.name);
      return;
    }

    window.inboxpie.getAccountResumeState(account.id).then(function (state) {
      if (!state || !state.folderSelections || !state.folderSelections.length) {
        showFolderStep(account.mailProvider, account.id, account.name);
        return;
      }
      // The dashboard has to be armed for THIS account before the scan fires — it owns
      // the folder selection, and without it startScan() looks the folders up for every
      // account (and gives up when one of them has an expired sign-in). See
      // window.inboxpiePrepareScan in dashboard.js.
      if (!window.inboxpiePrepareScan) {
        console.warn("[accounts] window.inboxpiePrepareScan unavailable — falling back to the folder step");
        showFolderStep(account.mailProvider, account.id, account.name);
        return;
      }
      window.inboxpiePrepareScan({
        providerId: state.providerId,
        accountId: state.accountId,
        folderSelections: state.folderSelections,
      }).then(function () {
        localStorage.setItem(PROVIDER_KEY, state.providerId);
        localStorage.setItem(ACCOUNT_KEY, state.accountId);
        transitionToAppAndScan();
      }).catch(function (err) {
        console.error("[accounts] could not prepare the scan:", err);
        showFolderStep(account.mailProvider, account.id, account.name);
      });
    }).catch(function (err) {
      console.error("[accounts] could not resume the account:", err);
      showFolderStep(account.mailProvider, account.id, account.name);
    });
  }

  // ── IMAP setup flow ─────────────────────────────────────────────────────────
  //
  // Google, Microsoft and Custom IMAP each have their own row on the provider screen —
  // no intermediate "pick a provider" grid. Clicking one goes straight to that
  // provider's instructions → credentials → test. On success this hands off to the
  // EXISTING showAccountStep("imap") / folder step — IMAP is just another provider to
  // those two screens, which already dispatch generically by providerId.

  var IMAP_PANELS = ["imapInstructionsPanel", "imapCredsPanel", "imapTestingPanel", "imapMsDeviceCodePanel"];
  var imapPresetCache = null;      // all presets, fetched once and reused by every entry button
  var imapMsOAuthConfigured = null; // null = not checked yet, else boolean, cached for the session

  function showImapPanel(id) {
    IMAP_PANELS.forEach(function (name) {
      var el = document.getElementById(name);
      if (el) el.style.display = name === id ? "" : "none";
    });
  }

  function imapPresets() {
    if (imapPresetCache) return Promise.resolve(imapPresetCache);
    return window.inboxpie.invoke({ action: "imapListPresets" }).then(function (presets) {
      imapPresetCache = presets || [];
      return imapPresetCache;
    });
  }

  function enterImapStep() {
    showStep("imapStep");
    var title = document.getElementById("accountPickerTitle");
    var sub   = document.getElementById("accountPickerSub");
    if (title) title.textContent = "Connect your email";
    if (sub)   sub.textContent = "Choose your provider";
  }

  /** Wires one provider-step button straight to a specific preset's instructions panel. */
  function wireImapEntryButton(buttonId, presetId) {
    var btn = document.getElementById(buttonId);
    if (!btn || btn.dataset.wired) return;
    btn.dataset.wired = "1";
    btn.addEventListener("click", function () {
      imapPresets().then(function (presets) {
        var preset = presets.find(function (p) { return p.id === presetId; });
        if (!preset) return;
        enterImapStep();
        showImapInstructions(preset);
      });
    });
  }

  /**
   * The Microsoft card branches on whether OAuth is set up (shared/constants.ts):
   * configured → sign in with Microsoft directly, no password ever asked for;
   * not configured → same password/app-password flow as every other preset, whose
   * instructions already explain that this only works for a personal account.
   */
  function wireImapMicrosoftButton() {
    var btn = document.getElementById("imapMicrosoftBtn");
    if (!btn || btn.dataset.wired) return;
    btn.dataset.wired = "1";
    btn.addEventListener("click", function () {
      checkImapMsOAuthConfigured().then(function (configured) {
        if (configured) {
          enterImapStep();
          startImapMsDeviceCodeSignIn();
          return;
        }
        imapPresets().then(function (presets) {
          var preset = presets.find(function (p) { return p.id === "outlook"; });
          if (!preset) return;
          enterImapStep();
          showImapInstructions(preset);
        });
      });
    });
  }

  function checkImapMsOAuthConfigured() {
    if (imapMsOAuthConfigured !== null) return Promise.resolve(imapMsOAuthConfigured);
    return window.inboxpie.invoke({ action: "imapMsOAuthStatus" }).then(function (r) {
      imapMsOAuthConfigured = !!(r && r.configured);
      return imapMsOAuthConfigured;
    }).catch(function () { return false; });
  }

  function showImapInstructions(preset) {
    showImapPanel("imapInstructionsPanel");

    var titleEl = document.getElementById("imapInstructionsTitle");
    if (titleEl) titleEl.textContent = preset.name;

    var list = document.getElementById("imapInstructionsList");
    if (list) {
      list.innerHTML = (preset.instructions || []).map(function (step) {
        return "<li>" + escHtml(step) + "</li>";
      }).join("");
    }

    var link = document.getElementById("imapAppPasswordLink");
    if (link) {
      if (preset.appPasswordUrl) {
        link.href = preset.appPasswordUrl;
        link.style.display = "";
      } else {
        link.style.display = "none";
      }
    }

    var backBtn = document.getElementById("imapBackToInstructionsProviders");
    if (backBtn && !backBtn.dataset.wired) {
      backBtn.dataset.wired = "1";
      backBtn.addEventListener("click", function () {
        showStep("providerStep");
        initProviderStep();
      });
    }

    var nextBtn = document.getElementById("imapInstructionsNext");
    if (nextBtn) nextBtn.onclick = function () { showImapCreds(preset); };
  }

  function showImapCreds(preset) {
    showImapPanel("imapCredsPanel");

    var titleEl = document.getElementById("imapCredsTitle");
    if (titleEl) titleEl.textContent = preset.name;

    var customFields = document.getElementById("imapCustomFields");
    var hostInput    = document.getElementById("imapHostInput");
    var portInput    = document.getElementById("imapPortInput");
    if (customFields) customFields.style.display = preset.id === "custom" ? "" : "none";
    if (hostInput) hostInput.value = preset.id === "custom" ? "" : preset.host;
    if (portInput) portInput.value = preset.port;

    var emailInput = document.getElementById("imapEmailInput");
    var pwInput     = document.getElementById("imapPasswordInput");
    var errorBox    = document.getElementById("imapCredsError");
    if (errorBox) errorBox.style.display = "none";
    if (emailInput) emailInput.value = "";
    if (pwInput) pwInput.value = "";

    var toggle = document.getElementById("imapPasswordToggle");
    if (toggle && !toggle.dataset.wired) {
      toggle.dataset.wired = "1";
      toggle.addEventListener("click", function () {
        var isPw = pwInput.type === "password";
        pwInput.type = isPw ? "text" : "password";
        toggle.title = isPw ? "Hide password" : "Show password";
      });
    }

    var backBtn = document.getElementById("imapBackToInstructions");
    if (backBtn && !backBtn.dataset.wired) {
      backBtn.dataset.wired = "1";
      backBtn.addEventListener("click", function () { showImapPanel("imapInstructionsPanel"); });
    }

    var testBtn = document.getElementById("imapTestConnectBtn");
    if (testBtn) testBtn.onclick = function () { submitImapCreds(preset); };
  }

  function submitImapCreds(preset) {
    var emailInput = document.getElementById("imapEmailInput");
    var pwInput    = document.getElementById("imapPasswordInput");
    var hostInput  = document.getElementById("imapHostInput");
    var portInput  = document.getElementById("imapPortInput");
    var errorBox   = document.getElementById("imapCredsError");

    var email    = emailInput ? emailInput.value.trim() : "";
    var password = pwInput ? pwInput.value : "";
    var host     = preset.id === "custom" ? (hostInput ? hostInput.value.trim() : "") : preset.host;
    var port     = preset.id === "custom" ? Number(portInput ? portInput.value : 993) : preset.port;

    if (errorBox) errorBox.style.display = "none";
    if (!email || !email.includes("@")) return showImapCredsError("Enter a valid email address.");
    if (!password) return showImapCredsError("Enter your password.");
    if (preset.id === "custom" && !host) return showImapCredsError("Enter the IMAP server address.");

    showImapPanel("imapTestingPanel");
    var label = document.getElementById("imapTestingLabel");
    if (label) label.textContent = "Connecting to " + preset.name + "…";

    window.inboxpie.invoke({
      action: "imapAddAccount",
      preset: preset.id,
      host: host, port: port, secure: preset.secure !== false,
      email: email, password: password, displayName: email,
    }).then(function (result) {
      if (!result || !result.success) {
        showImapCreds(preset);
        showImapCredsError((result && result.error) || "Could not connect. Check your details and try again.");
        return;
      }
      // IMAP accounts persist independently of which provider is "active" — switch to
      // it now so the account/folder steps that follow query the right provider.
      window.inboxpie.setActiveProvider("imap").catch(function () {});
      showAccountStep("imap");
    }).catch(function (err) {
      showImapCreds(preset);
      showImapCredsError((err && err.message) || "Could not connect. Check your details and try again.");
    });
  }

  function showImapCredsError(message) {
    var errorBox = document.getElementById("imapCredsError");
    if (!errorBox) return;
    errorBox.textContent = message;
    errorBox.style.display = "";
  }

  // ── Microsoft device-code sign-in ────────────────────────────────────────────

  function startImapMsDeviceCodeSignIn() {
    showImapPanel("imapMsDeviceCodePanel");

    var waiting   = document.getElementById("imapMsWaiting");
    var codeBlock = document.getElementById("imapMsCodeBlock");
    var errorBox  = document.getElementById("imapMsError");
    if (waiting)   waiting.style.display = "";
    if (codeBlock) codeBlock.style.display = "none";
    if (errorBox)  errorBox.style.display = "none";

    var backBtn = document.getElementById("imapMsBackToInstructions");
    if (backBtn) {
      backBtn.onclick = function () {
        window.inboxpie.invoke({ action: "imapMsCancelDeviceCode" }).catch(function () {});
        browser.runtime.onMessage.removeListener(onDeviceCode);
        showStep("providerStep");
      };
    }

    function onDeviceCode(msg) {
      if (!msg || msg.action !== "imapOAuthDeviceCode") return;
      if (waiting)   waiting.style.display = "none";
      if (codeBlock) codeBlock.style.display = "";
      var uriEl  = document.getElementById("imapMsVerificationUri");
      var codeEl = document.getElementById("imapMsUserCode");
      var linkEl = document.getElementById("imapMsOpenLink");
      if (uriEl)  uriEl.textContent = msg.verificationUri;
      if (codeEl) codeEl.textContent = msg.userCode;
      if (linkEl) linkEl.href = msg.verificationUri;
    }
    browser.runtime.onMessage.addListener(onDeviceCode);

    var copyBtn = document.getElementById("imapMsCopyCode");
    if (copyBtn && !copyBtn.dataset.wired) {
      copyBtn.dataset.wired = "1";
      copyBtn.addEventListener("click", function () {
        var codeEl = document.getElementById("imapMsUserCode");
        var code = codeEl ? codeEl.textContent : "";
        if (!code) return;
        navigator.clipboard.writeText(code).then(function () {
          copyBtn.textContent = "Copied";
          setTimeout(function () { copyBtn.textContent = "Copy"; }, 1500);
        }).catch(function () {});
      });
    }

    window.inboxpie.invoke({ action: "imapMsStartDeviceCode" }).then(function (result) {
      browser.runtime.onMessage.removeListener(onDeviceCode);
      if (!result || !result.success) {
        if (waiting)   waiting.style.display = "none";
        if (codeBlock) codeBlock.style.display = "none";
        if (errorBox) {
          errorBox.textContent = (result && result.error) || "Sign-in did not complete.";
          errorBox.style.display = "";
        }
        return;
      }
      window.inboxpie.setActiveProvider("imap").catch(function () {});
      showAccountStep("imap");
    }).catch(function (err) {
      browser.runtime.onMessage.removeListener(onDeviceCode);
      if (waiting)   waiting.style.display = "none";
      if (codeBlock) codeBlock.style.display = "none";
      if (errorBox) {
        errorBox.textContent = (err && err.message) || "Sign-in did not complete.";
        errorBox.style.display = "";
      }
    });
  }

  // Narrow, purpose-built bridge so the Accounts view (accounts.js) can jump straight
  // back to the provider picker from inside the app shell. showScreen/initProviderStep
  // are private to this IIFE and were never exposed on window — unlike the
  // dashboard.js Home button, which calls bare `showScreen`/`initProviderStep`
  // expecting them to be global and silently does nothing, this bridge is the one
  // window hook meant to work. Lands on providerStep (Google/Microsoft/Custom IMAP
  // are rows there now, not a separate screen) rather than one specific preset.
  //
  // "add" mode: the user asked for a NEW account, so the screen shows the provider
  // cards alone. The account list belongs to the "choose" path (a reset lands there).
  window.inboxpieOpenImapSetup = function () {
    showScreen("accountScreen");
    showStep("providerStep");
    initProviderStep("add");
  };

  // ── Step 2: Account selection ──────────────────────────────────────────────

  // State shared between step 2 and step 3
  var activeProviderId  = null;
  var activeAccountId   = null;  // UUID or "all"
  var activeAccountName = null;  // resolved display name

  var IMAP_BADGE =
    '<svg class="account-step-provider-icon" viewBox="0 0 20 20" aria-hidden="true">' +
      '<defs><linearGradient id="imapGrad2" x1="0%" y1="0%" x2="0%" y2="100%">' +
        '<stop offset="0%" style="stop-color:#3f3f46"/>' +
        '<stop offset="100%" style="stop-color:#111111"/>' +
      '</linearGradient></defs>' +
      '<rect width="20" height="20" rx="4" fill="url(#imapGrad2)"/>' +
      '<rect x="3" y="6" width="14" height="9" rx="1" fill="white" opacity="0.95"/>' +
      '<path d="M3 7.5 L10 12 L17 7.5" fill="none" stroke="url(#imapGrad2)" stroke-width="1.2" stroke-linecap="round"/>' +
    '</svg>';

  function showAccountStep(providerId) {
    activeProviderId = providerId;
    localStorage.setItem(PROVIDER_KEY, providerId);

    showStep("accountStep");

    var badge = document.getElementById("accountStepProviderBadge");
    if (badge) badge.innerHTML = IMAP_BADGE;

    var title = document.getElementById("accountPickerTitle");
    var sub   = document.getElementById("accountPickerSub");
    if (title) title.textContent = "Select account";
    if (sub) sub.textContent = "Choose which connected account to analyze";

    initAccountStep(providerId);

    // Back from accounts → providers
    var backBtn = document.getElementById("backToProviders");
    if (backBtn && !backBtn.dataset.wired) {
      backBtn.dataset.wired = "1";
      backBtn.addEventListener("click", function () {
        showStep("providerStep");
        // Re-render rather than just swapping the step: the provider screen also carries
        // the "Your accounts" list, and the heading depends on whether it is showing.
        initProviderStep();
      });
    }
  }

  // ── Email masking helpers ──────────────────────────────────────────────────

  var maskingEnabled = true;

  function maskDomain(domain) {
    var parts = domain.split(".");
    if (parts.length <= 2) {
      return parts[0].length <= 3 ? domain : parts[0].charAt(0) + "***." + parts.slice(1).join(".");
    }
    return "***." + parts.slice(-2).join(".");
  }

  function maskEmail(email) {
    if (!email || !email.includes("@")) return email;
    var at     = email.indexOf("@");
    var local  = email.slice(0, at);
    var domain = email.slice(at + 1);
    return (local.length <= 1 ? local + "***" : local.charAt(0) + "***") + "@" + maskDomain(domain);
  }

  function maskText(text) {
    return text.replace(
      /([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g,
      function (_, local, domain) { return maskEmail(local + "@" + domain); }
    );
  }

  function displayText(raw) { return maskingEnabled ? maskText(raw) : raw; }

  // ── initAccountStep ────────────────────────────────────────────────────────

  var accountStepLoaded = false;
  var accountStepProvider = null;   // which provider was last loaded
  var loadedAccounts    = [];

  function initAccountStep(providerId) {
    var cardList    = document.getElementById("accountCardList");
    var continueBtn = document.getElementById("accountContinueBtn");
    var maskToggle  = document.getElementById("accountMaskToggle");
    var maskIconOff = document.getElementById("maskIconOff");
    var maskIconOn  = document.getElementById("maskIconOn");

    if (!cardList || !continueBtn) return;

    // Reset state when switching providers so the new provider's accounts load fresh
    if (accountStepProvider !== providerId) {
      accountStepLoaded = false;
      accountStepProvider = providerId;
      loadedAccounts = [];
      continueBtn.disabled = true;
    }

    activeAccountId = localStorage.getItem(ACCOUNT_KEY) || "all";

    // Mask toggle (wire once)
    if (maskToggle && !maskToggle.dataset.wired) {
      maskToggle.dataset.wired = "1";
      maskToggle.addEventListener("click", function () {
        maskingEnabled = !maskingEnabled;
        maskToggle.title = maskingEnabled
          ? "Emails masked. Click to reveal." : "Emails visible. Click to mask.";
        if (maskIconOff) maskIconOff.style.display = maskingEnabled ? "" : "none";
        if (maskIconOn)  maskIconOn.style.display  = maskingEnabled ? "none" : "";
        maskToggle.classList.toggle("account-mask-btn-active", !maskingEnabled);
        renderAccountCards();
      });
    }

    // Load accounts once per provider per session
    if (!accountStepLoaded) {
      accountStepLoaded = true;
      cardList.innerHTML = '<div class="account-loading"><svg class="account-loading-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>Loading accounts…</div>';

      window.inboxpie.getAccountsForProvider(providerId).then(function (accounts) {
        loadedAccounts = accounts || [];
        console.log("[InboxPie] accounts received from provider:", providerId, JSON.stringify(accounts));
        syncAccountSelect(loadedAccounts);
        renderAccountCards();
      }).catch(function (err) {
        var errMsg = err && err.message ? err.message : String(err);
        cardList.innerHTML = '<div class="account-error">Could not load accounts: ' + escHtml(errMsg) + '</div>';
      });
    } else {
      renderAccountCards();
    }

    // Continue → folder step — always re-bind so provider switches work correctly
    continueBtn.onclick = function () {
      if (!activeAccountId) return;
      var name = activeAccountId === "all"
        ? "All Accounts"
        : (loadedAccounts.find(function (a) { return a.id === activeAccountId; }) || {}).name || activeAccountId;
      activeAccountName = name;
      showFolderStep(providerId, activeAccountId, activeAccountName);
    };

    function renderAccountCards() {
      if (loadedAccounts.length === 0) {
        var emptyMsg = "No connected accounts yet. Go back and connect an email account first.";
        cardList.innerHTML = '<div class="account-error">' + emptyMsg + '</div>';
        return;
      }
      cardList.innerHTML = "";
      cardList.appendChild(buildAllCard(loadedAccounts));
      loadedAccounts.forEach(function (account) {
        cardList.appendChild(buildAccountCard(account));
      });
      continueBtn.disabled = false;
    }

    function buildAllCard(accounts) {
      var isSelected = activeAccountId === "all";
      var card = document.createElement("div");
      card.className = "account-card" + (isSelected ? " account-card-active" : "");

      var subtitle = accounts.map(function (a) { return displayText(a.name); }).join(" · ") || "All detected accounts";

      card.innerHTML =
        '<div class="account-card-main">' +
          '<div class="account-card-icon account-card-icon-all" aria-hidden="true">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h18M3 12h18M3 17h12"/></svg>' +
          '</div>' +
          '<div class="account-card-info">' +
            '<span class="account-card-name">All Accounts</span>' +
            '<span class="account-card-sub">' + subtitle + '</span>' +
          '</div>' +
          (isSelected ? '<span class="account-card-check">&#10003;</span>' : "") +
        '</div>';

      card.addEventListener("click", function () {
        activeAccountId = "all";
        localStorage.setItem(ACCOUNT_KEY, "all");
        syncAccountSelectValue("all");
        renderAccountCards();
        continueBtn.disabled = false;
      });
      return card;
    }

    function buildAccountCard(account) {
      var isSelected  = activeAccountId === account.id;
      var displayName = displayText(account.name);
      var typeLabel   = (account.type || "").toUpperCase();

      var card = document.createElement("div");
      card.className = "account-card" + (isSelected ? " account-card-active" : "");

      card.innerHTML =
        '<div class="account-card-main">' +
          '<div class="account-card-icon" aria-hidden="true">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9l9 6 9-6"/></svg>' +
          '</div>' +
          '<div class="account-card-info">' +
            '<span class="account-card-name">' + escHtml(displayName) + '</span>' +
            (typeLabel ? '<span class="account-card-type">' + escHtml(typeLabel) + '</span>' : "") +
          '</div>' +
          (isSelected ? '<span class="account-card-check">&#10003;</span>' : "") +
        '</div>';

      card.addEventListener("click", function () {
        activeAccountId = account.id;
        localStorage.setItem(ACCOUNT_KEY, account.id);
        syncAccountSelectValue(account.id);
        renderAccountCards();
        continueBtn.disabled = false;
      });
      return card;
    }
  }

  // ── Step 3: Folder selection ───────────────────────────────────────────────

  // selectedFolderPaths: Set of folder path strings for the active account
  var selectedFolderPaths = new Set();

  function showFolderStep(providerId, accountId, accountName) {
    showStep("folderStep");

    // Expand to full viewport for the folder step
    var acctScreen = document.getElementById("accountScreen");
    if (acctScreen) acctScreen.classList.add("folder-step-active");

    var title = document.getElementById("accountPickerTitle");
    var sub   = document.getElementById("accountPickerSub");
    if (title) title.textContent = "Select folders";
    if (sub)   sub.textContent   = "Choose which folders to include in the scan";

    // Account breadcrumb chip
    var chip = document.getElementById("folderStepAccountChip");
    if (chip) chip.textContent = displayText(accountName || accountId);

    // Back → account step — always re-bind so the correct providerId is captured
    var backBtn = document.getElementById("backToAccounts");
    if (backBtn) {
      backBtn.onclick = function () {
        var acctScreen = document.getElementById("accountScreen");
        if (acctScreen) acctScreen.classList.remove("folder-step-active");
        showAccountStep(providerId);
      };
    }

    initFolderStep(providerId, accountId);
  }

  function initFolderStep(providerId, accountId) {
    var list      = document.getElementById("folderCheckList");
    var scanBtn   = document.getElementById("startScanBtn");
    var scanLabel = document.getElementById("startScanLabel");
    var allBtn    = document.getElementById("wizardFolderSelectAll");
    var inboxBtn  = document.getElementById("wizardFolderSelectInbox");
    var noneBtn   = document.getElementById("wizardFolderSelectNone");

    if (!list || !scanBtn) return;

    selectedFolderPaths = new Set();
    var _folderChart   = null;
    var _folderNodes   = [];
    var _folderNodeIdx = {};
    var _allFolders    = [];
    list.innerHTML = '<div class="account-loading"><svg class="account-loading-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>Loading folders…</div>';
    scanBtn.disabled = true;

    // Reset button handlers fresh on every call so provider switches work correctly
    if (allBtn)   allBtn.onclick   = null;
    if (inboxBtn) inboxBtn.onclick = null;
    if (noneBtn)  noneBtn.onclick  = null;
    scanBtn.onclick = null;

    var acctIdForApi = accountId === "all" ? null : accountId;

    Promise.all([
      window.inboxpie.getFoldersForAccount(providerId, acctIdForApi),
    ]).then(function (results) {
      var folders     = results[0];
      if (!folders || folders.length === 0) {
        list.innerHTML = '<div class="account-empty">No folders found.</div>';
        return;
      }

      // Default selection: all of the mail, like the sync itself (imap/fetch.ts foldersToSync) — not Trash, Spam or Drafts
      folders.forEach(function (f) {
        if (f.type !== "trash" && f.type !== "junk" && f.type !== "drafts") selectedFolderPaths.add(f.path);
      });

      renderFolderGraph(folders);
      updateScanBtn(folders);
      scanBtn.disabled = false;

      // Quick-select buttons — use onclick so they're always fresh for the current folders
      if (allBtn) allBtn.onclick = function () {
        folders.forEach(function (f) { selectedFolderPaths.add(f.path); });
        renderFolderGraph(folders);
        updateScanBtn(folders);
      };
      if (inboxBtn) inboxBtn.onclick = function () {
        selectedFolderPaths = new Set();
        folders.forEach(function (f) {
          if (f.type === "inbox") selectedFolderPaths.add(f.path);
        });
        renderFolderGraph(folders);
        updateScanBtn(folders);
      };
      if (noneBtn) noneBtn.onclick = function () {
        selectedFolderPaths = new Set();
        renderFolderGraph(folders);
        updateScanBtn(folders);
      };

      // Start Scan — re-bound every time so it captures the current provider + folders
      scanBtn.onclick = function () {
        if (selectedFolderPaths.size === 0) return;

        var folderSelections = Array.from(selectedFolderPaths).map(function (p) {
          var folder = folders.find(function (f) { return f.path === p; });
          return { accountId: folder ? folder.accountId : activeAccountId, path: p };
        });
        // Syncs read every folder by default — what the user unticked here stays out of InboxPie (per account).
        var unticked = {};
        folders.forEach(function (f) {
          if (selectedFolderPaths.has(f.path) || f.type === "trash" || f.type === "junk" || f.type === "drafts") return;
          var acct = f.accountId || activeAccountId;
          (unticked[acct] = unticked[acct] || []).push(f.path);
        });
        folders.forEach(function (f) { var a = f.accountId || activeAccountId; if (!unticked[a]) unticked[a] = []; });
        Object.keys(unticked).forEach(function (acct) {
          if (acct && acct !== "all" && browser && browser.runtime) browser.runtime.sendMessage({ action: 'setExcludedFolders', accountId: acct, paths: unticked[acct] }).catch(function () {});
        });

        // The dashboard has to be armed for this account before the scan fires — it owns
        // the folder selection, and without it startScan() looks the folders up for
        // every account (and gives up when one of them has an expired sign-in). See
        // window.inboxpiePrepareScan in dashboard.js.
        if (!window.inboxpiePrepareScan) {
          console.warn("[setup] window.inboxpiePrepareScan unavailable — scanning without arming the dashboard");
          transitionToAppAndScan();
          return;
        }
        window.inboxpiePrepareScan({
          providerId: providerId,
          accountId: accountId === "all" ? null : accountId,
          folderSelections: folderSelections,
        }).then(function () {
          // Only a single specific account becomes "the active account" to resume into
          // next launch — scanning "All Accounts" mixes mail from several, so there is
          // no one account id to remember.
          localStorage.setItem(PROVIDER_KEY, providerId);
          if (accountId !== "all") localStorage.setItem(ACCOUNT_KEY, accountId);
          transitionToAppAndScan();
        }).catch(function (err) {
          console.error("[setup] could not prepare the scan:", err);
        });
      };

    }).catch(function (err) {
      list.innerHTML = '<div class="account-error">Could not load folders: ' + escHtml(String(err && err.message ? err.message : err)) + '</div>';
    });

    function getFolderNodeColor(f) {
      var sys = { inbox:'#3b82f6', sent:'#14b8a6', archives:'#8b5cf6',
                  drafts:'#f59e0b', trash:'#ef4444', junk:'#64748b' };
      if (sys[f.type]) return sys[f.type];
      var palette = ['#a5b4fc','#7dd3fc','#5eead4','#86efac','#fde68a',
                     '#fdba74','#fca5a5','#f9a8d4','#e879f9','#c4b5fd',
                     '#93c5fd','#6ee7b7'];
      var h = 0;
      for (var i = 0; i < (f.name || '').length; i++) h = (h * 31 + f.name.charCodeAt(i)) >>> 0;
      return palette[h % palette.length];
    }

    // Colours come from the active app theme (see charts.js) — they used to be fixed dark-UI
    // values, which made the folder names near-white on the light theme.
    function buildFolderNodeStyle(baseColor, isSelected) {
      return window._ipChart.folderNodeStyle(baseColor, isSelected);
    }

    // Re-style the live graph (and its search pill) for the current theme.
    function applyFolderGraphTheme() {
      if (!_folderChart) return;
      _folderNodes.forEach(function(n) {
        n.itemStyle = buildFolderNodeStyle(n._baseColor, n._selected);
        n.emphasis  = window._ipChart.folderNodeEmphasis();
      });
      _folderChart.setOption({
        tooltip: window._ipChart.folderGraphTooltip(),
        series: [{ label: window._ipChart.folderGraphLabel(), data: _folderNodes }]
      });
      var searchEl = document.getElementById('folderGraphSearch');
      if (searchEl) searchEl.style.cssText = window._ipChart.folderSearchStyle();
    }

    function renderFolderGraph(allFoldersList) {
      _allFolders = allFoldersList;
      var SYS_TYPES = ['inbox','sent','drafts','archives','trash','junk'];
      var maxCount  = 1;
      allFoldersList.forEach(function(f) { if ((f.totalCount || 0) > maxCount) maxCount = f.totalCount; });

      _folderNodes   = [];
      _folderNodeIdx = {};
      allFoldersList.forEach(function(f, i) {
        var count      = f.totalCount || 0;
        var isSystem   = SYS_TYPES.indexOf(f.type) >= 0;
        var isSelected = selectedFolderPaths.has(f.path);
        var logRatio   = count > 0 ? Math.log(count + 1) / Math.log(maxCount + 1) : 0;
        var sz = isSystem ? Math.round(44 + logRatio * 46) : Math.round(28 + logRatio * 34);
        sz = Math.max(24, Math.min(90, sz));
        var color = getFolderNodeColor(f);
        _folderNodeIdx[f.path] = i;
        _folderNodes.push({
          id: String(i),
          name: f.name,
          _path: f.path,
          _count: count,
          _type: f.type,
          _baseColor: color,
          _selected: isSelected,
          symbolSize: sz,
          itemStyle: buildFolderNodeStyle(color, isSelected),
          emphasis: window._ipChart.folderNodeEmphasis(),
          blur:     { itemStyle: { opacity: 0.07 }, label: { show: false } }
        });
      });

      if (!_folderChart) {
        list.style.position = 'relative';
        list.style.padding  = '0';
        list.style.overflow = 'hidden';
        list.innerHTML =
          '<div id="folderGraphCanvas" style="position:absolute;inset:0;"></div>' +
          '<div style="position:absolute;top:10px;left:50%;transform:translateX(-50%);z-index:10;width:min(280px,60%)">' +
            '<input id="folderGraphSearch" type="text" placeholder="Search folders…" ' +
              'style="' + window._ipChart.folderSearchStyle() + '">' +
          '</div>';
        var canvas = document.getElementById('folderGraphCanvas');
        _folderChart = echarts.init(canvas, null, { renderer: 'canvas' });
        new ResizeObserver(function() { if (_folderChart) _folderChart.resize(); }).observe(canvas);

        var _searchEl = document.getElementById('folderGraphSearch');
        if (_searchEl) {
          _searchEl.addEventListener('input', function() {
            var q = this.value.trim().toLowerCase();
            if (!q) {
              _folderChart.dispatchAction({ type: 'downplay', seriesIndex: 0 });
              return;
            }
            var matches = [];
            _folderNodes.forEach(function(n, i) {
              if (n.name.toLowerCase().indexOf(q) >= 0) matches.push(i);
            });
            _folderChart.dispatchAction({ type: 'downplay', seriesIndex: 0 });
            if (matches.length) _folderChart.dispatchAction({ type: 'highlight', seriesIndex: 0, dataIndex: matches });
          });
          // Prevent click on search input from deselecting nodes in chart
          _searchEl.addEventListener('click', function(ev) { ev.stopPropagation(); });
        }

        // The theme can change while this chart is alive (the toggle lives in the app shell).
        new MutationObserver(applyFolderGraphTheme)
          .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

        _folderChart.on('click', function(params) {
          // Click on blank canvas → clear search and restore
          if (!params || params.dataType !== 'node') {
            var s = document.getElementById('folderGraphSearch');
            if (s && s.value) { s.value = ''; _folderChart.dispatchAction({ type: 'downplay', seriesIndex: 0 }); }
            return;
          }
          var path        = params.data._path;
          var nowSelected = !selectedFolderPaths.has(path);
          if (nowSelected) selectedFolderPaths.add(path);
          else             selectedFolderPaths.delete(path);
          var idx = _folderNodeIdx[path];
          if (idx !== undefined) {
            var n       = _folderNodes[idx];
            n._selected = nowSelected;
            n.itemStyle = buildFolderNodeStyle(n._baseColor, nowSelected);
          }
          _folderChart.setOption({ series: [{ data: _folderNodes }] });
          updateScanBtn(_allFolders);
        });

        _folderChart.setOption({
          backgroundColor: 'transparent',
          tooltip: window._ipChart.folderGraphTooltip(),
          series: [{
            type: 'graph',
            layout: 'force',
            animation: true,
            animationDuration: 800,
            roam: true,
            draggable: true,
            cursor: 'pointer',
            force: { repulsion: 280, gravity: 0.18, edgeLength: 0, layoutAnimation: true, friction: 0.65 },
            label: window._ipChart.folderGraphLabel(),
            emphasis: { focus: 'self', blurScope: 'global', scale: true },
            data: _folderNodes,
            links: []
          }]
        });
      } else {
        _folderChart.setOption({ series: [{ data: _folderNodes }] });
      }
    }

    function updateScanBtn(folders) {
      var n = selectedFolderPaths.size;
      if (scanLabel) {
        scanLabel.textContent = n === 0
          ? "Select at least one folder"
          : "Scan " + n + " folder" + (n === 1 ? "" : "s");
      }
      scanBtn.disabled = n === 0;
    }
  }

  // ── Sync #accountSelect so dashboard.js reads the right value ─────────────

  function syncAccountSelect(accounts) {
    var sel = document.getElementById("accountSelect");
    if (!sel) return;
    while (sel.options.length > 0) sel.remove(0);

    var allOpt = document.createElement("option");
    allOpt.value = "all";
    allOpt.textContent = "All Accounts";
    sel.appendChild(allOpt);

    accounts.forEach(function (account) {
      var opt = document.createElement("option");
      opt.value = account.id;
      opt.textContent = account.name + " (" + account.type + ")";
      opt.dataset.originalText = opt.textContent;
      sel.appendChild(opt);
    });

    syncAccountSelectValue(localStorage.getItem(ACCOUNT_KEY) || "all");
  }

  function syncAccountSelectValue(accountId) {
    var sel = document.getElementById("accountSelect");
    if (!sel) return;
    sel.value = accountId;
    sel.dispatchEvent(new Event("change"));
  }

  // ── Transition to app shell and trigger scan ───────────────────────────────

  function transitionToAppAndScan() {
    var accountScreen = document.getElementById("accountScreen");
    if (accountScreen) {
      accountScreen.style.opacity    = "0";
      accountScreen.style.transition = "opacity 0.3s ease";
    }
    setTimeout(function () {
      showScreen("appShell");
      setTimeout(function () {
        var scanBtn = document.getElementById("scanBtn");
        if (scanBtn && !scanBtn.disabled) scanBtn.click();
      }, 100);
    }, 320);
  }

  // ── Analytics nav visibility (watches #viewTabs signal from dashboard.js) ──

  var viewTabs = document.getElementById("viewTabs");
  if (viewTabs) {
    new MutationObserver(function () {
      var visible = viewTabs.style.display === "flex";
      var navAnalytics = document.getElementById("navAnalytics");
      if (navAnalytics) navAnalytics.style.display = visible ? "block" : "none";
      // Intelligence nav is shown by dashboard.js after scan;
      // hide it here only when viewTabs itself disappears (reset flow)
      if (!visible) {
        var navIntelligence = document.getElementById("navIntelligence");
        if (navIntelligence) navIntelligence.style.display = "none";
      }
    }).observe(viewTabs, { attributes: true, attributeFilter: ["style"] });
  }

  // ── Left-nav active state sync ─────────────────────────────────────────────

  var leftNav = document.getElementById("leftNav");
  if (leftNav) {
    new MutationObserver(function () {
      document.querySelectorAll(".left-nav .tab.nav-item").forEach(function (item) {
        item.toggleAttribute("aria-current", item.classList.contains("active"));
      });
    }).observe(leftNav, { attributes: true, attributeFilter: ["class"], subtree: true });
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

})();
