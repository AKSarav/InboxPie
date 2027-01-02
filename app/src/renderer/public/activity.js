/* activity.js — App → Activity: the audit of everything done, newest first — this account, or all accounts.
 *
 * One list merged in the main process (getActivity): user actions (trash, move, reset, folder removal — the
 * action_log table), mail scans/syncs (scan_audit, one row per folder) and past index runs (index_audit). Each row
 * names its account. Trash and move rows keep the emails they touched, so "Show emails" lists them where they are
 * now (getActionMails); a failed sync of the open account can be retried. Server-side moves can take a while to show
 * in Gmail/Outlook; this is the record of what InboxPie asked for and what the server confirmed.
 */
(function () {
  'use strict';

  var esc = window.escHtml;
  function send(msg) { return window.inboxpie.invoke(msg); }

  var LABELS = {
    trash: 'Moved to Trash', move: 'Moved to folder', 'vb-add': 'Added for indexing', 'vb-remove': 'Removed from indexing',
    tag: 'Tags', reset: 'Account reset', 'folder-remove': 'Folder removed',
    scan: 'Synced mail', index: 'Indexed', 'index-retry': 'Index retry',
  };
  var FILTERS = [
    { id: 'all', label: 'All' },
    { id: 'action', label: 'Actions' },
    { id: 'scan', label: 'Syncs' },
    { id: 'failed', label: 'Problems' },
  ];
  var filter = 'all';
  var allAccounts = false;
  var rows = [];
  var openEmails = {};   // action_id → loaded emails (or 'loading')

  // SQLite stores UTC as 'YYYY-MM-DD HH:MM:SS' — read it as UTC, show it in local time.
  function when(s) {
    if (!s) return '';
    var d = new Date(String(s).replace(' ', 'T') + 'Z');
    return isNaN(d) ? s : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  var account = function (r) { return window._ip.displayEmail ? window._ip.displayEmail(r.account) : r.account; };
  var isActive = function (r) { return r.mailbox_id === window._ip.activeAccountId; };
  var problem = function (r) { return r.status === 'failed' || r.status === 'partial'; };

  function summary(r) {
    if (r.kind === 'scan') return (r.status === 'inprogress' ? 'Syncing ' : 'Synced ') + r.summary + (r.status === 'success' ? ' — ' + Number(r.count).toLocaleString() + ' emails' : '');
    if (r.kind === 'index') {
      var folders = [];
      try { folders = JSON.parse(r.summary || '[]'); } catch (e) { folders = r.summary ? [r.summary] : []; }
      return (r.status === 'inprogress' ? 'Indexing ' : 'Indexed ' + Number(r.count).toLocaleString() + ' emails') +
        (folders.length ? ' — ' + folders.join(', ') : '');
    }
    return r.summary;
  }

  function statusChip(st) {
    var text = { success: 'Done', partial: 'Partly done', failed: 'Failed', inprogress: 'Running' }[st] || st;
    return '<span class="act-status act-' + esc(st) + '">' + esc(text) + '</span>';
  }

  function emailsHtml(id) {
    var list = openEmails[id];
    if (!list) return '';
    if (list === 'loading') return '<div class="act-emails act-muted">Loading…</div>';
    if (!list.length) return '<div class="act-emails act-muted">These emails are no longer stored in InboxPie.</div>';
    return '<div class="act-emails">' + list.map(function (m) {
      return '<div class="act-email"><span class="act-email-from">' + esc(m.senderName || (window._ip.displayEmail ? window._ip.displayEmail(m.sender) : m.sender)) + '</span>' +
        '<span class="act-email-subj">' + esc(m.subject || '(no subject)') + '</span>' +
        '<span class="act-email-folder" title="Where it is now">' + esc(m.folder) + '</span></div>';
    }).join('') + '</div>';
  }

  function actions(r) {
    var b = [];
    if (r.action_id && r.email_count) {
      b.push('<button class="btn btn-small btn-secondary" data-emails="' + r.action_id + '">' +
        (openEmails[r.action_id] ? 'Hide emails' : 'Show ' + r.email_count.toLocaleString() + ' email' + (r.email_count === 1 ? '' : 's')) + '</button>');
    }
    if (r.kind === 'scan' && problem(r) && isActive(r)) b.push('<button class="btn btn-small btn-secondary" data-retry>Retry sync</button>');
    return b.length ? '<div class="act-actions">' + b.join('') + '</div>' : '';
  }

  function shownRows() {
    return rows.filter(function (r) { return filter === 'all' || (filter === 'failed' ? problem(r) : r.kind === filter); });
  }

  function paint(panel) {
    var shown = shownRows();
    panel.innerHTML =
      '<div class="ac-wrap act-wrap">' +
        '<div class="ac-head"><div class="ac-head-text"><h2>Activity</h2>' +
          '<p>Everything done ' + (allAccounts ? 'in all your accounts' : 'in this account') + ' — moves, resets and syncs. Moves on Gmail or Outlook can take a few minutes to show there.</p></div>' +
          '<div class="act-head-btns">' +
            '<button class="act-icon-btn" id="actExport" title="Export CSV" aria-label="Export CSV"' + (shown.length ? '' : ' disabled') + '>' +
              '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3v9M6 8.5l4 4 4-4M4 15.5h12"/></svg></button>' +
            '<button class="act-icon-btn" id="actRefresh" title="Refresh" aria-label="Refresh">' +
              '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 10a6 6 0 1 1-1.8-4.3M16 3.5v3.2h-3.2"/></svg></button>' +
          '</div></div>' +
        '<div class="act-filters">' + FILTERS.map(function (f) {
          return '<button class="act-filter' + (f.id === filter ? ' active' : '') + '" data-f="' + f.id + '">' + f.label + '</button>';
        }).join('') +
          '<label class="act-scope"><input type="checkbox" id="actAll"' + (allAccounts ? ' checked' : '') + '> All accounts</label></div>' +
        (shown.length
          ? '<div class="act-list">' + shown.map(function (r, i) {
              return '<div class="act-row" data-i="' + i + '">' +
                '<div class="act-when">' + esc(when(r.at)) + '</div>' +
                '<div class="act-main"><div class="act-kind">' + esc(LABELS[r.action] || r.action) +
                  '<span class="act-account" title="Account">' + esc(account(r)) + '</span></div>' +
                  '<div class="act-text">' + esc(summary(r)) + '</div>' +
                  (r.error ? '<div class="act-error">' + esc(r.error) + '</div>' : '') +
                  actions(r) + (r.action_id ? emailsHtml(r.action_id) : '') + '</div>' +
                statusChip(r.status) +
              '</div>';
            }).join('') + '</div>'
          : '<div class="act-empty">' + (rows.length ? 'Nothing matches this filter.' : 'Nothing recorded yet.') + '</div>') +
      '</div>';
  }

  function exportCsv() {
    var cell = window._ip.csvCell;
    var lines = shownRows().map(function (r) {
      return [when(r.at), account(r), LABELS[r.action] || r.action, summary(r), r.count, r.status, r.error || ''].map(cell).join(',');
    });
    window._ip.downloadFile('When,Account,What,Details,Count,Status,Error\n' + lines.join('\n'), 'inboxpie-activity.csv', 'text/csv');
  }

  function load(panel) {
    send({ action: 'getActivity', all: allAccounts }).then(function (r) {
      rows = Array.isArray(r) ? r : [];
      paint(panel);
    }).catch(function () { rows = []; paint(panel); });
  }

  window.renderActivity = function () {
    var panel = document.getElementById('activityView');
    if (!panel) return;
    if (!panel._wired) {
      panel._wired = true;
      panel.addEventListener('change', function (e) {
        if (e.target.id === 'actAll') { allAccounts = e.target.checked; openEmails = {}; load(panel); }
      });
      panel.addEventListener('click', function (e) {
        var t = e.target, el;
        if ((el = t.closest('.act-filter'))) { filter = el.getAttribute('data-f'); paint(panel); return; }
        if (t.closest('#actRefresh')) { openEmails = {}; load(panel); return; }
        if (t.closest('#actExport')) { exportCsv(); return; }
        if (t.closest('[data-retry]') && window._ip.syncNow) { window._ip.syncNow(); return; }
        if ((el = t.closest('[data-emails]'))) {
          var id = Number(el.getAttribute('data-emails'));
          if (openEmails[id]) { delete openEmails[id]; paint(panel); return; }
          openEmails[id] = 'loading'; paint(panel);
          send({ action: 'getActionMails', actionId: id })
            .then(function (list) { openEmails[id] = Array.isArray(list) ? list : []; paint(panel); })
            .catch(function () { openEmails[id] = []; paint(panel); });
        }
      });
    }
    paint(panel);
    load(panel);
  };

  // Switching account: the single-account view follows it; another account's emails stay closed.
  document.addEventListener('inboxpie:account-changed', function () {
    rows = []; openEmails = {};
    var panel = document.getElementById('activityView');
    if (panel && panel.style.display !== 'none') window.renderActivity();
  });
})();
