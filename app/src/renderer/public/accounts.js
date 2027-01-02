/* accounts.js — Settings → Accounts: list, add, and remove connected IMAP accounts.
 *
 * InboxPie holds each account's own encrypted credential (src/main/security/secret-box.ts, Keychain-backed), so the
 * user needs a place to see what's connected and to remove one.
 *
 * "Add account" hands off to shell.js's IMAP setup flow via window.inboxpieOpenImapSetup
 * — the same wizard used on first run, reachable now from inside the app shell.
 */
(function () {
  'use strict';

  var esc = window.escHtml;

  function $(id) { return document.getElementById(id); }
  function send(msg) { return window.inboxpie.invoke(msg); }

  // Matches the localStorage-based privacy check already used by intelligence.js —
  // Privacy Mode is a page-wide toggle, not something this view owns its own copy of.
  function privacyOn() { return localStorage.getItem('mail-audit-privacy-mask') === 'true'; }

  function maskDomain(domain) {
    var parts = String(domain || '').split('.');
    if (parts.length <= 2) return parts[0];
    return '***.' + parts.slice(-2).join('.');
  }

  function maskEmail(email) {
    var s = String(email || '');
    var at = s.indexOf('@');
    if (at === -1) return s;
    var local = s.slice(0, at), domain = s.slice(at + 1);
    return (local.length <= 1 ? local : local[0] + '***') + '@' + maskDomain(domain);
  }

  function displayEmail(email) { return privacyOn() ? maskEmail(email) : email; }

  function timeAgo(iso) {
    if (!iso) return 'Never synced';
    var then = new Date(iso.replace(' ', 'T') + (iso.includes('Z') ? '' : 'Z')).getTime();
    if (isNaN(then)) return 'Never synced';
    var mins = Math.max(0, Math.round((Date.now() - then) / 60000));
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + ' min ago';
    var hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + ' hr' + (hrs === 1 ? '' : 's') + ' ago';
    var days = Math.round(hrs / 24);
    return days + ' day' + (days === 1 ? '' : 's') + ' ago';
  }

  // ── Re-login ────────────────────────────────────────────────────────────────
  //
  // window.inboxpieReauth({accountId, email, authType}, onDone) — opens the re-login dialog for ONE
  // account: device-code sign-in for Microsoft, a password field for everything else. Used by the
  // Accounts page ("Re-authenticate") and by the dashboard when a scan comes back with `authRequired`.
  var reauthOpen = false;

  window.inboxpieReauth = function (acct, onDone) {
    if (reauthOpen || !acct || !acct.accountId) return;
    reauthOpen = true;

    var isMs = acct.authType === 'oauth_microsoft';
    var modal = $('reauthModal');
    var goBtn = $('reauthGo'), cancelBtn = $('reauthCancel');
    var errBox = $('reauthError');
    var msBlock = $('reauthMsBlock'), pwBlock = $('reauthPwBlock');
    var pwInput = $('reauthPassword');

    $('reauthMsg').textContent = isMs
      ? 'Microsoft needs you to sign in again for ' + displayEmail(acct.email) + '. Nothing was lost — your mail is still here.'
      : displayEmail(acct.email) + ' rejected the saved password. Enter the password (or app password) again.';
    errBox.style.display = 'none';
    msBlock.style.display = 'none';
    $('reauthMsCode').style.display = 'none';
    $('reauthMsWaiting').style.display = '';
    pwBlock.style.display = isMs ? 'none' : '';
    pwInput.value = '';
    goBtn.disabled = false;
    goBtn.textContent = isMs ? 'Sign in with Microsoft' : 'Save & reconnect';
    modal.style.display = 'flex';
    if (!isMs) pwInput.focus();

    function showError(text) {
      errBox.textContent = text;
      errBox.style.display = '';
      goBtn.disabled = false;
    }

    function close() {
      reauthOpen = false;
      modal.style.display = 'none';
      goBtn.onclick = null;
      cancelBtn.onclick = null;
      pwInput.onkeydown = null;
      browser.runtime.onMessage.removeListener(onCode);
    }

    function onCode(msg) {
      if (!msg || msg.action !== 'imapOAuthDeviceCode') return;
      $('reauthMsWaiting').style.display = 'none';
      $('reauthMsCode').style.display = '';
      $('reauthMsUri').textContent = msg.verificationUri;
      $('reauthMsUserCode').textContent = msg.userCode;
      $('reauthMsLink').href = msg.verificationUri;
    }

    function finish(result) {
      if (result && result.success) {
        close();
        if (typeof onDone === 'function') onDone();
        return;
      }
      showError((result && result.error) || 'Sign-in did not complete.');
    }

    cancelBtn.onclick = function () {
      if (isMs) send({ action: 'imapMsCancelDeviceCode' }).catch(function () {});
      close();
    };

    $('reauthMsCopy').onclick = function () {
      var code = $('reauthMsUserCode').textContent;
      if (code) navigator.clipboard.writeText(code).catch(function () {});
    };

    function go() {
      errBox.style.display = 'none';
      goBtn.disabled = true;
      if (isMs) {
        msBlock.style.display = '';
        browser.runtime.onMessage.addListener(onCode);
        send({ action: 'imapMsReauth', accountId: acct.accountId }).then(finish).catch(function (e) {
          showError((e && e.message) || 'Sign-in did not complete.');
        });
      } else {
        send({ action: 'imapUpdatePassword', accountId: acct.accountId, password: pwInput.value })
          .then(finish).catch(function (e) { showError((e && e.message) || 'Could not save the password.'); });
      }
    }
    goBtn.onclick = go;
    pwInput.onkeydown = function (e) { if (e.key === 'Enter') go(); };
  };

  // ── "Sign in again" banner ───────────────────────────────────────────────────
  //
  // The main process emits `imapAuthRequired` whenever a saved login is rejected (folder list, scan, move…).
  // The app keeps working from locally stored mail meanwhile; this banner is the non-blocking way back in.
  var bannerAccounts = {};
  var syncStatus = null;      // { kind: 'working' | 'ok' | 'warn', text } — the progress line above the banner rows
  var statusTimer = null;

  function setSyncStatus(next) {
    if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
    syncStatus = next;
    // Outcomes fade on their own; "working" and "offline" stay until the next step replaces them.
    if (next && next.kind !== 'working' && next.kind !== 'offline') {
      statusTimer = setTimeout(function () { syncStatus = null; renderAuthBanner(); }, next.kind === 'warn' ? 9000 : 3500);
    }
    renderAuthBanner();
  }

  function renderAuthBanner() {
    var bar = $('authBanner');
    var ids = Object.keys(bannerAccounts);
    if (!ids.length && !syncStatus) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'authBanner';
      bar.className = 'auth-banner';
      document.body.appendChild(bar);
    }
    var statusRow = '';
    if (syncStatus) {
      var icon = syncStatus.kind === 'working'
        ? '<svg class="account-loading-spinner auth-banner-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>'
        : (syncStatus.kind === 'ok' ? '&#10003;' : '&#9888;');   // warn and offline share the warning sign
      statusRow = '<div class="auth-banner-row auth-banner-status auth-banner-' + syncStatus.kind + '">' +
        '<span class="auth-banner-icon">' + icon + '</span>' +
        '<span class="auth-banner-text">' + esc(syncStatus.text) + '</span></div>';
    }
    bar.innerHTML = statusRow + ids.map(function (id) {
      var a = bannerAccounts[id];
      return '<div class="auth-banner-row">' +
        '<span class="auth-banner-text">&#9888; Sign-in for <strong>' + esc(displayEmail(a.email)) +
        '</strong> failed &mdash; showing your saved mail. New mail can\'t be fetched until you sign in again.</span>' +
        '<button class="btn btn-small btn-primary" data-banner-reauth="' + esc(id) + '">Sign in again</button>' +
        '<button class="btn btn-small btn-secondary" data-banner-dismiss="' + esc(id) + '" aria-label="Dismiss">&times;</button>' +
      '</div>';
    }).join('');
    bar.querySelectorAll('[data-banner-reauth]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-banner-reauth');
        var a = bannerAccounts[id];
        if (!a) return;
        window.inboxpieReauth({ accountId: id, email: a.email, authType: a.authType }, function () {
          delete bannerAccounts[id];
          renderAuthBanner();
          window.dispatchEvent(new CustomEvent('inboxpie:reauthed', { detail: { accountId: id } }));
        });
      });
    });
    bar.querySelectorAll('[data-banner-dismiss]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        delete bannerAccounts[btn.getAttribute('data-banner-dismiss')];
        renderAuthBanner();
      });
    });
  }

  // No network (Wi-Fi off, or the Mac just woke): say so in the banner until it comes back.
  var OFFLINE = "You're offline — showing your saved mail. Syncing and AI questions resume when you're back online.";
  window.addEventListener('offline', function () { setSyncStatus({ kind: 'offline', text: OFFLINE }); });
  window.addEventListener('online', function () { if (syncStatus && syncStatus.kind === 'offline') setSyncStatus({ kind: 'ok', text: 'Back online.' }); });
  if (navigator.onLine === false) setSyncStatus({ kind: 'offline', text: OFFLINE });

  if (window.browser && browser.runtime && browser.runtime.onMessage) {
    browser.runtime.onMessage.addListener(function (msg) {
      if (!msg) return;
      if (msg.action === 'syncStatus') { setSyncStatus(msg.kind === 'clear' ? null : { kind: msg.kind, text: msg.text }); return; }
      if (msg.action !== 'imapAuthRequired' || !msg.accountId) return;
      bannerAccounts[msg.accountId] = { email: msg.email, authType: msg.authType };
      // The banner row says it all now — drop the "working…" line it interrupted.
      setSyncStatus(null);
    });
  }

  var state = { accounts: [], presetNames: {}, stats: {}, loading: true, error: null, pendingRemove: null };

  function presetLabel(providerId) {
    return state.presetNames[providerId] || 'Custom IMAP';
  }

  // How the last contact with this account's server went. The main process records it
  // whenever the app actually talks to the server (src/main/imap/status.ts), so it is a fact
  // about the account — not a guess — and it is what tells the user their mail will not
  // arrive until they sign in again.
  function accountStatus(a) {
    var status = a && a.syncStatus ? a.syncStatus : 'unknown';
    if (status === 'auth_required') return { kind: 'auth_required', text: 'Sign-in expired' };
    if (status === 'error') return { kind: 'error', text: 'Connection failed' };
    if (status === 'ok') return { kind: 'ok', text: 'Connected' };
    return { kind: 'unknown', text: 'Not connected yet' };
  }

  window.renderAccounts = function () {
    var panel = $('accountsView');
    if (!panel) return;
    paint(panel);
    load(panel);
  };

  function load(panel) {
    state.loading = true;
    state.error = null;
    paint(panel);

    Promise.all([
      send({ action: 'imapListAccounts' }),
      send({ action: 'imapListPresets' }).catch(function () { return []; }),
      send({ action: 'getAccountStats' }).catch(function () { return {}; }),
    ]).then(function (results) {
      state.accounts = Array.isArray(results[0]) ? results[0] : [];
      state.stats = results[2] || {};
      var presets = Array.isArray(results[1]) ? results[1] : [];
      state.presetNames = {};
      presets.forEach(function (p) { state.presetNames[p.id] = p.name; });
      state.loading = false;
      paint(panel);
    }).catch(function (err) {
      state.loading = false;
      state.error = (err && err.message) || 'Could not load accounts.';
      paint(panel);
    });
  }

  function paint(panel) {
    panel.innerHTML = [
      '<div class="ac-wrap">',
        '<div class="ac-head">',
          '<div class="ac-head-text"><h2>Accounts</h2><p>Connected email accounts, scanned over IMAP</p></div>',
          '<button class="btn btn-primary btn-small" id="acAddBtn">',
            '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>',
            'Add account',
          '</button>',
        '</div>',
        renderBody(),
      '</div>',
    ].join('');

    var addBtn = $('acAddBtn');
    if (addBtn) {
      addBtn.addEventListener('click', function () {
        if (window.inboxpieOpenImapSetup) window.inboxpieOpenImapSetup();
      });
    }

    panel.querySelectorAll('[data-remove-id]').forEach(function (btn) {
      btn.addEventListener('click', function () { onRemoveClick(panel, btn.getAttribute('data-remove-id')); });
    });
    panel.querySelectorAll('[data-reauth-id]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var a = state.accounts.find(function (x) { return x.id === btn.getAttribute('data-reauth-id'); });
        if (a) window.inboxpieReauth({ accountId: a.id, email: a.email, authType: a.authType }, function () { load(panel); });
      });
    });
    panel.querySelectorAll('[data-cancel-remove]').forEach(function (btn) {
      btn.addEventListener('click', function () { state.pendingRemove = null; paint(panel); });
    });
  }

  function renderBody() {
    if (state.loading) {
      return '<div class="account-loading ac-loading">' +
        '<svg class="account-loading-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
          '<path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>' +
        'Loading accounts&hellip;</div>';
    }
    if (state.error) {
      return '<div class="account-error">' + esc(state.error) + '</div>';
    }
    if (!state.accounts.length) {
      return '<div class="ac-empty">' +
        '<p>No connected accounts yet.</p>' +
        '<p class="ac-empty-sub">Connect Gmail, Outlook, iCloud, Yahoo, Fastmail or any IMAP server — your credentials stay in macOS Keychain and never leave this Mac.</p>' +
      '</div>';
    }
    var totals = state.accounts.reduce(function (t, a) {
      var st = state.stats[a.id] || {};
      t.emails += st.emails || 0; t.size += st.size || 0;
      return t;
    }, { emails: 0, size: 0 });
    var card = function (label, value) { return '<div class="ac-stat"><div class="ac-stat-value">' + value + '</div><div class="ac-stat-label">' + label + '</div></div>'; };
    return '<div class="ac-stats">' +
        card('Accounts', fmt(state.accounts.length)) +
        card('Emails', fmt(totals.emails)) +
        card('Mail size', fmtSize(totals.size)) +
      '</div>' +
      '<div class="ac-table-wrap"><table class="ac-table">' +
        '<thead><tr>' +
          '<th>Account</th><th class="num">Emails</th><th class="num">Unread</th><th class="num">Folders</th>' +
          '<th class="num">Size</th><th>Last sync</th><th>Status</th><th class="ac-th-actions"><span class="sr-only">Actions</span></th>' +
        '</tr></thead>' +
        '<tbody>' + state.accounts.map(renderRow).join('') + '</tbody>' +
      '</table></div>';
  }

  function fmt(n) { return Number(n || 0).toLocaleString(); }
  function fmtSize(bytes) {
    var b = Number(bytes || 0);
    if (b >= 1073741824) return (b / 1073741824).toFixed(1) + ' GB';
    if (b >= 1048576) return Math.round(b / 1048576) + ' MB';
    return Math.round(b / 1024) + ' KB';
  }

  function renderRow(a) {
    var isPending = state.pendingRemove === a.id;
    var status = accountStatus(a);
    var st = state.stats[a.id] || { emails: 0, unread: 0, folders: 0, size: 0 };
    var isCurrent = window._ip && window._ip.activeAccountId === a.id;
    var actions = isPending
      ? '<div class="ac-row-confirm">' +
          '<span>Remove this account and its emails from InboxPie?</span>' +
          '<button class="btn btn-small btn-danger" data-remove-id="' + esc(a.id) + '" data-confirm="1">Remove</button>' +
          '<button class="btn btn-small btn-secondary" data-cancel-remove="1">Cancel</button>' +
        '</div>'
      : '<div class="ac-actions">' +
          '<button class="ac-link" data-reauth-id="' + esc(a.id) + '">Re-authenticate</button>' +
          '<button class="ac-link ac-link-danger" data-remove-id="' + esc(a.id) + '">Remove</button>' +
        '</div>';
    return '<tr' + (isCurrent ? ' class="ac-current"' : '') + '>' +
      '<td><div class="ac-account">' +
        '<div class="ac-row-icon"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">' +
          '<rect x="2" y="4" width="16" height="12" rx="2"/><path d="M2.5 5.5l6.3 4.6a2 2 0 0 0 2.4 0l6.3-4.6"/></svg></div>' +
        '<div class="ac-row-text">' +
          '<div class="ac-row-email">' + esc(displayEmail(a.displayName || a.email)) + (isCurrent ? ' <span class="ac-current-pill">Current</span>' : '') + '</div>' +
          '<div class="ac-row-meta">' + esc(presetLabel(a.providerId)) + (a.authType === 'oauth_microsoft' ? ' &middot; Microsoft sign-in' : '') +
            ' &middot; ' + esc(a.host) + '</div>' +
        '</div>' +
      '</div></td>' +
      '<td class="num">' + fmt(st.emails) + '</td>' +
      '<td class="num">' + fmt(st.unread) + '</td>' +
      '<td class="num">' + fmt(st.folders) + '</td>' +
      '<td class="num">' + fmtSize(st.size) + '</td>' +
      '<td class="ac-nowrap">' + esc(timeAgo(a.lastSyncedAt)) + '</td>' +
      '<td><span class="ac-row-status ac-status-pill ' + status.kind + '">' + esc(status.text) + '</span></td>' +
      '<td class="ac-td-actions">' + actions + '</td>' +
    '</tr>';
  }

  function onRemoveClick(panel, id) {
    var btn = panel.querySelector('[data-remove-id="' + id.replace(/"/g, '') + '"][data-confirm="1"]');
    if (!btn) {
      // First click — ask for confirmation inline rather than popping a separate modal.
      state.pendingRemove = id;
      paint(panel);
      return;
    }
    // Second click — actually remove. This also deletes the credential, every mail that
    // came from this account, and its sync watermarks (src/main/db/inboxpie-db.ts
    // deleteImapAccount) — the account disappears from every analytics view too.
    state.pendingRemove = null;
    send({ action: 'imapRemoveAccount', accountId: id }).then(function () {
      load(panel);
    }).catch(function () {
      load(panel);
    });
  }
})();
