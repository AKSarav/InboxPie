/* agents.js — Agent Hub: browse, create and edit AgentChat personas.
 *
 * Layout is a 30/70 split: a scrollable card list on the left (custom agents first, then
 * the built-ins), and an editor on the right with the agent's identity plus its
 * Markdown instructions. Agents are invoked from AgentChat with `/slug`.
 *
 * Built-in agents are shown as a read-only preview (what they run when picked, and their instructions). Creating and
 * editing your own agents is a feature turned on in Settings (custom agents). Persistence, slug assignment and
 * validation live in the main process (agent/agent-store.ts) — this file only edits a
 * working copy and calls listAgents / saveAgent / deleteAgent.
 */
(function () {
  'use strict';

  var MAX_INSTRUCTIONS = 8000;

  var NEW_AGENT_TEMPLATE = [
    '# Role',
    'You are a … who helps the user with …',
    '',
    '## Focus',
    '- The kinds of emails this agent cares about',
    '- What it should look for in them',
    '',
    '## Style',
    '- How answers should be structured and worded',
    '',
    '## Rules',
    '- Only use information found in the user\'s emails.',
  ].join('\n');

  var hub = {
    agents: [],
    selectedId: null,   // id of the saved agent open in the editor (null while creating)
    draft: null,        // editable working copy of the open agent
    isNew: false,       // draft has never been saved
    dirty: false,       // draft has unsaved edits
    tab: 'edit',        // 'edit' | 'preview'
    filter: '',
    status: null,       // { text, kind: 'ok' | 'error' }
    custom: false,      // custom agents turned on in Settings
  };
  var statusTimer = null;

  // ── Helpers ────────────────────────────────────────────────────────────────

  var esc = window.escHtml;

  function send(msg) { return browser.runtime.sendMessage(msg); }
  function $(id) { return document.getElementById(id); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function findAgent(id) {
    for (var i = 0; i < hub.agents.length; i++) if (hub.agents[i].id === id) return hub.agents[i];
    return null;
  }

  /** Only custom agents, and only with custom agents turned on, can be edited — everything else is a preview. */
  function editable() { return !!(hub.draft && !hub.draft.builtin && hub.custom); }

  function canSave() {
    var d = hub.draft;
    return !!(d && !d.builtin && d.name.trim() && d.instructions.trim() &&
              d.instructions.length <= MAX_INSTRUCTIONS && (hub.dirty || hub.isNew));
  }

  function confirmDiscard() {
    if (!hub.dirty) return true;
    return window.confirm('Discard your unsaved changes to this agent?');
  }

  // ── Minimal Markdown preview ───────────────────────────────────────────────
  // Escapes first, then applies a small subset (headings, lists, code, bold, italic), so
  // user-authored text can never inject markup into the app.

  function mdInline(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  }

  function mdToHtml(src) {
    var out = [], list = null, para = [], code = [], inCode = false;
    function flushPara() { if (para.length) { out.push('<p>' + mdInline(para.join(' ')) + '</p>'); para = []; } }
    function closeList() { if (list) { out.push('</' + list + '>'); list = null; } }
    function item(kind, text) {
      flushPara();
      if (list !== kind) { closeList(); out.push('<' + kind + '>'); list = kind; }
      out.push('<li>' + mdInline(text) + '</li>');
    }
    esc(src).split('\n').forEach(function (line) {
      var m;
      if (/^```/.test(line)) {
        if (inCode) { out.push('<pre><code>' + code.join('\n') + '</code></pre>'); code = []; inCode = false; }
        else { flushPara(); closeList(); inCode = true; }
        return;
      }
      if (inCode) { code.push(line); return; }
      if ((m = line.match(/^(#{1,4})\s+(.*)$/))) {
        flushPara(); closeList();
        out.push('<h' + m[1].length + '>' + mdInline(m[2]) + '</h' + m[1].length + '>');
      } else if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { item('ul', m[1]); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { item('ol', m[1]); }
      else if (!line.trim()) { flushPara(); closeList(); }
      else { closeList(); para.push(line.trim()); }
    });
    if (inCode) out.push('<pre><code>' + code.join('\n') + '</code></pre>');
    flushPara(); closeList();
    return out.join('');
  }

  // ── Shell ──────────────────────────────────────────────────────────────────

  window.renderAgents = function () {
    var panel = $('agentsView');
    if (!panel) return;

    panel.innerHTML = [
      '<div class="ag-hub">',
        '<aside class="ag-list-pane">',
          '<div class="ag-list-head">',
            '<div class="ag-list-title"><h2>Agents</h2><p>Personas for AgentChat</p></div>',
            '<button class="btn btn-primary btn-small ag-new-btn" id="agNewBtn" title="Create a new agent"' + (hub.custom ? '' : ' hidden') + '>',
              '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>',
              'New',
            '</button>',
          '</div>',
          '<div class="ag-list-search"><input type="text" id="agSearch" class="search-input" placeholder="Search agents…" value="' + esc(hub.filter) + '"></div>',
          '<div class="ag-list" id="agList"></div>',
        '</aside>',
        '<section class="ag-detail-pane" id="agDetail"></section>',
      '</div>',
    ].join('');

    $('agNewBtn').addEventListener('click', startNew);
    $('agSearch').addEventListener('input', function (e) { hub.filter = e.target.value; renderList(); });
    $('agList').addEventListener('click', function (e) {
      var card = e.target.closest('.ag-card');
      if (card) selectAgent(card.getAttribute('data-id'));
    });

    var detail = $('agDetail');
    detail.addEventListener('input', onDetailInput);
    detail.addEventListener('click', onDetailClick);
    detail.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
    });

    // Paint from cache immediately (an in-progress draft survives view switches), then refresh.
    renderList();
    renderDetail();
    refresh();
  };

  function refresh() {
    return send({ action: 'getPreference', key: 'custom_agents_enabled', defaultVal: 'no' }).catch(function () { return 'no'; }).then(function (v) {
      hub.custom = !!(v && v.value === 'yes');
      var nb = $('agNewBtn'); if (nb) nb.hidden = !hub.custom;
      return send({ action: 'listAgents' });
    }).then(function (list) {
      hub.agents = (Array.isArray(list) ? list : []).filter(function (a) { return a.kind !== 'action'; });   // page actions live on their pages
      // Keep an open draft; otherwise open the selection (or the first agent).
      if (!hub.draft) {
        var first = findAgent(hub.selectedId) || hub.agents[0];
        if (first) { hub.selectedId = first.id; hub.draft = clone(first); hub.isNew = false; hub.dirty = false; }
      } else if (!hub.isNew && !hub.dirty && findAgent(hub.selectedId)) {
        hub.draft = clone(findAgent(hub.selectedId));
      } else if (!hub.isNew && !findAgent(hub.selectedId)) {
        hub.draft = null; hub.selectedId = null; hub.dirty = false;   // deleted elsewhere
        if (hub.agents[0]) { hub.selectedId = hub.agents[0].id; hub.draft = clone(hub.agents[0]); }
      }
      renderList();
      renderDetail();
    }).catch(function (err) { setStatus('Could not load agents: ' + err, 'error'); });
  }

  // ── Left pane: card list ───────────────────────────────────────────────────

  function cardHtml(a) {
    return '<button type="button" class="ag-card' + (a.id === hub.selectedId && !hub.isNew ? ' active' : '') +
      '" data-id="' + esc(a.id) + '">' +
      '<span class="ag-card-icon">' + esc(a.icon || '🤖') + '</span>' +
      '<span class="ag-card-body">' +
        '<span class="ag-card-name">' + esc(a.name) + '</span>' +
        '<span class="ag-card-desc">' + esc(a.description || 'No description') + '</span>' +
        '<span class="ag-card-meta">' +
          '<span class="ag-slash">/' + esc(a.slug) + '</span>' +
          '<span class="ag-badge' + (a.builtin ? '' : ' ag-badge-custom') + '">' + (a.builtin ? 'Built-in' : 'Custom') + '</span>' +
        '</span>' +
      '</span>' +
    '</button>';
  }

  function renderList() {
    var host = $('agList');
    if (!host) return;
    var q = hub.filter.trim().toLowerCase();
    var visible = hub.agents.filter(function (a) {
      return !q || (a.name + ' ' + a.slug + ' ' + a.description).toLowerCase().indexOf(q) !== -1;
    });
    var custom  = visible.filter(function (a) { return !a.builtin; });
    var builtin = visible.filter(function (a) { return a.builtin; });

    var html = '';
    if (hub.isNew) {
      html += '<div class="ag-section-label">Unsaved</div>' +
        '<div class="ag-card active ag-card-draft"><span class="ag-card-icon">' + esc(hub.draft.icon || '🤖') + '</span>' +
        '<span class="ag-card-body"><span class="ag-card-name">' + esc(hub.draft.name || 'New agent') + '</span>' +
        '<span class="ag-card-desc">Not saved yet</span></span></div>';
    }
    if (custom.length)  html += '<div class="ag-section-label">Your agents</div>' + custom.map(cardHtml).join('');
    if (builtin.length) html += '<div class="ag-section-label">Built-in</div>'   + builtin.map(cardHtml).join('');
    if (!visible.length && !hub.isNew) html = '<div class="ag-empty">No agents match “' + esc(hub.filter) + '”.</div>';
    host.innerHTML = html;
  }

  // ── Right pane: editor ─────────────────────────────────────────────────────

  function renderDetail() {
    var host = $('agDetail');
    if (!host) return;
    var d = hub.draft;
    if (!d) {
      host.innerHTML = '<div class="ag-detail-empty"><h3>Select an agent</h3><p>Pick one from the list, or create a new one.</p></div>';
      return;
    }
    var canEdit = editable() || hub.isNew;
    if (!canEdit) hub.tab = 'preview';
    var ro = canEdit ? '' : ' readonly';
    var slash = hub.isNew
      ? 'A <code>/</code> command is assigned when you save.'
      : 'Invoke it in AgentChat by typing <code>/' + esc(d.slug) + '</code>';

    var buttons = '';
    buttons += '<button type="button" class="btn btn-secondary btn-small" data-act="use"' +
      ((hub.isNew || hub.dirty) ? ' disabled title="Save your changes first"' : '') + '>Use in chat</button>';
    if (hub.custom) buttons += '<button type="button" class="btn btn-secondary btn-small" data-act="duplicate"' + (hub.isNew ? ' disabled' : '') + '>Duplicate</button>';
    if (canEdit) {
      if (!hub.isNew) buttons += '<button type="button" class="btn btn-secondary btn-small ag-danger" data-act="delete">Delete</button>';
      buttons += '<button type="button" class="btn btn-primary btn-small" id="agSaveBtn" data-act="save"' + (canSave() ? '' : ' disabled') + '>Save</button>';
    }

    host.innerHTML = [
      '<div class="ag-detail">',
        '<div class="ag-detail-head">',
          '<input class="ag-icon-input" data-f="icon" maxlength="4" value="' + esc(d.icon) + '" title="Emoji icon"' + ro + '>',
          '<div class="ag-title-block">',
            '<input class="ag-name-input" data-f="name" maxlength="40" placeholder="Agent name" value="' + esc(d.name) + '"' + ro + '>',
            '<input class="ag-desc-input" data-f="description" maxlength="140" placeholder="One-line description shown on the card" value="' + esc(d.description) + '"' + ro + '>',
          '</div>',
          '<div class="ag-actions">' + buttons + '</div>',
        '</div>',
        '<div class="ag-slash-row">' + slash + '</div>',
        '<div class="ag-run-row"><span class="ag-label">Runs when picked</span>' +
          (canEdit
            ? '<input class="ag-prompt-input" data-f="prompt" maxlength="300" placeholder="The request it runs at once, e.g. \'List my insurance renewals due this year\'" value="' + esc(d.prompt || '') + '">'
            : '<div class="ag-prompt-preview">' + esc(d.prompt || '') + '</div>') + '</div>',
        '<label class="ag-pipeline-row"><span class="ag-label">Works from</span>' +
          '<select class="ag-pipeline-select" data-f="pipeline"' + (canEdit ? '' : ' disabled') + '>' +
            '<option value="auto"' + (d.pipeline !== 'tools' ? ' selected' : '') + '>Your emails — reads them and counts (spending, orders, trips…)</option>' +
            '<option value="tools"' + (d.pipeline === 'tools' ? ' selected' : '') + '>Mailbox analytics — clutter, daily digest, recurring senders, select for review</option>' +
          '</select></label>',
        (!canEdit ? '<div class="ag-banner">' + (d.builtin
          ? 'Built-in agent — picking it with <code>/' + esc(d.slug) + '</code> runs the request above at once.' + (hub.custom ? ' Use <strong>Duplicate</strong> to make your own version.' : '')
          : 'Custom agents are off — turn them on in <strong>Settings</strong> to edit this one.') +
          (hub.custom ? '' : ' Want your own agents? Turn on <strong>Custom agents</strong> in Settings.') + '</div>' : ''),
        '<div class="ag-editor-head">',
          '<span class="ag-label">Instructions</span>',
          (canEdit ? '<div class="ag-tabs">' +
            '<button type="button" class="ag-tab' + (hub.tab === 'edit' ? ' active' : '') + '" data-tab="edit">Edit</button>' +
            '<button type="button" class="ag-tab' + (hub.tab === 'preview' ? ' active' : '') + '" data-tab="preview">Preview</button>' +
          '</div>' : ''),
        '</div>',
        '<div class="ag-editor-body" id="agEditorBody"></div>',
        '<div class="ag-editor-foot">',
          '<span class="ag-status" id="agStatus"></span>',
          '<span class="ag-count" id="agCount"></span>',
        '</div>',
      '</div>',
    ].join('');

    renderEditorBody();
    updateCount();
    paintStatus();
  }

  function renderEditorBody() {
    var body = $('agEditorBody');
    if (!body || !hub.draft) return;
    if (hub.tab === 'preview') {
      body.innerHTML = '<div class="ag-preview">' +
        (hub.draft.instructions.trim() ? mdToHtml(hub.draft.instructions) : '<p class="ag-muted">Nothing to preview yet.</p>') + '</div>';
    } else {
      body.innerHTML = '<textarea class="ag-textarea" data-f="instructions" spellcheck="false"' +
        ' placeholder="Describe the agent\'s role, focus, style and rules…">' + esc(hub.draft.instructions) + '</textarea>';
    }
  }

  function updateCount() {
    var el = $('agCount');
    if (!el || !hub.draft) return;
    var n = hub.draft.instructions.length;
    el.textContent = (editable() || hub.isNew) ? n.toLocaleString() + ' / ' + MAX_INSTRUCTIONS.toLocaleString() : '';   // a limit only matters while editing
    el.classList.toggle('over', n > MAX_INSTRUCTIONS);
  }

  function updateSaveBtn() {
    var btn = $('agSaveBtn');
    if (btn) btn.disabled = !canSave();
    var use = document.querySelector('#agDetail [data-act="use"]');
    if (use) { use.disabled = hub.isNew || hub.dirty; use.title = use.disabled ? 'Save your changes first' : ''; }
  }

  function setStatus(text, kind) {
    hub.status = text ? { text: text, kind: kind || 'ok' } : null;
    paintStatus();
    clearTimeout(statusTimer);
    if (text && kind !== 'error') statusTimer = setTimeout(function () { hub.status = null; paintStatus(); }, 2500);
  }

  function paintStatus() {
    var el = $('agStatus');
    if (!el) return;
    el.textContent = hub.status ? hub.status.text : (hub.dirty ? 'Unsaved changes' : '');
    el.className = 'ag-status' + (hub.status && hub.status.kind === 'error' ? ' error' : (hub.status ? ' ok' : ''));
  }

  // ── Events ─────────────────────────────────────────────────────────────────

  function onDetailInput(e) {
    var f = e.target.getAttribute && e.target.getAttribute('data-f');
    if (!f || !hub.draft || !(editable() || hub.isNew)) return;
    hub.draft[f] = e.target.value;
    hub.dirty = true;
    if (f === 'instructions') updateCount();
    if (hub.isNew && (f === 'name' || f === 'icon')) renderList();
    hub.status = null;
    paintStatus();
    updateSaveBtn();
  }

  function onDetailClick(e) {
    var tab = e.target.closest('[data-tab]');
    if (tab) {
      hub.tab = tab.getAttribute('data-tab');
      document.querySelectorAll('#agDetail .ag-tab').forEach(function (t) {
        t.classList.toggle('active', t.getAttribute('data-tab') === hub.tab);
      });
      renderEditorBody();
      return;
    }
    var btn = e.target.closest('[data-act]');
    if (!btn || btn.disabled) return;
    var act = btn.getAttribute('data-act');
    if (act === 'save') save();
    else if (act === 'delete') remove();
    else if (act === 'duplicate') duplicate();
    else if (act === 'use') useInChat();
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  function selectAgent(id) {
    if (id === hub.selectedId && !hub.isNew) return;
    if (!confirmDiscard()) return;
    var a = findAgent(id);
    if (!a) return;
    hub.selectedId = a.id; hub.draft = clone(a); hub.isNew = false; hub.dirty = false;
    hub.tab = 'preview'; hub.status = null;
    renderList(); renderDetail();
  }

  function startNew() {
    if (!confirmDiscard()) return;
    hub.selectedId = null; hub.isNew = true; hub.dirty = false; hub.tab = 'edit'; hub.status = null;
    if (!hub.custom) return;
    hub.draft = { name: '', description: '', icon: '🤖', instructions: NEW_AGENT_TEMPLATE, prompt: '', pipeline: 'auto', builtin: false };
    renderList(); renderDetail();
    var name = document.querySelector('#agDetail .ag-name-input');
    if (name) name.focus();
  }

  function duplicate() {
    var d = hub.draft;
    if (!d || hub.isNew) return;
    if (hub.dirty && !confirmDiscard()) return;
    hub.selectedId = null; hub.isNew = true; hub.dirty = true; hub.tab = 'edit'; hub.status = null;
    hub.draft = {
      name: (d.name + ' (copy)').slice(0, 40), description: d.description, icon: d.icon,
      instructions: d.instructions, prompt: d.prompt || '', pipeline: d.pipeline || 'auto', builtin: false,
    };
    renderList(); renderDetail();
    var name = document.querySelector('#agDetail .ag-name-input');
    if (name) { name.focus(); name.select(); }
  }

  function save() {
    if (!canSave()) return;
    var d = hub.draft;
    send({
      action: 'saveAgent',
      agent: { id: hub.isNew ? undefined : d.id, name: d.name, description: d.description, icon: d.icon, instructions: d.instructions, prompt: d.prompt || '', pipeline: d.pipeline || 'auto' },
    }).then(function (res) {
      if (!res || !res.success) { setStatus((res && res.error) || 'Save failed', 'error'); return; }
      hub.selectedId = res.agent.id; hub.draft = clone(res.agent); hub.isNew = false; hub.dirty = false;
      return send({ action: 'listAgents' }).then(function (list) {
        hub.agents = Array.isArray(list) ? list.filter(function (a) { return a.kind !== 'action'; }) : hub.agents;
        renderList(); renderDetail();
        setStatus('Saved', 'ok');
      });
    }).catch(function (err) { setStatus('Save failed: ' + err, 'error'); });
  }

  function remove() {
    var d = hub.draft;
    if (!d || d.builtin || hub.isNew) return;
    if (!window.confirm('Delete the agent “' + d.name + '”? This can\'t be undone.')) return;
    send({ action: 'deleteAgent', id: d.id }).then(function (res) {
      if (!res || !res.success) { setStatus((res && res.error) || 'Delete failed', 'error'); return; }
      hub.selectedId = null; hub.draft = null; hub.isNew = false; hub.dirty = false;
      return refresh();
    }).catch(function (err) { setStatus('Delete failed: ' + err, 'error'); });
  }

  function useInChat() {
    if (!hub.draft || hub.isNew || hub.dirty) return;
    if (typeof window.ipSetChatAgent === 'function') window.ipSetChatAgent(hub.draft.id);
    var nav = document.querySelector('.tab.nav-item[data-view="smartsearch"]');
    if (nav) nav.click();
  }
})();
