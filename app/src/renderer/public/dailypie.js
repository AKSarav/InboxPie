/* dailypie.js — DailyPie (today, yesterday or a picked day at a glance) and Trends (its own tab). Ported from the Thunderbird add-on.
 *
 * Everything is counted in the main process (src/main/analytics — getDailyPie / getTrends) for the active account;
 * this file only draws it. The day's mail splits three ways, no guessing: priority senders, first-time senders and
 * all others (one row per sender). Clicking a tile or a row selects those emails and opens Review, like every other
 * view. Priority senders and "your list" are saved per account in the main process.
 */
(function () {
  'use strict';

  var esc = window.escHtml;
  var send = function (msg) { return browser.runtime.sendMessage(msg); };
  var email = function (e) { return window._ip.displayEmail ? window._ip.displayEmail(e) : e; };
  var colorFor = function (i) { return window._ip.colorFor ? window._ip.colorFor(i) : '#6366f1'; };
  var LIST_CAP = 6;

  var ICONS = {
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
    unread: '<rect x="3" y="6" width="15" height="13" rx="2"/><path d="m3 8 7.5 5L18 8"/><circle cx="19" cy="5" r="3" fill="currentColor"/>',
    userPlus: '<circle cx="9" cy="8" r="4"/><path d="M2 20c.8-3.6 3.4-5.5 7-5.5s6.2 1.9 7 5.5M19 8v6M16 11h6"/>',
    check: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m8 12 3 3 5-6"/>',
    wave: '<path d="M3 12c2-4 4-4 6 0s4 4 6 0 4-4 6 0"/>',
  };

  // page: "today" | "yesterday" | "date" (pickedDay: local midnight of a picked day); data: the last getDailyPie answer;
  // list: "your list". Trends keep their own choice.
  var dp = { page: 'today', pickedDay: null, data: null, list: [], settings: false, expanded: {}, othersOpen: {} };
  var trend = { days: 7, compare: 'period' };
  var greeting = function () { var h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };
  var fmtDay = function (ms) { return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); };

  var CAL = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
  var isoDay = function (ms) { var t = new Date(ms); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };
  function daysAgoOf() { return dp.page === 'date' ? Math.round((dayStart(Date.now(), 0) - dp.pickedDay) / 86400000) : dp.page === 'yesterday' ? 1 : 0; }

  function dayStart(now, daysAgo) { var d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime(); }
  function fmtTime(ms) {
    return ms >= dayStart(Date.now(), 0)
      ? new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
      : new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }
  function avatar(name, addr) {
    var label = (name || addr || '?').replace(/[^A-Za-z0-9 ]/g, '').trim();
    var parts = label.split(/\s+/);
    var initials = (((parts[0] || '?')[0] || '?') + (parts[1] ? parts[1][0] : '')).toUpperCase();
    var h = 0;
    for (var i = 0; i < (addr || '').length; i++) h = (h * 31 + addr.charCodeAt(i)) >>> 0;
    return '<span class="dp-avatar" style="background:' + colorFor(h) + '">' + esc(initials) + '</span>';
  }
  function senderLabel(m) { return m.senderName && m.senderName.toLowerCase() !== m.senderEmail ? m.senderName : email(m.senderEmail); }
  function tag(m) {
    if (m.addressed === 'cc') return '<span class="dp-tag" title="You were CC\'d">CC</span>';
    if (m.addressed === 'other') return '<span class="dp-tag" title="Not addressed to you: a list, BCC or an alias">Other</span>';
    return '';
  }
  function review(ids) {
    if (!window._ip.reviewIds) return;
    var r = window._ip.reviewIds(ids);
    if (r.missing && window._ip.showToast) {
      window._ip.showToast(r.selected ? r.missing + ' of these are in folders not loaded here.' : 'These emails are in folders not loaded on this page.');
    }
  }

  function messageRow(m) {
    return '<div class="dp-row' + (m.read ? '' : ' dp-unread') + '" data-dp-review="' + esc(m.id) + '" title="Review this email">' +
      avatar(m.senderName, m.senderEmail) +
      '<div class="dp-row-main">' +
        '<div class="dp-row-top"><span class="dp-sender">' + esc(senderLabel(m)) + '</span>' + tag(m) + '<span class="dp-time">' + esc(fmtTime(m.time)) + '</span></div>' +
        '<div class="dp-subject">' + esc(m.subject) + '</div>' +
      '</div>' +
      '<div class="dp-row-actions"><button type="button" class="dp-chip-btn" data-dp-add-list="' + esc(m.id) + '" title="Add to your list">+ List</button></div>' +
    '</div>';
  }

  function card(id, o) {
    var body = o.body, expanded = !!dp.expanded[id];
    var shown = expanded ? body : body.slice(0, LIST_CAP);
    var more = body.length > LIST_CAP
      ? '<button type="button" class="dp-more" data-dp-expand="' + id + '">' + (expanded ? 'Show less' : 'Show all ' + body.length.toLocaleString()) + '</button>' : '';
    return '<section class="dp-section" id="' + id + '">' +
      '<div class="dp-card-head"><div class="dp-card-title"><span class="dp-card-icon">' + o.icon + '</span><h3>' + o.title + '</h3>' +
        (o.count != null ? '<span class="dp-count">' + o.count.toLocaleString() + '</span>' : '') + '</div>' + (o.action || '') + '</div>' +
      (o.hint ? '<p class="dp-hint">' + o.hint + '</p>' : '') + (o.top || '') +
      '<div class="dp-rows">' + shown.join('') + '</div>' + more +
    '</section>';
  }
  function empty(text) { return ['<div class="dp-empty">' + text + '</div>']; }

  function listRow(item) {
    var age = Math.round((dayStart(Date.now(), 0) - dayStart(item.addedAt, 0)) / 86400000);
    return '<div class="dp-row dp-task' + (item.done ? ' dp-done' : '') + '">' +
      '<input type="checkbox" class="dp-check" data-dp-done="' + esc(item.id) + '"' + (item.done ? ' checked' : '') + ' aria-label="Mark done">' +
      '<div class="dp-row-main"' + (item.mailId ? ' data-dp-review="' + esc(item.mailId) + '" title="Review this email"' : '') + '>' +
        '<div class="dp-subject">' + esc(item.text) + '</div>' +
        '<div class="dp-meta">' + (item.sender ? esc(email(item.sender)) + ' · ' : '') + (age > 0 ? 'added ' + age + ' day' + (age === 1 ? '' : 's') + ' ago' : 'added today') + '</div>' +
      '</div>' +
      '<button type="button" class="dp-x" data-dp-remove="' + esc(item.id) + '" title="Remove" aria-label="Remove">×</button>' +
    '</div>';
  }

  function split(msgs) {
    var n = function (k) { return msgs.filter(function (m) { return m.addressed === k; }).length; };
    var to = n('to'), cc = n('cc'), other = n('other');
    return to + cc + other ? ' · ' + to + ' to you, ' + cc + ' CC\'d, ' + other + ' other' : '';
  }

  // ── Today / Yesterday ──────────────────────────────────────────────────────

  function drawDay() {
    var d = dp.data, panel = document.getElementById('dpBody');
    if (!d || !panel) return;
    var daysAgo = daysAgoOf(), picked = dp.page === 'date';
    var shortDate = fmtDay(dayStart(Date.now(), daysAgo));
    var day = picked ? shortDate : daysAgo ? 'yesterday' : 'today', onDay = picked ? 'on ' + shortDate : day;
    var s = d.stats;
    var today0 = dayStart(Date.now(), 0);
    var list = dp.list.filter(function (i) { return !i.done || (i.doneAt || 0) >= today0; }).sort(function (a, b) { return a.addedAt - b.addedAt; });
    var openList = list.filter(function (i) { return !i.done; });

    document.getElementById('dpDate').textContent = new Date(d.day.from).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: picked ? 'numeric' : undefined });
    document.getElementById('dpSummary').textContent = s.total
      ? s.total.toLocaleString() + ' email' + (s.total === 1 ? '' : 's') + ' ' + (daysAgo ? onDay : 'so far today') + ' — ' + s.unread + ' unread' + split(d.today) + '.'
      : (daysAgo ? 'No email ' + onDay + '.' : 'No email yet today. Enjoy the quiet.');

    var ids = {
      today: d.today.map(function (m) { return m.id; }),
      unread: d.today.filter(function (m) { return !m.read; }).map(function (m) { return m.id; }),
      newSenders: d.newSenders.map(function (m) { return m.id; }),
      list: openList.filter(function (i) { return i.mailId; }).map(function (i) { return i.mailId; }),
      others: d.otherGroups.reduce(function (a, g) { return a.concat(g.ids); }, []),
    };
    dp.tileIds = ids;
    var tile = function (key, icon, value, label, cls) {
      return '<button type="button" class="dp-stat ' + (cls || '') + '" data-dp-select="' + key + '" title="Select these for Review">' +
        '<span class="dp-stat-icon"><svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[icon] + '</svg></span>' +
        '<span class="dp-stat-text"><span class="dp-stat-value">' + value.toLocaleString() + '</span><span class="dp-stat-label">' + label + '</span></span></button>';
    };

    var priorityCount = d.prioritySenders.length;
    var othersBody = d.otherGroups.length ? d.otherGroups.map(function (g) {
      var many = g.count > 1, open = many && dp.othersOpen[g.senderEmail];
      var msgs = d.today.filter(function (m) { return m.senderEmail === g.senderEmail; });
      var first = msgs[0] || { subject: '', time: 0 };
      return '<div class="dp-row"' + (many ? ' data-dp-others-toggle="' + esc(g.senderEmail) + '" title="' + (open ? 'Hide' : 'Show') + ' these ' + g.count + ' emails"' : ' data-dp-review="' + esc(g.ids[0]) + '" title="Review this email"') + '>' +
        avatar(g.senderName, g.senderEmail) +
        '<div class="dp-row-main"><div class="dp-row-top"><span class="dp-sender">' + esc(email(g.senderEmail)) + '</span>' + (many ? '' : tag(first)) +
          '<span class="dp-time">' + (many ? g.count + '× ' + (open ? '▴' : '▾') : esc(fmtTime(first.time))) + '</span></div>' +
          '<div class="dp-subject">' + esc(first.subject) + '</div></div>' +
        '<div class="dp-row-actions dp-row-actions-always"><button type="button" class="dp-chip-btn" data-dp-review-ids="' + esc(g.ids.join(',')) + '" title="Review these to move or delete">Review</button></div>' +
      '</div>' + (open ? '<div class="dp-subrows">' + msgs.map(messageRow).join('') + '</div>' : '');
    }) : empty('No other mail ' + onDay + '.');

    panel.innerHTML =
      '<div class="dp-stats">' + [
        tile('today', 'mail', s.total, 'Emails ' + day, 'dp-stat-accent'),
        tile('unread', 'unread', s.unread, 'Unread'),
        tile('newSenders', 'userPlus', s.newSenders, 'New senders'),
        tile('list', 'check', openList.length, 'On your list'),
        tile('others', 'wave', s.others, 'All others', 'dp-stat-muted'),
      ].join('') + '</div>' +
      '<div class="dp-grid"><div class="dp-main">' +
        card('dpNew', { icon: '✦', title: 'New senders', count: d.newSenders.length,
          hint: 'Mail from ' + day + ' sent by addresses you\'d never received email from before.',
          body: d.newSenders.length ? d.newSenders.map(messageRow) : empty('No first-time senders ' + onDay + '.') }) +
        card('dpPriority', { icon: '★', title: 'Priority senders', count: d.priority.length,
          hint: priorityCount ? 'Unread, or received ' + onDay + ', from your priority list.' : '',
          action: '<button type="button" class="dp-link" data-dp-settings="1">' + (priorityCount ? 'Manage' : 'Add') + '</button>',
          body: d.priority.length ? d.priority.map(messageRow)
            : empty(priorityCount ? 'Nothing from your priority senders right now.' : 'Add your manager, key customers or a whole @company.com to see them here first.') }) +
        card('dpOthers', { icon: '∿', title: 'All others', count: s.others, hint: 'Everything else that arrived ' + onDay + ', grouped by sender.', body: othersBody }) +
      '</div><aside class="dp-side">' +
        card('dpList', { icon: '☐', title: 'Your list', count: openList.length,
          top: '<div class="dp-add"><input type="text" id="dpListInput" class="dp-input" placeholder="Add a task, then press Enter"><button type="button" class="btn btn-primary" data-dp-add-task="1">Add</button></div>',
          body: list.length ? list.map(listRow) : empty('Nothing on your list. Type a task above, or use <strong>+ List</strong> on any email.') }) +
        '<section class="dp-section" id="dpDayPie"><div class="dp-card-head"><div class="dp-card-title"><span class="dp-card-icon">◔</span><h3>Pie of ' + day + '</h3></div></div>' +
          '<p class="dp-hint">Who emailed you, by number of emails.</p><div id="dpDayPieChart" class="dp-daypie"></div><div id="dpDayPieLegend" class="dp-daypie-legend"></div></section>' +
      '</aside></div>';
    drawDayPie(d.today);
  }

  function drawDayPie(msgs) {
    var by = {};
    msgs.forEach(function (m) { by[m.senderEmail] = (by[m.senderEmail] || 0) + 1; });
    var senders = Object.keys(by).map(function (k) { return [k, by[k]]; }).sort(function (a, b) { return b[1] - a[1]; });
    var data = senders.slice(0, 10).map(function (e, i) { return { name: email(e[0]), value: e[1], itemStyle: { color: colorFor(i) } }; });
    var rest = senders.slice(10).reduce(function (t, e) { return t + e[1]; }, 0);
    if (rest) data.push({ name: 'Other', value: rest, itemStyle: { color: '#94a3b8' } });
    var legend = document.getElementById('dpDayPieLegend');
    if (legend) legend.innerHTML = data.map(function (x) {
      return '<div class="chart-legend-item"><div class="chart-legend-dot" style="background-color:' + x.itemStyle.color + '"></div>' +
        '<div class="chart-legend-label" title="' + esc(x.name) + '">' + esc(x.name) + '</div><div class="chart-legend-value">' + x.value.toLocaleString() + '</div></div>';
    }).join('');
    var el = document.getElementById('dpDayPieChart');
    if (!el || !window.echarts || !window._ipChart) return;
    window._ipChart.mount(el).setOption({
      backgroundColor: 'transparent',
      title: msgs.length ? undefined : { text: 'No email', left: 'center', top: 'middle', textStyle: { color: '#94a3b8', fontSize: 13, fontWeight: 'normal' } },
      tooltip: { formatter: function (p) { return esc(p.name) + ': ' + p.value.toLocaleString() + ' email' + (p.value === 1 ? '' : 's'); } },
      series: [{ type: 'pie', data: data, radius: ['35%', '92%'], label: { show: false } }],
    }, true);
    requestAnimationFrame(function () { el._echartsInstance && el._echartsInstance.resize(); });
  }

  function drawSettings() {
    var box = document.getElementById('dpSettings');
    if (!box) return;
    box.style.display = dp.settings ? '' : 'none';
    var list = (dp.data && dp.data.prioritySenders) || [];
    document.getElementById('prioritySendersList').innerHTML = list.length
      ? list.map(function (p) { return '<span class="dp-chip">' + esc(p.charAt(0) === '@' ? p : email(p)) + '<button type="button" class="dp-x" data-remove-priority="' + esc(p) + '" title="Remove" aria-label="Remove">×</button></span>'; }).join('')
      : '<span class="dp-hint">No priority senders yet.</span>';
  }

  // ── Trends ─────────────────────────────────────────────────────────────────

  function drawTrends(tr) {
    var body = document.getElementById('trBody');
    if (!body) return;
    var days = trend.days;
    var delta = function (c, p) {
      if (!p) return c ? '<span class="dp-delta">new</span>' : '<span class="dp-delta">—</span>';
      var d = Math.round(((c - p) / p) * 100);
      return '<span class="dp-delta ' + (d > 0 ? 'dp-up' : d < 0 ? 'dp-down' : '') + '">' + (d > 0 ? '▲' : d < 0 ? '▼' : '=') + ' ' + Math.abs(d) + '%</span>';
    };
    var stat = function (k, label) {
      return '<div class="dp-stat dp-stat-static"><span class="dp-stat-value">' + tr.current[k].toLocaleString() + '</span><span class="dp-stat-label">' + label + '</span>' +
        '<span class="dp-stat-compare">' + delta(tr.current[k], tr.previous[k]) + ' vs ' + tr.previous[k].toLocaleString() + '</span></div>';
    };
    var opt = function (v, label, cur) { return '<option value="' + v + '"' + (String(cur) === String(v) ? ' selected' : '') + '>' + label + '</option>'; };
    body.innerHTML =
      '<div class="dp-card dp-trend-controls">' +
        '<label>Show the last <select id="trendDays" class="dp-input">' + opt(1, 'day (today)', days) + opt(7, '7 days', days) + opt(14, '14 days', days) + opt(30, '30 days', days) + opt(90, '90 days', days) + '</select></label>' +
        '<label>compared with <select id="trendCompare" class="dp-input">' + opt('period', 'the period before', trend.compare) + opt('month', 'the same dates last month', trend.compare) + '</select></label>' +
      '</div>' +
      '<div class="dp-stats">' + stat('total', 'Emails') + stat('unread', 'Still unread') + stat('senders', 'Unique senders') + stat('newSenders', 'New senders') + '</div>' +
      '<section class="dp-card"><div class="dp-card-head"><h3>Emails per day</h3>' + (tr.ranges
        ? '<p class="dp-chart-note">' + esc(fmtDay(tr.ranges.current[0]) + ' – ' + fmtDay(tr.ranges.current[1] - 1) + ' vs ' + fmtDay(tr.ranges.previous[0]) + ' – ' + fmtDay(tr.ranges.previous[1] - 1)) + '</p>' : '') +
        '</div><div id="trendChart" class="dp-trend-chart"></div></section>' +
      '<section class="dp-card"><div class="dp-card-head"><div class="dp-card-title"><span class="dp-card-icon">◔</span><h3>Top senders this period</h3></div></div><div class="dp-rows">' +
        (tr.topSenders.length ? tr.topSenders.map(function (r) {
          return '<div class="dp-row">' + avatar('', r.email) + '<div class="dp-row-main"><div class="dp-sender">' + esc(email(r.email)) + '</div></div>' +
            '<div class="dp-row-meta"><strong>' + r.current.toLocaleString() + '</strong> ' + delta(r.current, r.previous) + '</div></div>';
        }).join('') : '<div class="dp-empty">No email in this period.</div>') +
      '</div></section>';
    var el = document.getElementById('trendChart');
    if (!el || !window.echarts || !window._ipChart) return;
    window._ipChart.mount(el).setOption({
      backgroundColor: 'transparent',
      tooltip: { trigger: 'axis' },
      legend: { data: ['This period', 'Compared period'], top: 0 },
      grid: { left: 36, right: 16, top: 36, bottom: 28 },
      xAxis: { type: 'category', data: tr.days.map(function (d) { return new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); }) },
      yAxis: { type: 'value', minInterval: 1, splitLine: { lineStyle: { opacity: 0.15 } } },
      series: [
        { name: 'This period', type: days === 1 ? 'bar' : 'line', smooth: true, data: tr.currentPerDay, itemStyle: { color: colorFor(0) }, areaStyle: days === 1 ? undefined : { opacity: 0.12 } },
        { name: 'Compared period', type: days === 1 ? 'bar' : 'line', smooth: true, data: tr.previousPerDay, itemStyle: { color: '#94a3b8' }, lineStyle: { type: 'dashed' } },
      ],
    }, true);
    requestAnimationFrame(function () { el._echartsInstance && el._echartsInstance.resize(); });
  }

  // ── Loading and events ─────────────────────────────────────────────────────

  function load() {
    var body = document.getElementById('dpBody');
    if (body) body.innerHTML = '<div class="dp-empty">Loading…</div>';
    return Promise.all([send({ action: 'getDailyPie', daysAgo: daysAgoOf() }), send({ action: 'getDailyList' })])
      .then(function (r) { dp.data = r[0]; dp.list = r[1] || []; drawDay(); drawSettings(); })
      .catch(function (e) { if (body) body.innerHTML = '<div class="dp-empty">Could not load DailyPie: ' + esc(e.message || e) + '</div>'; });
  }

  function saveList(items) {
    return send({ action: 'saveDailyList', items: items }).then(function (l) { dp.list = l || []; drawDay(); });
  }
  function addListItem(item) {
    var today0 = dayStart(Date.now(), 0);
    // Done items older than a week are pruned, so the list doesn't grow forever.
    var kept = dp.list.filter(function (i) { return !i.done || (i.doneAt || 0) >= today0 - 7 * 86400000; });
    item.id = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    item.addedAt = Date.now(); item.done = false;
    return saveList(kept.concat([item]));
  }
  function findMail(id) {
    var d = dp.data || { today: [], priority: [], newSenders: [] };
    return d.today.concat(d.priority, d.newSenders).find(function (m) { return m.id === id; });
  }

  function onClick(e) {
    var t = e.target;
    var el;
    if ((el = t.closest('[data-dp-page]'))) { dp.page = el.getAttribute('data-dp-page'); render(); return; }
    if (t.closest('#dpRefresh')) { load(); return; }
    if (t.closest('#dpDateBtn')) {
      var picker = document.getElementById('dpDatePicker');
      picker.max = isoDay(Date.now());
      try { picker.showPicker(); } catch (err) { picker.focus(); }
      return;
    }
    if (t.closest('#dpAiBtn')) { if (window._ip.runAgentAction) window._ip.runAgentAction('builtin:today'); return; }
    if (t.closest('#dpSettingsBtn') || t.closest('[data-dp-settings]')) { dp.settings = !dp.settings; drawSettings(); return; }
    if ((el = t.closest('[data-remove-priority]'))) {
      var p = el.getAttribute('data-remove-priority');
      send({ action: 'savePrioritySenders', senders: dp.data.prioritySenders.filter(function (x) { return x !== p; }) }).then(load);
      return;
    }
    if (t.closest('#prioritySenderAdd')) { addPriority(); return; }
    if ((el = t.closest('[data-dp-select]'))) { review(dp.tileIds[el.getAttribute('data-dp-select')] || []); return; }
    if ((el = t.closest('[data-dp-review-ids]'))) { e.stopPropagation(); review(el.getAttribute('data-dp-review-ids').split(',')); return; }
    if ((el = t.closest('[data-dp-add-list]'))) {
      e.stopPropagation();
      var m = findMail(el.getAttribute('data-dp-add-list'));
      if (m) addListItem({ text: m.subject || '(No subject)', mailId: m.id, sender: m.senderEmail });
      return;
    }
    if (t.closest('[data-dp-add-task]')) { addTask(); return; }
    if ((el = t.closest('[data-dp-remove]'))) {
      var rid = el.getAttribute('data-dp-remove');
      saveList(dp.list.filter(function (i) { return i.id !== rid; }));
      return;
    }
    if ((el = t.closest('[data-dp-expand]'))) { var k = el.getAttribute('data-dp-expand'); dp.expanded[k] = !dp.expanded[k]; drawDay(); return; }
    if ((el = t.closest('[data-dp-others-toggle]'))) { var s = el.getAttribute('data-dp-others-toggle'); dp.othersOpen[s] = !dp.othersOpen[s]; drawDay(); return; }
    if (t.closest('.dp-check')) return;
    if ((el = t.closest('[data-dp-review]'))) { review([el.getAttribute('data-dp-review')]); }
  }
  function onChange(e) {
    var t = e.target;
    if (t.id === 'dpDatePicker' && t.value) {
      // Any past day, like the add-on. Picking today or yesterday switches to those pages.
      var ymd = t.value.split('-').map(Number), ms = new Date(ymd[0], ymd[1] - 1, ymd[2]).getTime();
      var ago = Math.round((dayStart(Date.now(), 0) - ms) / 86400000);
      dp.page = ago <= 0 ? 'today' : ago === 1 ? 'yesterday' : 'date';
      dp.pickedDay = ms;
      render();
      return;
    }
    if (t.matches('.dp-check')) {
      var id = t.getAttribute('data-dp-done');
      saveList(dp.list.map(function (i) { return i.id === id ? Object.assign({}, i, { done: t.checked, doneAt: t.checked ? Date.now() : undefined }) : i; }));
    }
  }
  function onKeydown(e) {
    if (e.key !== 'Enter') return;
    if (e.target.id === 'dpListInput') addTask();
    else if (e.target.id === 'prioritySenderInput') addPriority();
  }
  function addTask() {
    var input = document.getElementById('dpListInput');
    var text = input && input.value.trim();
    if (text) addListItem({ text: text });
  }
  function addPriority() {
    var input = document.getElementById('prioritySenderInput');
    var v = input && input.value.trim().toLowerCase();
    if (!v) return;
    if (!/^[^\s@]*@[^\s@]+\.[^\s@]+$/.test(v)) { if (window._ip.showToast) window._ip.showToast('Use name@company.com or @company.com.', { kind: 'error' }); return; }
    send({ action: 'savePrioritySenders', senders: (dp.data.prioritySenders || []).concat([v]) }).then(load);
  }

  function render() {
    var panel = document.getElementById('dailypieView');
    if (!panel) return;
    var seg = function (page, label) { return '<button type="button" class="dp-seg' + (dp.page === page ? ' active' : '') + '" role="tab" data-dp-page="' + page + '">' + label + '</button>'; };
    panel.innerHTML =
      '<div class="dp">' +
        '<header class="dp-hero"><div><div class="dp-date" id="dpDate"></div><h2 class="dp-greeting">' + greeting() + '</h2><p class="dp-summary" id="dpSummary">Loading your inbox…</p></div>' +
          '<div class="dp-hero-actions"><div class="dp-segment" role="tablist" aria-label="DailyPie pages">' + seg('today', 'Today') + seg('yesterday', 'Yesterday') + '</div>' +
            '<span class="dp-date-wrap"><button type="button" class="dp-icon-btn' + (dp.page === 'date' ? ' active' : '') + '" id="dpDateBtn" title="View a particular day" aria-label="Pick a day">' + CAL + '</button>' +
              '<input type="date" id="dpDatePicker" class="dp-date-input" tabindex="-1" aria-hidden="true"></span>' +
            '<button type="button" class="btn btn-secondary an-ai-btn" id="dpAiBtn" title="Brief me on today with AI"' + (window._ip.agentsOn && window._ip.agentsOn() ? '' : ' hidden') + '><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5l1.8 4.7 4.7 1.8-4.7 1.8L10 16.5l-1.8-4.7L3.5 10l4.7-1.8z"/><path d="M18 14.5l.8 2 2 .7-2 .8-.8 2-.8-2-2-.8 2-.7z"/></svg><span>Today with AI</span></button>' +
            '<button type="button" class="dp-icon-btn" id="dpRefresh" title="Refresh" aria-label="Refresh"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg></button>' +
            '<button type="button" class="dp-icon-btn" id="dpSettingsBtn" title="Priority senders" aria-label="Priority senders"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1"/></svg></button>' +
          '</div></header>' +
        '<section id="dpSettings" class="dp-card" style="display:none;"><div class="dp-card-head"><h3>Priority senders</h3><p>Managers, key customers — anyone you never want to miss. Use <strong>name@company.com</strong> or a whole <strong>@company.com</strong>.</p></div>' +
          '<div class="dp-settings"><div id="prioritySendersList" class="dp-chips"></div><div class="dp-inline"><input type="text" id="prioritySenderInput" class="dp-input" placeholder="name@company.com or @company.com"><button type="button" id="prioritySenderAdd" class="btn btn-primary">Add</button></div></div></section>' +
        '<div id="dpBody" class="dp-body"></div>' +
      '</div>';
    if (!panel._dpWired) {
      panel._dpWired = true;
      panel.addEventListener('click', onClick);
      panel.addEventListener('change', onChange);
      panel.addEventListener('keydown', onKeydown);
    }
    load();
  }

  window.renderDailyPie = render;

  // ── Trends tab ─────────────────────────────────────────────────────────────

  function loadTrends() {
    var body = document.getElementById('trBody');
    if (body) body.innerHTML = '<div class="dp-empty">Loading…</div>';
    return send({ action: 'getTrends', days: trend.days, compare: trend.compare }).then(drawTrends)
      .catch(function (e) { if (body) body.innerHTML = '<div class="dp-empty">Could not load trends: ' + esc(e.message || e) + '</div>'; });
  }

  window.renderTrends = function () {
    var panel = document.getElementById('trendsView');
    if (!panel) return;
    panel.innerHTML =
      '<div class="dp">' +
        '<header class="dp-hero"><div><div class="dp-date">' + esc(new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })) + '</div>' +
          '<h2 class="dp-greeting">Trends</h2><p class="dp-summary">How your inbox compares with the period before.</p></div>' +
          '<div class="dp-hero-actions"><button type="button" class="dp-icon-btn" id="trRefresh" title="Refresh" aria-label="Refresh"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg></button></div>' +
        '</header>' +
        '<div id="trBody" class="dp-body"></div>' +
      '</div>';
    if (!panel._trWired) {
      panel._trWired = true;
      panel.addEventListener('change', function (e) {
        if (e.target.id === 'trendDays') { trend.days = Number(e.target.value); loadTrends(); }
        else if (e.target.id === 'trendCompare') { trend.compare = e.target.value; loadTrends(); }
      });
      panel.addEventListener('click', function (e) { if (e.target.closest('#trRefresh')) loadTrends(); });
    }
    loadTrends();
  };
  // Another account's DailyPie: start from Today with nothing cached.
  document.addEventListener('inboxpie:account-changed', function () { dp.data = null; dp.list = []; dp.page = 'today'; dp.settings = false; });
})();
