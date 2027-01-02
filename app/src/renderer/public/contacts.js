/* contacts.js — Contacts: every unique sender of the loaded mail as an A–Z directory, ported from the Thunderbird
 * add-on. Counts come from the same filtered mail every other view reads (folders, Unread only, Sent to), so the page
 * agrees with them. Click a sender to review their mail; the pin makes them a DailyPie priority sender.
 */
(function () {
  'use strict';

  var esc = window.escHtml;
  var ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#'.split('');
  var priority = [];   // the account's priority senders (main process), loaded when the page opens

  var email = function (e) { return window._ip.displayEmail ? window._ip.displayEmail(e) : e; };
  var domain = function (d) { return window._ip.displayDomain ? window._ip.displayDomain(d) : d; };

  function contactsData() {
    var by = {};
    (window._ip.getFilteredMessages ? window._ip.getFilteredMessages() : []).forEach(function (m) {
      var e = (m.senderEmail || '').trim();
      if (!e) return;
      var c = by[e] || (by[e] = { email: e, name: '', domain: m.domain || '', count: 0, unread: 0, firstDate: m.date, lastDate: m.date });
      c.count++;
      if (!m.read) c.unread++;
      if (!c.name && m.senderName && m.senderName.toLowerCase() !== e.toLowerCase()) c.name = m.senderName;
      if (m.date > c.lastDate) c.lastDate = m.date;
      if (m.date < c.firstDate) c.firstDate = m.date;
    });
    return Object.keys(by).map(function (k) { return by[k]; });
  }
  var label = function (c) { return (c.name && c.name.trim()) || c.email; };
  var letter = function (c) { var f = label(c).charAt(0).toUpperCase(); return /[A-Z]/.test(f) ? f : '#'; };
  var sorted = function (list) { return list.sort(function (a, b) { return label(a).localeCompare(label(b), undefined, { sensitivity: 'base' }); }); };
  var sectionId = function (l) { return 'contacts-letter-' + (l === '#' ? 'hash' : l); };
  var fmtDate = function (iso) { var d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };

  function draw() {
    var listEl = document.getElementById('contactsList'), azEl = document.getElementById('contactsAzIndex'), search = document.getElementById('contactsSearch');
    if (!listEl || !azEl || !search) return;
    var q = search.value.toLowerCase().trim();
    var all = contactsData();
    var contacts = sorted(q ? all.filter(function (c) {
      return (c.name || '').toLowerCase().indexOf(q) >= 0 || c.email.toLowerCase().indexOf(q) >= 0 || (c.domain || '').toLowerCase().indexOf(q) >= 0;
    }) : all);
    var total = window._ip.getFilteredMessages ? window._ip.getFilteredMessages().length : 0;
    document.getElementById('contactsSummaryLabel').textContent =
      contacts.length.toLocaleString() + ' unique contact' + (contacts.length === 1 ? '' : 's') + ' from ' + total.toLocaleString() + ' email' + (total === 1 ? '' : 's') + '.';

    var groups = {};
    contacts.forEach(function (c) { (groups[letter(c)] = groups[letter(c)] || []).push(c); });
    var pinned = new Set(priority);
    listEl.innerHTML = contacts.length ? ALPHABET.filter(function (l) { return groups[l]; }).map(function (l) {
      return '<div class="contacts-section" id="' + sectionId(l) + '"><div class="contacts-section-header">' + l + '</div>' +
        groups[l].map(function (c) {
          var name = c.name ? c.name : email(c.email);
          var on = pinned.has(c.email.toLowerCase());
          return '<div class="contact-row" data-contact="' + esc(c.email) + '" title="Review this sender\'s ' + c.count + ' email' + (c.count === 1 ? '' : 's') + '">' +
            '<div class="contact-avatar" aria-hidden="true">' + esc((name || '?').trim().charAt(0).toUpperCase() || '?') + '</div>' +
            '<div class="contact-main"><div class="contact-name">' + esc(name) + '</div><div class="contact-email">' + esc(email(c.email)) + '</div></div>' +
            '<div class="contact-domain">' + esc(domain(c.domain) || '') + '</div>' +
            '<div class="contact-count">' + c.count.toLocaleString() + ' email' + (c.count === 1 ? '' : 's') + (c.unread ? ' · ' + c.unread.toLocaleString() + ' unread' : '') + '</div>' +
            '<div class="contact-last">' + esc(fmtDate(c.lastDate)) + '</div>' +
            '<button type="button" class="contact-priority' + (on ? ' active' : '') + '" data-priority-email="' + esc(c.email) + '" title="' +
              (on ? 'Pinned as a priority sender — click to unpin' : 'Pin as a priority sender (shown first in DailyPie)') + '" aria-label="Toggle priority sender">' +
              '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z"/><path d="M12 14v7"/></svg></button>' +
          '</div>';
        }).join('') + '</div>';
    }).join('') : '<div class="selection-empty">' + (all.length ? 'No contacts match your search.' : 'No mail loaded yet.') + '</div>';

    azEl.innerHTML = ALPHABET.map(function (l) {
      return '<button type="button" class="contacts-az-btn"' + (groups[l] ? ' data-target="' + sectionId(l) + '"' : ' disabled') + '>' + l + '</button>';
    }).join('');
  }

  function exportRows() { return sorted(contactsData()); }
  function exportCsv() {
    var cell = window._ip.csvCell;
    var rows = exportRows().map(function (c) { return [c.name || '', c.email, c.domain, c.count, c.unread, c.firstDate, c.lastDate].map(cell).join(','); });
    window._ip.downloadFile('Name,Email,Domain,Email Count,Unread Count,First Email,Last Email\n' + rows.join('\n'), 'inboxpie-contacts.csv', 'text/csv');
  }
  function exportJson() {
    window._ip.downloadFile(JSON.stringify(exportRows().map(function (c) {
      return { name: c.name || null, email: c.email, domain: c.domain, emailCount: c.count, unreadCount: c.unread, firstEmail: c.firstDate, lastEmail: c.lastDate };
    }), null, 2), 'inboxpie-contacts.json', 'application/json');
  }

  window.renderContacts = function () {
    var panel = document.getElementById('contactsView');
    if (!panel) return;
    if (!panel._built) {
      panel._built = true;
      panel.innerHTML =
        '<div class="an-page contacts-page">' +
          '<div class="an-page-header"><div><p id="contactsSummaryLabel">Unique senders of your mail.</p></div>' +
            '<div class="contacts-actions"><span class="export-emails">Export as</span>' +
              '<button type="button" id="contactsExportCsvBtn" class="btn btn-secondary btn-small">CSV</button>' +
              '<button type="button" id="contactsExportJsonBtn" class="btn btn-secondary btn-small">JSON</button></div></div>' +
          '<div class="table-controls"><input type="text" id="contactsSearch" class="search-input" placeholder="Search name, email, domain…"></div>' +
          '<div class="contacts-layout"><div id="contactsList" class="contacts-list"></div><nav id="contactsAzIndex" class="contacts-az-index" aria-label="Jump to letter"></nav></div>' +
        '</div>';
      panel.addEventListener('input', function (e) { if (e.target.id === 'contactsSearch') draw(); });
      panel.addEventListener('click', function (e) {
        var t = e.target, el;
        if (t.closest('#contactsExportCsvBtn')) return exportCsv();
        if (t.closest('#contactsExportJsonBtn')) return exportJson();
        if ((el = t.closest('[data-target]'))) { var s = document.getElementById(el.getAttribute('data-target')); if (s) s.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
        if ((el = t.closest('[data-priority-email]'))) {
          var addr = el.getAttribute('data-priority-email').toLowerCase();
          var next = priority.indexOf(addr) >= 0 ? priority.filter(function (p) { return p !== addr; }) : priority.concat([addr]);
          browser.runtime.sendMessage({ action: 'savePrioritySenders', senders: next }).then(function (list) { priority = list || []; draw(); });
          return;
        }
        if ((el = t.closest('[data-contact]')) && window._ip.openSenderReview) window._ip.openSenderReview(el.getAttribute('data-contact'));
      });
    }
    browser.runtime.sendMessage({ action: 'getPrioritySenders' }).then(function (list) { priority = list || []; draw(); }).catch(draw);
    draw();
  };
})();
