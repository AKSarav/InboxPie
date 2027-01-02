/* newmail.js — the New mail popup and its Settings choice.
 *
 * The main process checks each account's inbox every few minutes (ipc/handlers.ts checkNewMail, pref `new_mail_check`)
 * and sends { action: 'newMail', counts: { accountId: n } } for the account on screen (other accounts are synced in the
 * background there). The page never changes on its own: the popup says how many arrived, and its Sync button runs the normal sync.
 */
(function () {
  'use strict';

  var esc = window.escHtml;
  var send = function (m) { return browser.runtime.sendMessage(m); };
  var dismissedAt = {};   // accountId → the count the user closed; a bigger one shows again

  function plural(n) { return n.toLocaleString() + ' new email' + (n === 1 ? '' : 's'); }

  function close() { var el = document.getElementById('newMailPopup'); if (el) el.remove(); }

  function show(here) {
    var el = document.getElementById('newMailPopup');
    if (!el) {
      el = document.createElement('div');
      el.id = 'newMailPopup';
      el.className = 'newmail-popup';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.innerHTML =
      '<button type="button" class="newmail-close" aria-label="Dismiss">&times;</button>' +
      '<div class="newmail-head"><span class="newmail-icon" aria-hidden="true">📬</span><div>' +
        '<div class="newmail-title">New mail</div>' +
        '<div class="newmail-text">' + esc(plural(here)) + ' arrived since your last sync.</div></div></div>' +
      '<button type="button" class="btn btn-primary newmail-show">Sync</button>';
    el.dataset.here = String(here);
  }

  document.addEventListener('click', function (e) {
    var pop = e.target.closest && e.target.closest('#newMailPopup');
    if (!pop) return;
    var acct = window._ip && window._ip.activeAccountId;
    if (e.target.closest('.newmail-close')) { if (acct) dismissedAt[acct] = Number(pop.dataset.here || 0); close(); return; }
    if (e.target.closest('.newmail-show')) { close(); if (acct) delete dismissedAt[acct]; if (window._ip.syncNow) window._ip.syncNow(); }
  });

  if (window.browser && browser.runtime && browser.runtime.onMessage) {
    browser.runtime.onMessage.addListener(function (msg) {
      if (!msg || msg.action !== 'newMail' || !msg.counts) return;
      var acct = window._ip && window._ip.activeAccountId;
      var here = (acct && msg.counts[acct]) || 0;   // only the account on screen: others sync in the background
      if (here && dismissedAt[acct] != null && here <= dismissedAt[acct]) here = 0;   // already closed at this count
      if (here) show(here);
    });
  }
  // Another account: its popup state doesn't carry over.
  document.addEventListener('inboxpie:account-changed', close);

  // ── Settings: how often to check ────────────────────────────────────────────
  var choice = '5';
  send({ action: 'getPreference', key: 'new_mail_check', defaultVal: '5' }).then(function (r) { if (r && r.value) choice = r.value; }).catch(function () {});
  var OPTIONS = [['5', 'Every 5 minutes'], ['15', 'Every 15 minutes'], ['off', 'Only when I press Sync']];

  window._ip = window._ip || {};
  window._ip.newMailSettingsCard = function () {
    return '<div class="ais-card"><div class="ais-card-header" style="align-items:center"><span class="ais-card-icon">📬</span><div>' +
      '<div class="ais-card-name">Check for new mail</div>' +
      '<div class="ais-card-sub">InboxPie asks your mail server whether anything arrived — nothing is downloaded until you press Sync.</div></div>' +
      '<select id="aisNewMail" class="newmail-select">' + OPTIONS.map(function (o) {
        return '<option value="' + o[0] + '"' + (o[0] === choice ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') + '</select></div></div>';
  };
  window._ip.wireNewMailSettingsCard = function (root) {
    var sel = root.querySelector('#aisNewMail');
    if (sel) sel.addEventListener('change', function () {
      choice = sel.value;
      send({ action: 'setNewMailCheck', value: choice }).then(function () {
        if (window._ip.showToast) window._ip.showToast(choice === 'off' ? 'New mail arrives when you press Sync' : 'InboxPie checks for new mail every ' + choice + ' minutes');
      });
    });
  };
})();
