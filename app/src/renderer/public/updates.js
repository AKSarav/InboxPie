/* updates.js — "A new version is available" popup and its Settings switch.
 *
 * The main process fetches inboxpie.com/updates.json after launch and daily (src/main/updates.ts, pref `update_check`)
 * and sends { action: 'updateAvailable', version, current, notes, url, guide }. Download opens the link in the browser;
 * the user replaces the app themselves (docs/UPDATING.md). Their mail, settings and logins live in ~/.inboxpie, not in
 * the app, so they carry over.
 */
(function () {
  'use strict';

  var esc = window.escHtml;
  var send = function (m) { return browser.runtime.sendMessage(m); };
  var laterFor = null;   // the version the user put off — not shown again this session

  function show(u) {
    if (laterFor === u.version) return;
    var el = document.getElementById('updatePopup');
    if (!el) {
      el = document.createElement('div');
      el.id = 'updatePopup';
      el.className = 'newmail-popup update-popup';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.innerHTML =
      '<button type="button" class="newmail-close" data-update-later aria-label="Later">&times;</button>' +
      '<div class="newmail-head"><span class="newmail-icon" aria-hidden="true">✨</span><div>' +
        '<div class="newmail-title">InboxPie ' + esc(u.version) + ' is available</div>' +
        '<div class="newmail-text">You have ' + esc(u.current || '') + '. Your mail, settings and sign-ins stay as they are.</div>' +
        (u.notes ? '<div class="update-notes">' + esc(u.notes) + '</div>' : '') +
      '</div></div>' +
      '<div class="update-actions">' +
        '<button type="button" class="btn btn-primary" data-update-download>Download</button>' +
        (u.guide ? '<button type="button" class="btn btn-secondary" data-update-guide>How to update</button>' : '') +
      '</div>';
    el._update = u;
  }

  document.addEventListener('click', function (e) {
    var pop = e.target.closest && e.target.closest('#updatePopup');
    if (!pop || !pop._update) return;
    var u = pop._update;
    // window.open goes to the browser (main process: https links only), never into the app's window
    if (e.target.closest('[data-update-download]')) { window.open(u.url, '_blank'); return; }
    if (e.target.closest('[data-update-guide]')) { window.open(u.guide, '_blank'); return; }
    if (e.target.closest('[data-update-later]')) { laterFor = u.version; pop.remove(); }
  });

  if (window.browser && browser.runtime && browser.runtime.onMessage) {
    browser.runtime.onMessage.addListener(function (msg) {
      if (msg && msg.action === 'updateAvailable' && msg.version && msg.url) show(msg);
    });
  }

  // ── Settings switch (on by default) ─────────────────────────────────────────
  var on = true;
  send({ action: 'getPreference', key: 'update_check', defaultVal: 'on' }).then(function (r) { on = !(r && r.value === 'off'); }).catch(function () {});

  window._ip = window._ip || {};
  window._ip.updatesSettingsCard = function () {
    return '<div class="ais-card"><div class="ais-card-header" style="align-items:center"><span class="ais-card-icon">✨</span><div>' +
      '<div class="ais-card-name">Check for updates</div>' +
      '<div class="ais-card-sub">Once a day InboxPie asks inboxpie.com whether a newer version exists. Nothing about you or your mail is sent.</div></div>' +
      '<label class="ds-switch"><input type="checkbox" id="aisUpdates"' + (on ? ' checked' : '') + '><span class="ds-switch-track"></span>' +
      '<span class="ds-switch-label">' + (on ? 'On' : 'Off') + '</span></label></div></div>';
  };
  window._ip.wireUpdatesSettingsCard = function (root) {
    var sw = root.querySelector('#aisUpdates');
    if (sw) sw.addEventListener('change', function () {
      on = sw.checked;
      send({ action: 'setPreference', key: 'update_check', value: on ? 'on' : 'off' }).then(function () {
        var lbl = sw.parentNode.querySelector('.ds-switch-label'); if (lbl) lbl.textContent = on ? 'On' : 'Off';
      });
    });
  };
})();
