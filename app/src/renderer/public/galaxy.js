/* galaxy.js — Galaxy: the loaded mail as a force graph (ECharts). You at the centre, sending domains as stars sized by
 * email count, their senders around them; colour is how much of it you read, a gold ring marks a DailyPie priority
 * sender. Built from the same filtered mail the other views read — no model, nothing new stored. Off by default:
 * the tab shows only when the Settings switch (pref `galaxy_enabled`) is on. Click a star to review its mail.
 */
(function () {
  'use strict';

  var MAX_DOMAINS = 30, SENDERS_PER_DOMAIN = 5;   // ~180 nodes: readable, and smooth without WebGL
  var BANDS = [   // read rate → legend category
    { name: 'Mostly read', min: 0.6, color: '#38bdf8' },
    { name: 'Sometimes read', min: 0.2, color: '#a78bfa' },
    { name: 'Rarely read', min: 0, color: '#64748b' },
  ];
  var priority = [];
  var esc = window.escHtml;
  var send = function (m) { return browser.runtime.sendMessage(m); };
  var email = function (e) { return window._ip.displayEmail ? window._ip.displayEmail(e) : e; };
  var domain = function (d) { return window._ip.displayDomain ? window._ip.displayDomain(d) : d; };
  var band = function (read, count) { var r = count ? read / count : 0; return BANDS.findIndex(function (b) { return r >= b.min; }); };
  var size = function (n, lo, hi, max) { return lo + (hi - lo) * Math.sqrt(n / Math.max(1, max)); };

  /** Nodes and links for the top domains and their top senders. Pure: exposed for the smoke test. */
  function galaxyData(messages, prio) {
    var doms = {};
    messages.forEach(function (m) {
      var s = (m.senderEmail || '').trim().toLowerCase();
      if (!s) return;
      var dn = (m.domain || s.split('@')[1] || '?').toLowerCase();
      var d = doms[dn] || (doms[dn] = { count: 0, read: 0, senders: {} });
      var x = d.senders[s] || (d.senders[s] = { count: 0, read: 0, name: '' });
      d.count++; x.count++;
      if (m.read) { d.read++; x.read++; }
      if (!x.name && m.senderName && m.senderName.toLowerCase() !== s) x.name = m.senderName;
    });
    var top = Object.keys(doms).sort(function (a, b) { return doms[b].count - doms[a].count; }).slice(0, MAX_DOMAINS);
    var maxD = top.length ? doms[top[0]].count : 1;
    var pin = new Set(prio);
    var nodes = [{ id: 'you', name: 'You', kind: 'you', symbolSize: 34, fixed: true, x: 0, y: 0,
      itemStyle: { color: '#fbbf24', shadowBlur: 30, shadowColor: '#fbbf24' }, label: { show: true } }];
    var links = [], senders = 0;
    top.forEach(function (dn) {
      var d = doms[dn];
      nodes.push({ id: 'd:' + dn, name: domain(dn), kind: 'domain', key: dn, count: d.count, read: d.read,
        category: band(d.read, d.count), symbolSize: size(d.count, 14, 46, maxD), label: { show: true } });
      links.push({ source: 'you', target: 'd:' + dn });
      Object.keys(d.senders).sort(function (a, b) { return d.senders[b].count - d.senders[a].count; }).slice(0, SENDERS_PER_DOMAIN)
        .forEach(function (s) {
          var x = d.senders[s];
          var star = pin.has(s);
          nodes.push({ id: 's:' + s, name: x.name || email(s), kind: 'sender', key: s, email: email(s), count: x.count, read: x.read,
            priority: star, category: band(x.read, x.count), symbolSize: size(x.count, 5, 22, maxD),
            itemStyle: star ? { borderColor: '#fbbf24', borderWidth: 2 } : undefined });
          links.push({ source: 'd:' + dn, target: 's:' + s });
          senders++;
        });
    });
    return { nodes: nodes, links: links, domains: top.length, senders: senders,
      totalDomains: Object.keys(doms).length, totalSenders: Object.keys(doms).reduce(function (n, k) { return n + Object.keys(doms[k].senders).length; }, 0) };
  }

  function tooltip(p) {
    var n = p.data;
    if (p.dataType !== 'node') return '';
    if (n.kind === 'you') return 'You';
    var pct = n.count ? Math.round(n.read / n.count * 100) : 0;
    return '<b>' + esc(n.name) + '</b>' + (n.kind === 'sender' && n.email !== n.name ? '<br>' + esc(n.email) : '') +
      '<br>' + n.count.toLocaleString() + ' email' + (n.count === 1 ? '' : 's') + ' · ' + pct + '% read' +
      (n.priority ? '<br>★ Priority sender' : '') + '<br><span style="opacity:.7">Click to review</span>';
  }

  function draw() {
    var host = document.getElementById('galaxyChart'), sum = document.getElementById('galaxySummary');
    if (!host) return;
    var msgs = window._ip.getFilteredMessages ? window._ip.getFilteredMessages() : [];
    var g = galaxyData(msgs, priority);
    // the force layout works in the chart's pixels: (0,0) is its top-left corner, so pin You to the middle
    g.nodes[0].x = (host.clientWidth || 800) / 2; g.nodes[0].y = (host.clientHeight || 600) / 2;
    sum.textContent = msgs.length
      ? g.domains + ' of ' + g.totalDomains.toLocaleString() + ' domains and ' + g.senders + ' of ' + g.totalSenders.toLocaleString() +
        ' senders, from ' + msgs.length.toLocaleString() + ' emails. Bigger stars send more mail.'
      : 'No mail loaded yet.';
    var chart = window._ipChart.mount(host, { renderer: 'canvas' });
    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: { formatter: tooltip, confine: true, triggerOn: 'mousemove' },
      legend: { data: BANDS.map(function (b) { return b.name; }), bottom: 8, textStyle: { fontSize: 12 } },
      animationDurationUpdate: 600,
      series: [{
        type: 'graph', layout: 'force', roam: true, draggable: true,
        data: g.nodes, links: g.links.map(function (l) { return { source: l.source, target: l.target, tooltip: { show: false } }; }),
        categories: BANDS.map(function (b) { return { name: b.name, itemStyle: { color: b.color, shadowBlur: 14, shadowColor: b.color } }; }),
        force: { repulsion: [40, 260], edgeLength: [30, 110], gravity: 0.08, friction: 0.15, layoutAnimation: true },
        label: { position: 'right', fontSize: 11, formatter: '{b}' },
        labelLayout: { hideOverlap: true },
        lineStyle: { color: 'source', opacity: 0.25, width: 1, curveness: 0.15 },
        emphasis: { focus: 'adjacency', label: { show: true }, lineStyle: { opacity: 0.8, width: 2 } },
      }],
    }, true);
    chart.off('click');
    chart.on('click', function (p) {
      var n = p.data;
      if (p.dataType !== 'node' || !n || !window._ip.openReviewWhere) return;
      if (n.kind === 'domain') window._ip.openReviewWhere(function (m) { return (m.domain || '').toLowerCase() === n.key; });
      else if (n.kind === 'sender') window._ip.openReviewWhere(function (m) { return (m.senderEmail || '').trim().toLowerCase() === n.key; });
    });
    host._galaxy = g;
  }

  function find(q) {
    var host = document.getElementById('galaxyChart');
    var chart = host && host._echartsInstance, g = host && host._galaxy;
    if (!chart || !g) return;
    chart.dispatchAction({ type: 'downplay', seriesIndex: 0 });
    q = q.trim().toLowerCase();
    if (!q) return;
    var i = g.nodes.findIndex(function (n) { return n.kind !== 'you' && (n.name.toLowerCase().indexOf(q) >= 0 || (n.key || '').indexOf(q) >= 0); });
    if (i < 0) return;
    chart.dispatchAction({ type: 'highlight', seriesIndex: 0, dataIndex: i });
    chart.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: i });
  }

  window.renderGalaxy = function () {
    var panel = document.getElementById('galaxyView');
    if (!panel) return;
    if (!panel._built) {
      panel._built = true;
      panel.innerHTML =
        '<div class="an-page galaxy-page">' +
          '<div class="an-page-header"><div><h2>Galaxy</h2><p id="galaxySummary"></p></div>' +
            '<input type="text" id="galaxySearch" class="search-input galaxy-search" placeholder="Find a sender or domain…"></div>' +
          '<div id="galaxyChart" class="galaxy-chart"></div>' +
        '</div>';
      panel.querySelector('#galaxySearch').addEventListener('input', function (e) { find(e.target.value); });
    }
    send({ action: 'getPrioritySenders' }).then(function (list) { priority = list || []; draw(); }).catch(draw);
    draw();
  };

  // ── Settings switch (off by default) and the nav tab it shows ──────────────────
  var enabled = false;
  function applyEnabled(on) {
    enabled = on;
    var tab = document.querySelector('.tab.nav-item[data-view="galaxy"]');
    if (tab) tab.style.display = on ? '' : 'none';
    if (!on && tab && tab.classList.contains('active')) { var dp = document.querySelector('.tab.nav-item[data-view="dailypie"]'); if (dp) dp.click(); }
  }
  send({ action: 'getPreference', key: 'galaxy_enabled', defaultVal: 'no' })
    .then(function (r) { applyEnabled(!!(r && r.value === 'yes')); })
    .catch(function () { applyEnabled(false); });

  window._ip = window._ip || {};
  window._ip.galaxySettingsCard = function () {
    return '<div class="ais-card"><div class="ais-card-header" style="align-items:center"><span class="ais-card-icon">🌌</span><div>' +
      '<div class="ais-card-name">Galaxy</div>' +
      '<div class="ais-card-sub">A map of who your mail comes from: domains as stars, their senders around them. Adds a Galaxy tab to the side menu.</div></div>' +
      '<label class="ds-switch"><input type="checkbox" id="aisGalaxy"' + (enabled ? ' checked' : '') + '><span class="ds-switch-track"></span>' +
      '<span class="ds-switch-label">' + (enabled ? 'On' : 'Off') + '</span></label></div></div>';
  };
  window._ip.wireGalaxySettingsCard = function (root) {
    var sw = root.querySelector('#aisGalaxy');
    if (sw) sw.addEventListener('change', function () {
      send({ action: 'setPreference', key: 'galaxy_enabled', value: sw.checked ? 'yes' : 'no' }).then(function () {
        applyEnabled(sw.checked);
        var lbl = sw.parentNode.querySelector('.ds-switch-label'); if (lbl) lbl.textContent = sw.checked ? 'On' : 'Off';
        if (window._ip.showToast) window._ip.showToast(sw.checked ? 'Galaxy is on — find it in the side menu' : 'Galaxy is off');
      });
    });
  };
  window._ip.galaxyData = galaxyData;
})();
