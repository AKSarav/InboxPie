/* charts.js — ECharts helpers shared by the dashboard and the Intelligence views.
 *
 * ECharts bakes its theme in when a chart is created: a chart made in dark mode keeps the
 * 'dark' theme's light label text (and its outline) after the app switches to light, which
 * reads as a smudgy "shadow" on a light background. So charts are created with the theme
 * that is active NOW, and re-created when it changes.
 */
(function () {
  'use strict';

  function isLight() { return document.documentElement.getAttribute('data-theme') === 'light'; }

  /**
   * Create (or reuse) the chart on `el` for the current app theme and keep it resized.
   * If the instance was made for the other theme it is disposed and re-created, so callers
   * can simply call this before every setOption().
   */
  function mount(el, initOpts) {
    var key = isLight() ? 'light' : 'dark';
    if (el._echartsInstance && el._echartsTheme !== key) {
      if (el._echartsObserver) el._echartsObserver.disconnect();
      el._echartsInstance.dispose();
      el._echartsInstance = null;
    }
    if (!el._echartsInstance) {
      el._echartsInstance = window.echarts.init(el, key === 'light' ? null : 'dark', initOpts);
      el._echartsTheme = key;
      el._echartsObserver = new ResizeObserver(function () {
        // a hidden view shrinks to 0×0; resizing to that breaks ECharts' graph view transform (singular matrix)
        if (el._echartsInstance && el.clientWidth && el.clientHeight) el._echartsInstance.resize();
      });
      el._echartsObserver.observe(el);
    }
    return el._echartsInstance;
  }

  /**
   * Re-theme charts that are NOT re-rendered by their view on a theme switch (chat widgets:
   * their option is kept on the element, so they can simply be re-created and re-applied).
   */
  function rethemeAll() {
    if (!window.echarts) return;
    var key = isLight() ? 'light' : 'dark';
    document.querySelectorAll('.sw-echarts-host').forEach(function (el) {
      if (!el._echartsInstance || !el._echartsOption || el._echartsTheme === key) return;
      var inst = mount(el, { renderer: 'canvas' });
      inst.setOption(el._echartsOption);
      if (el._echartsOnInit) el._echartsOnInit(inst);   // event handlers belong to the old instance
    });
  }

  // ── Folder-selection bubble graph (setup wizard) ─────────────────────────────
  // Its palette used to be fixed dark-UI colours (near-white labels), unreadable on the light
  // theme. Everything colour-related lives here so the graph can be styled — and re-styled
  // live — for whichever theme is active.
  var FONT = 'Inter, system-ui, sans-serif';
  var FOLDER_THEMES = {
    dark: {
      label: '#dde6f4', count: '#7a8fa8', selected: '#00e5c9', hoverBorder: '#e2e8f0',
      nodeBorder: 'rgba(255,255,255,0.08)', glow: 'rgba(0,229,201,0.6)',
      tipBg: 'rgba(5,9,20,0.92)', tipBorder: 'rgba(129,140,248,0.3)', tipText: '#dde6f4', tipName: '#e2e8f0', tipMuted: '#94a3b8', tipOk: '#34d399',
      searchBg: 'rgba(5,9,20,0.85)', searchBorder: 'rgba(129,140,248,0.3)', searchText: '#dde6f4'
    },
    light: {
      label: '#1f2937', count: '#64748b', selected: '#0d9488', hoverBorder: '#1f2937',
      nodeBorder: 'rgba(15,23,42,0.14)', glow: 'rgba(13,148,136,0.45)',
      tipBg: 'rgba(255,255,255,0.97)', tipBorder: 'rgba(99,102,241,0.35)', tipText: '#1f2937', tipName: '#0f172a', tipMuted: '#64748b', tipOk: '#059669',
      searchBg: 'rgba(255,255,255,0.94)', searchBorder: 'rgba(99,102,241,0.35)', searchText: '#1f2937'
    }
  };
  function folderGraphTheme() { return FOLDER_THEMES[isLight() ? 'light' : 'dark']; }

  // The one HTML-escape helper for the whole renderer (this is the first script to load; every other file
  // takes `window.escHtml`). Safe in text and in a quoted attribute.
  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  window.escHtml = escHtml;

  function folderNodeStyle(baseColor, isSelected) {
    var T = folderGraphTheme();
    return {
      color: baseColor,
      borderColor: isSelected ? T.selected : T.nodeBorder,
      borderWidth: isSelected ? 5 : 1,
      shadowBlur: isSelected ? 24 : 0,
      shadowColor: T.glow,
      opacity: 1
    };
  }

  function folderNodeEmphasis() {
    return { scale: 1.1, itemStyle: { borderColor: folderGraphTheme().hoverBorder, borderWidth: 3 } };
  }

  function folderGraphLabel() {
    var T = folderGraphTheme();
    return {
      show: true, position: 'bottom', distance: 6, color: T.label, fontSize: 10, fontFamily: FONT,
      formatter: function (params) {
        var d = params.data;
        var prefix = d._selected ? '{sel|✓ }' : '';
        var count  = d._count ? '\n{ct|' + d._count.toLocaleString() + '}' : '';
        return prefix + '{nm|' + d.name + '}' + count;
      },
      rich: {
        sel: { color: T.selected, fontWeight: '700', fontSize: 12, fontFamily: FONT },
        nm:  { color: T.label, fontSize: 10, fontFamily: FONT },
        ct:  { color: T.count, fontSize: 9, fontFamily: FONT }
      }
    };
  }

  function folderGraphTooltip() {
    var T = folderGraphTheme();
    return {
      trigger: 'item', backgroundColor: T.tipBg, borderColor: T.tipBorder, borderWidth: 1, padding: [8, 12],
      textStyle: { color: T.tipText, fontSize: 12, fontFamily: FONT },
      formatter: function (params) {
        if (!params || params.dataType !== 'node') return '';
        var d = params.data, C = folderGraphTheme();      // read at hover time so a theme switch applies at once
        var parts = [
          '<b style="font-size:13px;color:' + C.tipName + '">' + escHtml(d.name) + '</b>',
          '<span style="color:' + C.tipMuted + '">' + (d._count || 0).toLocaleString() + ' emails</span>'
        ];
        if (d._selected)  parts.push('<span style="color:' + C.selected + ';font-size:11px">✓ Selected for scan</span>');
        return parts.join('<br>');
      }
    };
  }

  /** Inline styles for the graph's search pill (it is plain HTML, not part of the canvas). */
  function folderSearchStyle() {
    var T = folderGraphTheme();
    return 'width:100%;box-sizing:border-box;padding:6px 16px;background:' + T.searchBg + ';border:1px solid ' + T.searchBorder +
      ';border-radius:18px;color:' + T.searchText + ';font-size:12px;outline:none;font-family:inherit;backdrop-filter:blur(8px);';
  }

  window._ipChart = {
    mount: mount, rethemeAll: rethemeAll, isLight: isLight,
    folderGraphTheme: folderGraphTheme, folderNodeStyle: folderNodeStyle, folderNodeEmphasis: folderNodeEmphasis,
    folderGraphLabel: folderGraphLabel, folderGraphTooltip: folderGraphTooltip, folderSearchStyle: folderSearchStyle
  };
})();
