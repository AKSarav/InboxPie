/* deepsearch.js — Deep search: the emails the user adds so search also finds them by meaning (vectors made on this Mac
 * by a local model), plus the background download of every email's text. Marks those emails everywhere with a
 * sparkle "Deep" chip, draws the Deep search page and the Settings card, and runs the add/remove actions. The work happens in
 * the main process (agent/content-sync.ts, agent/deep-search.ts); this file only shows it and asks for changes.
 */
(function () {
  'use strict';

  var esc = window.escHtml;
  var fmt = function (n) { return Number(n || 0).toLocaleString(); };
  var send = function (msg) { return browser.runtime.sendMessage(msg); };
  var toast = function (t, kind) { if (window._ip.showToast) window._ip.showToast(t, kind ? { kind: kind } : undefined); };
  var ds = { enabled: true, queued: new Set(), indexed: new Set(), rules: { senders: [], domains: [], mailIds: [] } };
  /** The Deep search mark (sparkles), drawn — not a text glyph, which some fonts don't have. Used everywhere Deep search shows. */
  var SPARKLE = '<svg class="ds-spark" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3.5l1.8 4.7 4.7 1.8-4.7 1.8L10 16.5l-1.8-4.7L3.5 10l4.7-1.8z"/><path d="M18 14.5l.8 2 2 .7-2 .8-.8 2-.8-2-2-.8 2-.7z"/></svg>';
  window._ip.dsSparkle = SPARKLE;

  // ── State: which loaded emails are in Deep search ──────────────────────────
  function apply() {
    (window._ip.messages || []).forEach(function (m) {
      var id = String(m.id);
      m.deepSearch = ds.indexed.has(id) ? 'indexed' : ds.queued.has(id) ? 'queued' : undefined;
    });
  }
  function repaint() {
    document.body.classList.toggle('ds-off', !ds.enabled);
    if (window._ip.refreshBrowse) window._ip.refreshBrowse();
    var page = document.getElementById('deepsearchView');
    if (page && page.style.display !== 'none') render();
  }
  function refresh() {
    return send({ action: 'getDeepSearchIds' }).then(function (r) {
      if (!r) return;
      ds.enabled = r.enabled !== false;
      ds.queued = new Set(r.queued || []); ds.indexed = new Set(r.indexed || []);
      ds.rules = r.rules || ds.rules;
      apply(); repaint();
    }).catch(function () { /* no account yet */ });
  }

  /** The chip a row shows for an email in Deep search ('' otherwise, or when Deep search is off). */
  window._ip.dsChip = function (m) {
    if (!ds.enabled || !m || !m.deepSearch) return '';
    var q = m.deepSearch === 'queued';
    return '<span class="ds-chip' + (q ? ' ds-chip-queued' : '') + '" title="' +
      (q ? 'In Deep search — being prepared on this Mac' : 'In Deep search — search also finds this email by meaning') + '">' + (q ? 'Queued' : SPARKLE + 'Deep') + '</span>';
  };
  window._ip.dsOn = function () { return ds.enabled; };

  // ── Actions ─────────────────────────────────────────────────────────────────
  function change(msg, done) {
    return send(msg).then(function (r) {
      if (r && r.success === false) throw new Error(r.error || 'failed');
      if (done) toast(done);
      return refresh();
    }).catch(function (e) { toast('Couldn\'t update Deep search: ' + (e && e.message ? e.message : e), 'error'); });
  }
  window._ip.deepSearchAddMails = function (ids) {
    ids = (ids || []).map(String);
    if (!ids.length) return Promise.resolve();
    return change({ action: 'addInclusionMails', mailIds: ids }, 'Added ' + fmt(ids.length) + ' email' + (ids.length === 1 ? '' : 's') + ' to Deep search');
  };

  /** The line under an email's header in the reading pane: is it in Deep search, and how to add or take it out. */
  window._ip.dsPaneBar = function (m) {
    if (!ds.enabled || !m) return '';
    var sender = String(m.senderEmail || '').toLowerCase(), domain = String(m.domain || '').toLowerCase();
    var bySender = ds.rules.senders.indexOf(sender) >= 0, byDomain = ds.rules.domains.indexOf(domain) >= 0;
    var single = ds.rules.mailIds.indexOf(String(m.id)) >= 0;
    var inIt = bySender || byDomain || single || !!m.deepSearch;
    var btn = function (act, label, val) { return '<button type="button" class="ds-pane-btn" data-ds-act="' + act + '" data-ds-val="' + esc(val) + '">' + label + '</button>'; };
    var open = function (cls) { return '<div class="ds-pane-bar' + cls + '" data-for="' + esc(String(m.id)) + '">'; };
    if (!inIt) {
      return open('') + btn('add-mail', '+ Add to Deep search', m.id) +
        (sender ? btn('add-sender', '+ Deep search all mail from this sender', sender) : '') + '</div>';
    }
    var why = bySender ? 'all mail from this sender' : byDomain ? 'all mail from ' + esc(domain) : 'this email';
    return open(' ds-pane-in') + (window._ip.dsChip(m) || '<span class="ds-chip">' + SPARKLE + 'Deep</span>') +
      '<span class="ds-pane-why">In Deep search: ' + why + '</span>' +
      (bySender ? btn('remove-sender', 'Remove from Deep search', sender) : byDomain ? btn('remove-domain', 'Remove from Deep search', domain) : btn('remove-mail', 'Remove from Deep search', m.id)) +
      (!bySender && !byDomain && sender ? btn('add-sender', '+ All mail from this sender', sender) : '') + '</div>';
  };

  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-ds-act]');
    if (!b) return;
    var v = b.getAttribute('data-ds-val'), act = b.getAttribute('data-ds-act');
    // The reading pane's bar redraws itself for the new state (other chips follow through refresh()).
    var after = function () {
      var paneBar = b.closest('.ds-pane-bar');
      var m = paneBar && (window._ip.messages || []).find(function (x) { return String(x.id) === paneBar.getAttribute('data-for'); });
      if (paneBar && m && paneBar.isConnected) paneBar.outerHTML = window._ip.dsPaneBar(m);
    };
    var p =
      act === 'add-mail' ? window._ip.deepSearchAddMails([v]) :
      act === 'remove-mail' ? change({ action: 'removeInclusionMails', mailIds: [v] }, 'Removed from Deep search') :
      act === 'add-sender' ? change({ action: 'addInclusionSender', sender: v }, 'Deep search now includes all mail from ' + v) :
      act === 'remove-sender' ? change({ action: 'removeInclusionSender', sender: v }, 'Removed ' + v + ' from Deep search') :
      act === 'add-domain' ? change({ action: 'addInclusionDomain', domain: v }, 'Deep search now includes all mail from ' + v) :
      act === 'remove-domain' ? change({ action: 'removeInclusionDomain', domain: v }, 'Removed ' + v + ' from Deep search') :
      act === 'clear-singles' ? change({ action: 'removeInclusionMails', mailIds: ds.rules.mailIds.slice() }, 'Removed the single emails from Deep search') :
      null;
    if (p) p.then(after);
  });

  // ── Switch (Settings card and the Deep search page) ────────────────────────
  function switchHtml(id) {
    return '<label class="ds-switch"><input type="checkbox" id="' + id + '"' + (ds.enabled ? ' checked' : '') + '><span class="ds-switch-track"></span>' +
      '<span class="ds-switch-label">' + (ds.enabled ? 'On' : 'Off') + '</span></label>';
  }
  function wireSwitch(root, id) {
    var cb = root.querySelector('#' + id);
    if (!cb) return;
    cb.addEventListener('change', function () {
      var on = cb.checked;
      if (!on && !confirm('Turn off Deep search? Its on-device vectors are deleted. The emails you added stay listed, so turning it on again rebuilds them.')) { cb.checked = true; return; }
      send({ action: 'setVectorIndexEnabled', enabled: on }).then(function () {
        ds.enabled = on;
        toast(on ? 'Deep search is on' : 'Deep search is off — search works as before');
        return refresh();
      }).then(function () { if (window._ip.onDeepSearchSwitch) window._ip.onDeepSearchSwitch(); });
    });
  }

  /** The card the Settings page shows. */
  window._ip.dsSettingsCard = function () {
    return '<div class="ais-card ds-settings-card"><div class="ais-card-header"><span class="ais-card-icon ds-card-spark">' + SPARKLE + '</span><div>' +
      '<div class="ais-card-name">Deep search</div>' +
      '<div class="ais-card-sub">Find the emails you add by meaning, not just exact words. Runs on this Mac.</div></div>' + switchHtml('dsSettingsSwitch') + '</div>' +
      '<div class="ais-card-body"><p class="ds-note">Turning it off deletes the vectors; the emails you added stay listed. Search works without it.</p>' +
      '<button type="button" class="ais-btn ais-btn-sm" data-ds-goto>Open Deep search</button></div></div>';
  };
  window._ip.wireDsSettingsCard = function (root) {
    wireSwitch(root, 'dsSettingsSwitch');
    var go = root.querySelector('[data-ds-goto]');
    if (go) go.addEventListener('click', function () { var t = document.querySelector('.tab.nav-item[data-view="deepsearch"]'); if (t) t.click(); });
  };

  // ── The Deep search page ────────────────────────────────────────────────────
  var bar = function (part, whole) { return '<div class="ds-bar"><span style="width:' + (whole ? Math.min(100, Math.round(part / whole * 100)) : 0) + '%"></span></div>'; };
  var mb = function (b) { return b > 1048576 ? (b / 1048576).toFixed(0) + ' MB' : Math.round((b || 0) / 1024) + ' KB'; };

  function render() {
    var panel = document.getElementById('deepsearchView');
    if (!panel) return;
    send({ action: 'getIndexStatus' }).then(function (s) {
      if (!s) return;
      var c = s.content, d = s.deepSearch, r = s.rules, md = s.model;
      var modelLine = !s.enabled ? 'Off' : md.ready ? 'Ready on this Mac' + (md.rerankerReady ? '' : ' (relevance checker still loading)')
        : d.marked ? (md.downloaded ? 'Loading… ' : 'Downloading… ') + fmt(md.downloadedMB) + ' of ' + fmt(md.totalMB) + ' MB'
        : 'Downloads once (about 110 MB) when you add your first emails';
      var ruleRow = function (kind, v) {
        return '<li class="ds-rule"><span class="ds-rule-kind">' + kind + '</span><span class="ds-rule-val">' + esc(kind === 'Sender' && window._ip.displayEmail ? window._ip.displayEmail(v) : v) + '</span>' +
          '<button type="button" class="ds-pane-btn" data-ds-act="remove-' + (kind === 'Sender' ? 'sender' : 'domain') + '" data-ds-val="' + esc(v) + '">Remove</button></li>';
      };
      panel.innerHTML =
        '<div class="an-page ds-page">' +
          '<div class="an-page-header"><div><h2>Deep search</h2><p>Find the emails you add by meaning, not just exact words — "trip" finds flight and hotel mail. Runs on this Mac; nothing is sent anywhere.</p></div>' +
            switchHtml('dsPageSwitch') + '</div>' +

          '<section class="ds-card"><div class="ds-card-head"><h3>Email text on this Mac</h3>' +
            '<button type="button" class="ais-btn ais-btn-sm" id="dsPause">' + (s.paused ? 'Resume' : 'Pause') + '</button></div>' +
            '<p class="ds-big">' + fmt(c.stored) + ' <small>of ' + fmt(c.total) + ' emails</small></p>' + bar(c.stored, c.total) +
            '<p class="ds-note">' + (s.paused ? 'Paused. ' : s.busy ? 'Downloading in the background, newest first. ' : c.stored >= c.total - c.failed - (c.skipped || 0) ? 'Up to date. ' : 'Carries on with the next sync. ') +
              (c.skipped ? fmt(c.skipped) + ' automated notification emails skipped — their senders and subjects are still searchable. ' : '') +
              'Text only, never attachments · ' + mb(c.bytes) + (c.failed ? ' · ' + fmt(c.failed) + ' couldn\'t be read' : '') + '. Search reads it locally.</p></section>' +

          '<section class="ds-card ds-only"><div class="ds-card-head"><h3>Your Deep search emails</h3>' +
            (d.marked ? '<button type="button" class="ais-btn ais-btn-sm" id="dsRebuild" title="Make the vectors again">Rebuild</button>' : '') + '</div>' +
            '<p class="ds-big">' + fmt(d.indexed) + ' <small>of ' + fmt(d.marked) + ' ready</small></p>' + bar(d.indexed, d.marked) +
            '<p class="ds-note">Model: ' + esc(modelLine) + (d.marked ? ' · ' + fmt(d.withBody) + ' with their full text' : '') + '</p>' +
            (r.senders.length || r.domains.length || r.mailIds.length
              ? '<ul class="ds-rules">' + r.senders.map(function (v) { return ruleRow('Sender', v); }).join('') + r.domains.map(function (v) { return ruleRow('Domain', v); }).join('') +
                (r.mailIds.length ? '<li class="ds-rule"><span class="ds-rule-kind">Emails</span><span class="ds-rule-val">' + fmt(r.mailIds.length) + ' added one by one</span>' +
                  '<button type="button" class="ds-pane-btn" data-ds-act="clear-singles">Remove</button></li>' : '') + '</ul>'
              : '<p class="ds-empty">Nothing added yet. Add emails from Browse or the Review list, or add a sender or domain below.</p>' +
                '<button type="button" class="vb-btn vb-btn-primary" id="dsAddPriority" hidden>Add mail from your priority senders</button>') +
            '<form class="ds-add" id="dsAddForm"><input type="text" class="search-input" id="dsAddInput" placeholder="sender@example.com or example.com">' +
              '<button type="submit" class="ais-btn ais-btn-sm">Add</button></form>' +
          '</section>' +
          '<p class="ds-off-note">Deep search is off. Search works as before; turn it on to find the emails you add by meaning.</p>' +
        '</div>';

      wireSwitch(panel, 'dsPageSwitch');
      panel.querySelector('#dsPause').addEventListener('click', function () { send({ action: s.paused ? 'resumeIndexing' : 'pauseIndexing' }).then(render); });
      var rb = panel.querySelector('#dsRebuild');
      if (rb) rb.addEventListener('click', function () { send({ action: 'resetVectorIndex' }).then(function () { toast('Rebuilding Deep search'); refresh(); }); });
      panel.querySelector('#dsAddForm').addEventListener('submit', function (e) {
        e.preventDefault();
        var v = panel.querySelector('#dsAddInput').value.trim().toLowerCase().replace(/^@/, '');
        if (!v || v.indexOf('.') < 0) { toast('Type a sender address or a domain, e.g. bank.com'); return; }
        change(v.indexOf('@') >= 0 ? { action: 'addInclusionSender', sender: v } : { action: 'addInclusionDomain', domain: v }, 'Deep search now includes all mail from ' + v);
      });
      var pri = panel.querySelector('#dsAddPriority');
      if (pri) send({ action: 'getPrioritySenders' }).then(function (list) {
        if (!list || !list.length) return;
        pri.hidden = false;
        pri.textContent = 'Add mail from your ' + list.length + ' priority sender' + (list.length === 1 ? '' : 's');
        pri.addEventListener('click', function () {
          Promise.all(list.map(function (p) { return send(p.charAt(0) === '@' ? { action: 'addInclusionDomain', domain: p.slice(1) } : { action: 'addInclusionSender', sender: p }); }))
            .then(function () { toast('Added your priority senders to Deep search'); refresh(); });
        });
      }).catch(function () {});
    }).catch(function () { panel.innerHTML = '<div class="an-page"><p class="ds-empty">Add an account first.</p></div>'; });
  }
  window.renderDeepSearch = render;

  // The background job reports progress; the page and the chips follow it.
  var pending = null;
  browser.runtime.onMessage.addListener(function (ev) {
    if (!ev || ev.action !== 'indexStatusChanged') return;
    clearTimeout(pending);
    pending = setTimeout(refresh, 800);   // shortcut: coalesce bursts of chunk events; one refresh is enough
  });
  window._ip.refreshDeepSearch = refresh;
  refresh();
})();
