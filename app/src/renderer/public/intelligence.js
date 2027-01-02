/* intelligence.js — SmartSearch + Intelligence Dashboard for InboxPie Desktop */
(function () {
  'use strict';

  // ─── Shared utilities ──────────────────────────────────────────────────────

  function getMessages() {
    return (window._ip && Array.isArray(window._ip.messages))
      ? window._ip.messages : [];
  }

  var esc = window.escHtml;

  function fmtNum(n) { return Number(n).toLocaleString(); }

  function fmtBytes(b) {
    if (!b) return '—';
    if (b < 1024) return b + ' B';
    if (b < 1048576) return Math.round(b / 1024) + ' KB';
    return (b / 1048576).toFixed(1) + ' MB';
  }

  function privacyOn() { return localStorage.getItem('mail-audit-privacy-mask') === 'true'; }

  function maskEmail(email) {
    if (!email || !email.includes('@')) return email;
    var parts = email.split('@');
    return parts[0][0] + '***@' + maskDomain(parts[1]);
  }

  function maskDomain(domain) {
    if (!domain) return '';
    return domain.split('.').map(function (p, i, a) {
      return i === a.length - 1 ? p : p[0] + '***';
    }).join('.');
  }

  function displayEmail(e)  { return privacyOn() ? maskEmail(e)  : e; }
  function displayDomain(d) { return privacyOn() ? maskDomain(d) : d; }
  // Masks account/mailbox names that are email addresses; leaves plain names untouched.
  function displayAccountName(n) {
    if (!n) return n;
    return (privacyOn() && String(n).indexOf('@') !== -1) ? maskEmail(String(n)) : String(n);
  }
  // Masks folder names that happen to be (or contain) an email address.
  function displayFolderName(n) {
    if (!n || !privacyOn()) return n;
    var s = String(n);
    return s.indexOf('@') !== -1 ? maskEmail(s) : s;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SMART SEARCH
  // ══════════════════════════════════════════════════════════════════════════

  // Cloud providers a model can be added for, and model-name suggestions for the Add model form (any name can be typed).
  var CLOUD_PROVIDER_NAMES = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini', 'openai-compatible': 'OpenAI-compatible' };
  var MODEL_SUGGESTIONS = {
    openai:    ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-5.6-luna'],
    anthropic: ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5-20251001'],
    google:    ['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
    'openai-compatible': [],
  };
  var KEY_HINTS = { openai: 'sk-...', anthropic: 'sk-ant-...', google: 'AIza...', 'openai-compatible': 'API key' };

  // The AI model and provider are global; the CONVERSATION is not. history, sessionId, busy, the agent
  // chosen, and the list loaded for it (agents) belong to the active ACCOUNT (account-session.js): they are
  // defined just below as views onto its session, so `chat.history` always means "this account's open chat".
  var chat = {
    model: '',
    ollamaOk: null,
    showThinking: true,
    availableModels: [],   // from ollama list
    selectedModel: '',     // model chip picked with "/" ('' = the active model): an Ollama name, or 'm:<id>' for an added cloud model
    // AI settings (loaded from the main process; keys arrive masked only)
    activeModel: 'ollama', // 'ollama' or the id of an added cloud model
    cloudModels: [],       // [{ id, provider, model, baseUrl, maskedKey }]
  };

  /** Take the AI settings the main process sent (getAISettings) into `chat`. */
  function aisApply(s) {
    if (!s) return;
    chat.activeModel = s.active || 'ollama';
    chat.cloudModels = s.models || [];
    if (s.ollamaModel) chat._savedOllamaModel = s.ollamaModel;
  }
  function cloudModelById(id) {
    return chat.cloudModels.find(function (m) { return m.id === id; }) || null;
  }
  /** How a cloud model is named in lists: its model name, plus the endpoint host for an OpenAI-compatible one. */
  function cloudModelLabel(m) {
    if (m.provider !== 'openai-compatible' || !m.baseUrl) return m.model;
    try { return m.model + ' · ' + new URL(m.baseUrl).host; } catch (e) { return m.model; }
  }

  ['history', 'sessionId', 'busy', 'live', 'agents', 'selectedAgent'].forEach(function (key) {
    Object.defineProperty(chat, key, {
      enumerable: true,
      get: function () { return window._ip.session().chat[key]; },
      set: function (value) { window._ip.session().chat[key] = value; },
    });
  });

  // A new chat session's id — also the id of its LangGraph thread in the main process.
  function ssNewId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  // Feature switches from the main process (shared/features.ts). Agents stay hidden unless enabled —
  // and stay hidden if the call fails, so the default is always the tuned primary agent.
  var featureAgents = false;
  browser.runtime.sendMessage({ action: 'getFeatures' }).then(function (f) {
    featureAgents = !!(f && f.agents);
    var nav = document.querySelector('.tab.nav-item[data-view="agents"]');
    if (nav) nav.style.display = featureAgents ? '' : 'none';
  }).catch(function () {});

  // Called by agents.js ("Use in chat") before it switches to this view.
  // Like picking it with "/", choosing an agent there runs it as soon as the chat has its agents.
  var runAgentOnLoad = false;
  window._ip = window._ip || {};
  window._ip.agentsOn = function () { return featureAgents; };
  window.ipSetChatAgent = function (id) { chat.selectedAgent = id || ''; runAgentOnLoad = !!id; };

  function ssLoadAgents() {
    browser.runtime.sendMessage({ action: 'listAgents' }).then(function (list) {
      chat.agents = Array.isArray(list) ? list : [];
      // The selected agent may have been deleted in the Agent Hub since it was picked.
      if (chat.selectedAgent && !ssFindAgent(chat.selectedAgent)) chat.selectedAgent = '';
      ssRenderChips();
      if (runAgentOnLoad) { runAgentOnLoad = false; ssRunAgentNow(); }
    }).catch(function () {});
  }

  function ssFindAgent(id) {
    for (var i = 0; i < chat.agents.length; i++) if (chat.agents[i].id === id) return chat.agents[i];
    return null;
  }

  // ── Render chat shell ──────────────────────────────────────────────────────

  window.renderSmartSearch = function () {
    var panel = document.getElementById('smartsearchView');
    if (!panel) return;

    var hasData = true; // always enabled — agent works with LanceDB index directly

    panel.innerHTML = [
      '<div class="ss-layout" id="ssLayout">',
      '<div class="ss-chat-shell">',

        '<button class="ss-history-toggle" id="ssHistoryToggle" type="button" aria-label="Chat history">',
          '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M10 3v10"/></svg>',
          'History',
        '</button>',
        '<button class="ss-newchat-btn" id="ssClearBtn" title="New conversation">',
          '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">',
            '<path d="M8 3h5v5"/><path d="M13 3l-6 6"/><path d="M7 4H3.5A1.5 1.5 0 002 5.5v7A1.5 1.5 0 003.5 14h7A1.5 1.5 0 0012 12.5V9"/>',
          '</svg>',
          'New chat',
        '</button>',

        '<div class="ss-chat-thread" id="ssChatThread">',
          '<div id="ssChatMessages"></div>',
        '</div>',

        '<div class="ss-chat-input-bar">',
          '<div class="ss-input-line">',   // the box and its Send / Stop button on one row
          '<div class="ss-input-row" style="position:relative">',
            '<div class="ss-cmd-picker" id="ssCmdPicker" style="display:none"></div>',
            '<div class="ss-agent-pin" id="ssAgentPin" hidden></div>',
            '<textarea id="ssChatInput" class="ss-chat-input" rows="1"',
              ' placeholder="' + (featureAgents ? 'Type / for an agent or model, @ to limit to a tag — then ask…' : 'Type / to pick a model, @ to limit to a tag — then ask…') + '"',
              (hasData ? '' : ' disabled'),
            '></textarea>',
          '</div>',
            '<button id="ssChatStop" class="ss-chat-send ss-chat-stop" style="display:none" title="Stop generating">',
              '<svg viewBox="0 0 20 20" fill="currentColor"><rect x="5" y="5" width="10" height="10" rx="2"/></svg>',
            '</button>',
            '<button id="ssChatSend" class="ss-chat-send" title="Send" ' + (hasData ? '' : 'disabled') + '>',
              '<svg viewBox="0 0 20 20" fill="currentColor"><path d="M3.105 2.289a.75.75 0 00-.826.95l1.414 4.925A1.5 1.5 0 005.135 9.25h6.115a.75.75 0 010 1.5H5.135a1.5 1.5 0 00-1.442 1.086l-1.414 4.926a.75.75 0 00.826.95 28.896 28.896 0 0015.293-7.154.75.75 0 000-1.115A28.897 28.897 0 003.105 2.289z"/></svg>',
            '</button>',
          '</div>',
          '<div class="ss-input-footer"><div class="ss-model-chips" id="ssModelChips"></div></div>',
        '</div>',

      '</div>',

      '<aside class="ss-history-panel" id="ssHistoryPanel" aria-label="Chat history">',
        '<div class="ss-history-head"><span>Chats</span><button type="button" id="ssHistoryClear" class="ss-history-clear" title="Delete all chats of this account">Clear all</button></div>',
        '<div class="ss-history-list" id="ssHistoryList"></div>',
      '</aside>',
      '</div>',
    ].join('');

    document.getElementById('ssClearBtn').addEventListener('click', ssClearChat);
    ssWireHistoryPanel();
    if (!chat.sessionId) chat.sessionId = ssNewId();
    ssRenderSessionList();
    ssLoadSessions();
    var sendBtn  = document.getElementById('ssChatSend');
    var stopBtn  = document.getElementById('ssChatStop');
    var inputEl  = document.getElementById('ssChatInput');
    sendBtn.addEventListener('click', ssSendMessage);
    stopBtn.addEventListener('click', function () {
      browser.runtime.sendMessage({ action: 'cancelChatQuery', sessionId: chat.sessionId }).catch(function () {});
    });
    inputEl.addEventListener('keydown', function (e) {
      // When the "/" picker is open, drive it with the keyboard (arrows / Tab / Enter).
      if (ssPickerOpen()) {
        if (e.key === 'ArrowDown') { e.preventDefault(); ssPickerMove(1);  return; }
        if (e.key === 'ArrowUp')   { e.preventDefault(); ssPickerMove(-1); return; }
        if (e.key === 'Tab')       { e.preventDefault(); ssPickerMove(e.shiftKey ? -1 : 1); return; }
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ssPickerSelectCurrent(); return; }
        if (e.key === 'Escape')    { e.preventDefault(); ssHidePicker(); return; }
        return;
      }
      if (e.key === 'Escape') { ssHidePicker(); return; }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ssSendMessage(); }
    });
    inputEl.addEventListener('input', function () {
      ssAutoResize(inputEl);
      ssCheckPickerTrigger(inputEl);
    });
    document.addEventListener('click', function (e) {
      var picker = document.getElementById('ssCmdPicker');
      if (picker && !picker.contains(e.target) && e.target !== inputEl) ssHidePicker();
    });

    // Restore persistent chat state across view switches (panel HTML is rebuilt each time)
    ssRenderChips();
    ssUpdateActiveModel();
    ssLoadAgents();

    if (chat.history.length) {
      // Re-render existing conversation — skip greeting and Ollama check
      ssRerenderHistory();
      ssCheckOllama(); // still needed to know if send is available
      return;
    }

    ssCheckOllama();
    ssShowGreeting(getMessages().length > 0);

    setTimeout(function () { inputEl.focus(); }, 80);
  };

  // ── Picker (model + cloud provider selection via "/") ──────────────────────

  function ssCheckPickerTrigger(inputEl) {
    var val      = inputEl.value;
    var caret    = inputEl.selectionStart;
    var before   = val.slice(0, caret);
    var words    = before.split(/\s/);
    var lastWord = words[words.length - 1] || '';
    if (lastWord.startsWith('/')) {
      ssShowCombinedPicker(lastWord.slice(1).toLowerCase());
    } else {
      ssHidePicker();
    }
  }

  var MODEL_ICON  = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="10" height="7" rx="1.5"/><path d="M5 4V3a2 2 0 014 0v1"/><circle cx="5" cy="7.5" r=".8" fill="currentColor" stroke="none"/><circle cx="9" cy="7.5" r=".8" fill="currentColor" stroke="none"/></svg>';

  function ssShowCombinedPicker(filter) {
    var picker = document.getElementById('ssCmdPicker');
    if (!picker) return;

    var availModels = (chat.availableModels || []).slice();
    if (chat.model && availModels.indexOf(chat.model) === -1) availModels.unshift(chat.model);   // a saved name `ollama list` doesn't show
    var filtModels = filter
      ? availModels.filter(function (m) { return m.toLowerCase().includes(filter); })
      : availModels;

    // The cloud models the user added in Settings, each with its own key
    var cloudEntries = chat.cloudModels
      .map(function (m) { return { provider: m.provider, model: cloudModelLabel(m), id: 'm:' + m.id, modelId: m.id }; })
      .filter(function (e) { return !filter || (e.provider + ' ' + e.model).toLowerCase().includes(filter); });

    // Agents (Agent Hub personas), matched on name or /slug
    var filtAgents = (chat.agents || []).filter(function (a) {
      if (a.kind === 'action') return false;   // page actions run from their buttons, not the picker
      return !filter || a.name.toLowerCase().includes(filter) || a.slug.toLowerCase().includes(filter);
    });

    if (!filtModels.length && !cloudEntries.length && !filtAgents.length) { ssHidePicker(); return; }

    var agentsHtml = '';
    if (filtAgents.length) {
      agentsHtml += '<div class="ss-picker-section-header">Agents</div>';
      agentsHtml += filtAgents.slice(0, 8).map(function (a) {
        return '<div class="ss-cmd-option ss-agent-option" data-type="agent" data-agent="' + esc(a.id) + '">' +
          '<span class="ss-agent-emoji">' + esc(a.icon || '🤖') + '</span>' +
          '<span class="ss-co-name">' + esc(a.name) + ' <span class="ss-co-slug">/' + esc(a.slug) + '</span></span>' +
          (a.id === chat.selectedAgent ? '<span class="ss-co-count ss-co-active">active</span>' : '') +
          '</div>';
      }).join('');
    }

    var html = '';

    if (filtModels.length) {
      html += '<div class="ss-picker-section-header">Local (Ollama)</div>';
      html += filtModels.slice(0, 8).map(function (m) {
        var active = m === (chat.selectedModel || (chat.activeModel === 'ollama' ? chat.model : ''));
        return '<div class="ss-cmd-option" data-type="model" data-model="' + esc(m) + '">' +
          MODEL_ICON +
          '<span class="ss-co-name">' + esc(m) + '</span>' +
          (active ? '<span class="ss-co-count ss-co-active">active</span>' : '') +
          '</div>';
      }).join('');
    }

    // Cloud provider sections grouped by provider
    if (cloudEntries.length) {
      var byProvider = {};
      cloudEntries.forEach(function (e) {
        if (!byProvider[e.provider]) byProvider[e.provider] = [];
        byProvider[e.provider].push(e);
      });
      Object.keys(byProvider).forEach(function (p) {
        html += '<div class="ss-picker-section-header ss-picker-cloud-header">' +
          '<span class="ss-cloud-dot">☁</span> ' + (CLOUD_PROVIDER_NAMES[p] || p) + '</div>';
        html += byProvider[p].map(function (e) {
          var active = chat.selectedModel === e.id || (!chat.selectedModel && chat.activeModel === e.modelId);
          return '<div class="ss-cmd-option ss-cloud-option" data-type="model" data-model="' + esc(e.id) + '">' +
            MODEL_ICON +
            '<span class="ss-co-name">' + esc(e.model) + '</span>' +
            (active ? '<span class="ss-co-count ss-co-active">active</span>' : '') +
            '</div>';
        }).join('');
      });
    }

    // Show whichever the user still needs first: models until one is chosen (keeps "/ + Enter"
    // picking a model as before), then agents. Typing a filter always leads with agents.
    picker.innerHTML = (chat.selectedModel || filter) ? agentsHtml + html : html + agentsHtml;
    picker.style.display = 'block';

    picker.querySelectorAll('.ss-cmd-option').forEach(function (el, i) {
      el.addEventListener('click', function () { ssPickerActivate(el); });
      el.addEventListener('mousemove', function () {   // hover follows the keyboard highlight
        if (ssPickerIndex !== i) { ssPickerIndex = i; ssPickerHighlight(); }
      });
    });

    // Highlight the first option so Enter works immediately without a mouse.
    ssPickerIndex = 0;
    ssPickerHighlight();
  }

  // ── "/" picker keyboard navigation ─────────────────────────────────────────
  var ssPickerIndex = -1;

  function ssPickerOpen() {
    var picker = document.getElementById('ssCmdPicker');
    return !!(picker && picker.style.display !== 'none');
  }
  function ssPickerItems() {
    var picker = document.getElementById('ssCmdPicker');
    if (!picker) return [];
    return Array.prototype.slice.call(picker.querySelectorAll('.ss-cmd-option'));
  }
  function ssPickerHighlight() {
    var items = ssPickerItems();
    items.forEach(function (el, i) { el.classList.toggle('ss-co-highlight', i === ssPickerIndex); });
    if (ssPickerIndex >= 0 && items[ssPickerIndex] && items[ssPickerIndex].scrollIntoView) {
      items[ssPickerIndex].scrollIntoView({ block: 'nearest' });
    }
  }
  function ssPickerMove(delta) {
    var items = ssPickerItems();
    if (!items.length) return;
    ssPickerIndex = (ssPickerIndex + delta + items.length) % items.length;
    ssPickerHighlight();
  }
  function ssPickerActivate(el) {
    if (!el) return;
    var type = el.getAttribute('data-type');
    if (type === 'agent') ssSetAgentChip(el.getAttribute('data-agent'));
    else ssSetModelChip(el.getAttribute('data-model'));
    ssHidePicker();
    ssPickerClearSlash();
    if (type === 'agent') ssRunAgentNow();
  }

  /**
   * Picking an agent runs it: its own job (its description) is asked at once, so the user doesn't have to say what
   * the agent is for. A question already typed is left for the user to send; with no model chosen yet, the request
   * stays in the box and the model picker opens (ssSendMessage does that).
   */
  function ssRunAgentNow() {
    var agent = chat.selectedAgent ? ssFindAgent(chat.selectedAgent) : null;
    var inputEl = document.getElementById('ssChatInput');
    if (!agent || !inputEl || inputEl.value.trim() || window._ip.session().chat.busy) return;
    inputEl.value = agent.prompt || agent.description || agent.name;
    ssAutoResize(inputEl);
    ssSendMessage();
  }
  function ssPickerSelectCurrent() {
    var items = ssPickerItems();
    if (!items.length) { ssHidePicker(); return; }   // e.g. the "no tags yet" hint: Enter just closes it
    var el = (ssPickerIndex >= 0 && items[ssPickerIndex]) ? items[ssPickerIndex] : items[0];
    ssPickerActivate(el);
  }

  function ssPickerClearSlash() {
    var inputEl = document.getElementById('ssChatInput');
    if (inputEl) {
      inputEl.value = inputEl.value.replace(/[\/@]\S*$/, '').trimEnd();
      ssAutoResize(inputEl);
      inputEl.focus();
    }
  }

  function ssHidePicker() {
    var picker = document.getElementById('ssCmdPicker');
    if (picker) picker.style.display = 'none';
    ssPickerIndex = -1;
  }

  function ssSetAgentChip(agentId) {
    chat.selectedAgent = agentId || '';
    ssRenderChips();
  }

  function ssSetModelChip(modelName) {
    chat.selectedModel = modelName;
    ssRenderChips();
    ssUpdateActiveModel();
  }

  function ssRenderChips() {
    var chips = document.getElementById('ssModelChips');
    if (!chips) return;
    var html = '';
    var inputEl = document.getElementById('ssChatInput');
    var agent = chat.selectedAgent ? ssFindAgent(chat.selectedAgent) : null;
    if (inputEl) inputEl.placeholder = agent
      ? 'Ask ' + agent.name + ' anything — or type / to switch'
      : (featureAgents ? 'Type / for an agent or model' : 'Type / to pick a model') + ' — then ask about any of your email…';

    // The picked agent sits pinned at the start of the input: every question goes to it until it is removed.
    var pin = document.getElementById('ssAgentPin');
    if (pin) {
      pin.hidden = !agent;
      pin.innerHTML = agent
        ? '<span class="ss-agent-emoji">' + esc(agent.icon || '🤖') + '</span><span class="ss-agent-pin-name" title="' + esc(agent.description || agent.name) + '">' + esc(agent.name) + '</span>' +
          '<button type="button" class="ss-chip-remove ss-agent-remove" title="Stop using this agent" aria-label="Stop using ' + esc(agent.name) + '">&times;</button>'
        : '';
      var pinRemove = pin.querySelector('.ss-agent-remove');
      if (pinRemove) pinRemove.addEventListener('click', function () { chat.selectedAgent = ''; ssRenderChips(); if (inputEl) inputEl.focus(); });
      // the typed text starts after the pin, however long the agent's name is
      if (inputEl) inputEl.style.paddingLeft = agent ? ((pin.offsetWidth || agent.name.length * 7 + 46) + 16) + 'px' : '';   // hidden view: estimate
    }

    if (chat.selectedModel) {
      var chipProvider = ssParseModelChip(chat.selectedModel).provider;
      var chipLabel    = ssParseModelChip(chat.selectedModel).model;
      var isCloud = chipProvider !== 'ollama';
      var providerLabel = isCloud ? ' · ' + (CLOUD_PROVIDER_NAMES[chipProvider] || chipProvider) : '';
      html += '<span class="ss-model-chip' + (isCloud ? ' ss-cloud-chip' : '') + '">' +
        (isCloud
          ? '<span class="ss-cloud-dot-sm">☁</span>'
          : '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="1" y="3" width="10" height="7" rx="1.5"/><path d="M4 3V2a2 2 0 014 0v1"/><circle cx="4.5" cy="6.5" r=".7" fill="currentColor" stroke="none"/><circle cx="7.5" cy="6.5" r=".7" fill="currentColor" stroke="none"/></svg>') +
        esc(chipLabel) + '<span class="ss-chip-provider">' + esc(providerLabel) + '</span>' +
        '<button class="ss-chip-remove ss-model-remove" title="Remove">&times;</button>' +
        '</span>';
    }

    chips.innerHTML = html;

    var modelRemove = chips.querySelector('.ss-model-remove');
    if (modelRemove) modelRemove.addEventListener('click', function () {
      chat.selectedModel = ''; ssRenderChips(); ssUpdateActiveModel();
    });
  }

  // ── Model chip helpers ─────────────────────────────────────────────────────

  /** A model chip → { provider, model (label), missing }. 'm:<id>' is an added cloud model; older chats saved 'openai:gpt-4o'. */
  function ssParseModelChip(chip) {
    if (chip.indexOf('m:') === 0) {
      var m = cloudModelById(chip.slice(2));
      return m ? { provider: m.provider, model: cloudModelLabel(m), missing: false } : { provider: 'cloud', model: 'removed model', missing: true };
    }
    var old = chip.match(/^(openai|anthropic|google):(.+)$/);
    if (old) {
      var hit = chat.cloudModels.find(function (x) { return x.provider === old[1] && x.model === old[2]; });
      return { provider: old[1], model: old[2], missing: !hit };
    }
    return { provider: 'ollama', model: chip, missing: false };
  }

  // ── Ollama check ───────────────────────────────────────────────────────────

  function ssCheckOllama() {
    // Load AI settings (cloud provider config) alongside Ollama status
    browser.runtime.sendMessage({ action: 'getAISettings' }).then(function (s) {
      aisApply(s);
      ssUpdateActiveModel();
    }).catch(function () {});

    browser.runtime.sendMessage({ action: 'checkOllama' }).then(function (res) {
      chat.ollamaOk = res && res.available;
      if (!res || !res.available) {
        ssUpdateActiveModel();
        if (!chat.history.length && chat.activeModel === 'ollama') ssAppendSetupHint(true);
        return;
      }
      var models = res.models || [];
      chat.availableModels = models;

      // Use the saved preference if it's still in the available model list
      var savedModel = chat._savedOllamaModel || '';
      var picked = '';
      // A saved name is kept even when `ollama list` doesn't show it: Settings tested it before saving (e.g. a :cloud model).
      if (savedModel) {
        picked = savedModel;
      } else {
        // Auto-select by preference order
        var preferred = ['qwen3.5:27b', 'qwen2.5', 'qwen', 'llama3.2', 'llama3.1', 'llama3', 'phi4', 'gemma3', 'mistral'];
        for (var i = 0; i < preferred.length; i++) {
          var found = models.find(function (m) { return m.startsWith(preferred[i]); });
          if (found) { picked = found; break; }
        }
        if (!picked) picked = models[0] || '';
        // Persist the auto-selected model so graph indexing and other components can use it
        if (picked) {
          browser.runtime.sendMessage({ action: 'saveOllamaModel', model: picked }).catch(function () {});
        }
      }
      chat.model = picked;
      ssUpdateActiveModel();
      if (!picked && !chat.history.length && chat.activeModel === 'ollama') ssAppendSetupHint(true);
    }).catch(function () {
      chat.ollamaOk = false;
      ssUpdateActiveModel();
      if (!chat.history.length && chat.activeModel === 'ollama') ssAppendSetupHint(true);
    });
  }

  function ssUpdateActiveModel() {
    var el = document.getElementById('ssActiveModel');
    if (!el) return;
    // When a chip is selected, the chip itself communicates the active model
    if (chat.selectedModel) { el.style.display = 'none'; return; }

    // Show default active provider/model as muted indicator
    if (chat.activeModel !== 'ollama') {
      var am = cloudModelById(chat.activeModel);
      el.style.display = '';
      el.textContent = am ? '☁ ' + (CLOUD_PROVIDER_NAMES[am.provider] || am.provider) + ' · ' + cloudModelLabel(am) : '☁ model removed — pick one in Settings';
      el.className = 'ss-active-model ss-active-model-cloud';
      return;
    }
    var active = chat.model;
    if (!active) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.textContent = chat.ollamaOk === false ? 'Ollama offline' : active.split(':')[0];
    el.className = 'ss-active-model' + (chat.ollamaOk === false ? ' ss-active-model-warn' : '');
  }

  // ── Greeting ───────────────────────────────────────────────────────────────

  function ssShowGreeting(hasData) {
    var body = document.getElementById('ssChatMessages');
    if (!body) return;
    body.innerHTML = '';
    var greetingText = hasData
      ? 'Hi! Ask me about any of your email — I search all of it and read only the emails I need. Type <code>/</code> to ' + (featureAgents ? 'pick an agent or model' : 'switch AI model') + ', or start with one of these:'
      : 'Sync an account first — then come back here and ask about your email.\n\nInboxPie searches your mail on this device; only short excerpts of the emails it picks go to the AI model you choose.';
    var button = function (q) {
      return '<button type="button" class="ss-suggest"' + (q.action ? ' data-action="' + esc(q.action) + '"' : ' data-q="' + esc(q.text) + '"') + '>' + esc(q.label || q.text) + '</button>';
    };
    var suggest = hasData ? '<div class="ss-suggest-groups">' + SS_SUGGESTION_GROUPS.map(function (g) {
      return '<div class="ss-suggest-group"><div class="ss-suggest-title">' + esc(g.title) + '</div><div class="ss-suggest-row">' + g.items.map(button).join('') + '</div></div>';
    }).join('') + '</div>' : '';
    body.insertAdjacentHTML('beforeend', ssAssistantBubble(greetingText.replace(/\n/g, '<br>') + suggest));
  }

  /**
   * One click away from an answer, grouped by what people come to their inbox for. Money, orders and work questions
   * read what the emails say; clean-up and inbox questions are counted by the mailbox analytics, so they come back fast.
   */
  var SS_SUGGESTION_GROUPS = [
    { title: '💰 Money', items: [
      { label: 'Payment or renewal reminders', text: 'Show my payment and renewal reminders — what is due, how much, and when.' },
      { text: 'How much did I spend each month this year?' },
      { text: 'Which subscriptions am I paying for?' },
      { text: 'Any unusual or large charges this month?' },
    ] },
    { title: '🛍️ Orders & travel', items: [
      { text: 'Which of my orders are still on their way?' },
      { text: 'Any refunds I am still waiting for?' },
      { text: 'Do I have any trips coming up?' },
    ] },
    { title: '💼 Work & jobs', items: [
      { text: 'Which job applications have gone quiet?' },
      { text: 'Any interview invites I have not replied to?' },
    ] },
    { title: '🧹 Clean up', items: [
      { label: '✦ Clean up with AI', action: 'builtin:cleanup' },
      { text: 'Which newsletters do I never read?' },
      { text: 'What is taking up the most space?' },
    ] },
    { title: '📈 My inbox', items: [
      { text: 'Who emails me the most?' },
      { text: 'How has my email volume changed over the years?' },
    ] },
  ];
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.ss-suggest');
    if (!b) return;
    if (b.getAttribute('data-action')) { window._ip.runAgentAction(b.getAttribute('data-action')); return; }
    var inputEl = document.getElementById('ssChatInput');
    if (!inputEl || inputEl.disabled) return;
    inputEl.value = b.getAttribute('data-q');
    ssAutoResize(inputEl);
    ssSendMessage();
  });

  /**
   * The "… with AI" buttons on the analytics pages: open AgentChat on a fresh conversation (the model stays) and run
   * the action's defined prompt — the report lands there with its Review buttons. Nothing is pinned afterwards.
   */
  window._ip.runAgentAction = function (actionId) {
    if (window._ip.session().chat.busy) { if (window._ip.showToast) window._ip.showToast('Wait for the current answer, or press Stop.'); return; }
    var tab = document.querySelector('.tab.nav-item[data-view="smartsearch"]');
    if (tab) tab.click();
    browser.runtime.sendMessage({ action: 'listAgents' }).then(function (list) {
      chat.agents = Array.isArray(list) ? list : chat.agents;
      var a = ssFindAgent(actionId);
      if (!a || !a.prompt) return;
      chat.history = []; chat.sessionId = ssNewId(); chat.selectedAgent = '';
      var body = document.getElementById('ssChatMessages');
      if (body) body.innerHTML = '';
      ssRenderChips(); ssRenderSessionList();
      var inputEl = document.getElementById('ssChatInput');
      if (!inputEl) return;
      inputEl.value = a.prompt;
      ssAutoResize(inputEl);
      ssSendMessage({ agentId: actionId });
    }).catch(function () {});
  };

  function ssAppendSetupHint(hasData) {
    var body = document.getElementById('ssChatMessages');
    if (!body || !hasData) return;
    if (chat.ollamaOk === false) {
      body.insertAdjacentHTML('beforeend', [
        '<div class="ss-setup-card">',
          '<div class="ss-setup-title">Ollama not detected</div>',
          '<div class="ss-setup-steps">',
            '<div class="ss-setup-step"><span class="ss-step-num">1</span> Install Ollama from <code>ollama.com</code></div>',
            '<div class="ss-setup-step"><span class="ss-step-num">2</span> Run <code>ollama pull llama3.2</code></div>',
            '<div class="ss-setup-step"><span class="ss-step-num">3</span> Keep <code>ollama serve</code> running, then reload InboxPie</div>',
          '</div>',
        '</div>',
      ].join(''));
    } else if (chat.model === '') {
      body.insertAdjacentHTML('beforeend', [
        '<div class="ss-setup-card">',
          '<div class="ss-setup-title">No model found</div>',
          '<div class="ss-setup-steps">',
            '<div class="ss-setup-step">Run <code>ollama pull llama3.2</code> in your terminal, then reload.</div>',
          '</div>',
        '</div>',
      ].join(''));
    }
  }

  // ── Send & receive ─────────────────────────────────────────────────────────

  /** `opts.agentId`: ask this one question with an agent without pinning it (the page "… with AI" buttons). */
  function ssSendMessage(opts) {
    // The account's conversation, held HERE: a reply that lands after the user switched account is stored in ITS
    // chat, never in whichever one is open by then.
    var sess = window._ip.session().chat;
    var askAgent = (opts && typeof opts.agentId === 'string' && opts.agentId) || sess.selectedAgent || '';
    var acct = window._ip.activeAccountId;
    if (sess.busy) return;
    var inputEl = document.getElementById('ssChatInput');
    if (!inputEl) return;
    var text = inputEl.value.trim();
    if (!text) return;

    // No "/" pick: the default model from Settings answers. Ask for a pick only when there is no usable default.
    var hasDefault = chat.activeModel === 'ollama' ? !!(chat.ollamaOk && chat.model) : !!cloudModelById(chat.activeModel);
    if (!chat.selectedModel && !hasDefault) {
      var bodyG = document.getElementById('ssChatMessages');
      if (bodyG) bodyG.insertAdjacentHTML('beforeend', ssAssistantBubble(
        'Please choose a model before asking. Set a default in <strong>Settings → Cloud AI</strong> (Set as default), or type <code>/</code> to pick one for this chat. ' +
        '(Your question is kept; just select, then press Enter.)'));
      ssScrollToBottom();
      ssShowCombinedPicker('');   // open the picker to choose right away
      return;                      // keep the typed question
    }

    inputEl.value = '';
    ssAutoResize(inputEl);

    var body = document.getElementById('ssChatMessages');
    if (body) body.insertAdjacentHTML('beforeend', ssUserBubble(text, askAgent));
    ssScrollToBottom();

    // Determine effective provider + model
    // The main process resolves the model and its key; the page only checks it can be asked at all.
    var chipParsed = chat.selectedModel ? ssParseModelChip(chat.selectedModel) : null;
    var activeCloud = chat.activeModel !== 'ollama' ? cloudModelById(chat.activeModel) : null;
    var effectiveProvider = chipParsed ? chipParsed.provider : (chat.activeModel === 'ollama' ? 'ollama' : (activeCloud ? activeCloud.provider : 'cloud'));
    var effectiveModel    = chipParsed ? chipParsed.model : (effectiveProvider === 'ollama' ? chat.model : '');
    var cloudMissing      = chipParsed ? chipParsed.missing : (chat.activeModel !== 'ollama' && !activeCloud);

    // Guard: Ollama required for local, cloud key required for cloud
    if (effectiveProvider === 'ollama') {
      if (!chat.ollamaOk) {
        if (body) body.insertAdjacentHTML('beforeend', ssAssistantBubble('Ollama is not running. Start it with <code>ollama serve</code> and reload InboxPie.'));
        ssScrollToBottom(); return;
      }
      if (!effectiveModel) {
        if (body) body.insertAdjacentHTML('beforeend', ssAssistantBubble('No Ollama model found. Run <code>ollama pull llama3.2</code> in your terminal, then reload.'));
        ssScrollToBottom(); return;
      }
    } else {
      if (cloudMissing) {
        if (body) body.insertAdjacentHTML('beforeend', ssAssistantBubble(
          'That model is no longer set up. Add it again in <strong>Settings → Cloud AI</strong>, or pick another with <code>/</code>.'));
        ssScrollToBottom(); return;
      }
    }

    var typingId = 'ssTyping_' + Date.now();
    if (body) body.insertAdjacentHTML('beforeend', ssTypingBubble(typingId));
    ssUpdateTypingLabel(typingId, 'Thinking…');   // immediate feedback before any backend event
    ssScrollToBottom();

    if (!sess.sessionId) sess.sessionId = ssNewId();
    var sentSession = sess.sessionId;
    sess.busy = true;
    var sendBtn  = document.getElementById('ssChatSend');
    var stopBtn2 = document.getElementById('ssChatStop');
    var inputElQ = document.getElementById('ssChatInput');
    if (sendBtn)  { sendBtn.disabled = true; sendBtn.style.display = 'none'; }
    if (stopBtn2) stopBtn2.style.display = 'flex';
    if (inputElQ) inputElQ.disabled = true;

    // Subscribe to agentStep events while query is running — render them LIVE so the
    // user watches what the agent searches, what it found, and what it's deciding.
    var liveSteps = [];
    var streamedText = '';
    var reasoningText = '';
    // Kept on the session so a rebuilt chat page (you left and came back) can draw the bubble again (ssRerenderHistory).
    sess.live = { typingId: typingId, steps: liveSteps, text: '', reasoning: '' };
    var agentStepListener = function (ev) {
      if (!ev) return;
      if (ev.sessionId && ev.sessionId !== sentSession) return;   // another chat's progress (another account, or session)
      // Stream the model's answer tokens live so the user always sees progress.
      if (ev.action === 'agentToken') {
        streamedText += (ev.text || '');
        sess.live.text = streamedText;
        ssRenderStreamingAnswer(typingId, streamedText, reasoningText);
        return;
      }
      // Stream the model's reasoning (thinking models) into a muted area above the answer.
      if (ev.action === 'agentReasoning') {
        reasoningText += (ev.text || '');
        sess.live.reasoning = reasoningText;
        if (!streamedText) ssRenderStreamingAnswer(typingId, '', reasoningText);
        return;
      }
      if (ev.action !== 'agentStep' || !ev.label) return;
      var label = ev.label;
      var t = 'intent';
      if (ev.tool === 'think')                            t = 'think';
      else if (/^Found|^Validation|^Stats|^Semantic matches/i.test(label)) t = 'result';
      else if (/not built|No |error|fail/i.test(label))   t = 'error';
      else if (/^Retry|gap/i.test(label))                 t = 'retry';
      liveSteps.push({ type: t, label: label, detail: ev.detail });
      // Don't clobber a streaming answer/reasoning with the step list once tokens are flowing.
      if (!streamedText && !reasoningText) ssRenderLiveThinking(typingId, liveSteps);
    };
    browser.runtime.onMessage.addListener(agentStepListener);

    sess.history.push({ role: 'user', content: text, _agent: askAgent });

    browser.runtime.sendMessage({
      action:      'chatQuery',
      userMessage: text,
      sessionId:   sentSession,       // the main process keeps the transcript; it is the history
      accountId:   acct,              // refused if the active account is no longer this one
      model:    effectiveProvider === 'ollama' ? effectiveModel : undefined,
      modelChip: chat.selectedModel || undefined,
      agentId:  askAgent || undefined,
    }).then(function (res) {
      var typingEl = document.getElementById(typingId);
      if (typingEl) typingEl.remove();

      var widgetHtml   = (res && res.widgetHtml)    ? res.widgetHtml    : '';
      var htmlWidget   = (res && res.htmlWidget)    ? res.htmlWidget    : '';   // model-authored, sandboxed
      var answerText   = (res && res.answer_text)   ? res.answer_text   : 'No response.';
      var responseType = (res && res.response_type) ? res.response_type : 'text';
      var thinking     = (res && res.thinking)      ? res.thinking      : '';
      var agentSteps   = (res && res.agentSteps && res.agentSteps.length)
        ? res.agentSteps : buildFallbackSteps(res);

      // The user opened another chat while this one was thinking — the answer is saved with its own session.
      if (sess.sessionId !== sentSession) { ssLoadSessions(); return; }
      sess.history.push({
        role: 'assistant', content: answerText,
        _thinking: thinking, _steps: agentSteps,
        _responseType: responseType, _widgetHtml: widgetHtml, _htmlWidget: htmlWidget,
        _sources: (res && res.sources) || null,
        _selections: ssSelections(res),
      });
      // Draw it only if this account's chat is the one on screen (the panel may have been rebuilt meanwhile).
      body = window._ip.session().chat === sess ? document.getElementById('ssChatMessages') : null;

      if (body) {
        var thinkBlock = ssThinkingBlock(thinking, agentSteps);
        var bubbleHtml;
        if (htmlWidget && htmlWidget.trim()) {
          bubbleHtml = ssIframeWidgetBubble(htmlWidget, thinkBlock + ssWidgetProse(answerText));
        } else if (responseType === 'text') {
          bubbleHtml = ssAssistantBubble(thinkBlock + answerText);
        } else {
          bubbleHtml = ssWidgetBubble(thinkBlock + widgetHtml, answerText);
        }
        body.insertAdjacentHTML('beforeend', bubbleHtml + ssSourcesLink(sess.history[sess.history.length - 1], sess.history.length - 1));
        ssInitCharts(body);
      }

      if (body) {
        body.querySelectorAll('.sw-select-email[data-email]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var email = btn.getAttribute('data-email');
            if (window._ip && window._ip.openSenderReview) window._ip.openSenderReview(email);
          });
        });
      }
      ssScrollToBottom();
      ssLoadSessions();
    }).catch(function (err) {
      var typingEl = document.getElementById(typingId);
      if (typingEl) typingEl.remove();
      if (sess.sessionId === sentSession) {
        sess.history.pop();
        var errBody = window._ip.session().chat === sess ? document.getElementById('ssChatMessages') : null;
        if (errBody) errBody.insertAdjacentHTML('beforeend', ssAssistantBubble('Error: ' + esc(String(err && err.message ? err.message : err))));
      }
      ssScrollToBottom();
    }).finally(function () {
      try { browser.runtime.onMessage.removeListener(agentStepListener); } catch (_) {}
      sess.busy = false;
      sess.live = null;
      var btn  = document.getElementById('ssChatSend');
      var stop = document.getElementById('ssChatStop');
      if (stop) stop.style.display = 'none';
      if (btn)  { btn.style.display = ''; btn.disabled = false; }
      var inp = document.getElementById('ssChatInput');
      if (inp) { inp.disabled = false; inp.focus(); }
    });
  }

// "New chat": start a fresh session. The one you leave is already saved and stays in the sidebar.
  function ssClearChat() {
    if (chat.busy) { if (window._ip.showToast) window._ip.showToast('Wait for the answer, or press Stop.'); return; }
    chat.history = [];
    chat.sessionId = ssNewId();
    chat.selectedModel = '';
    chat.selectedAgent = '';
    var body = document.getElementById('ssChatMessages');
    if (body) body.innerHTML = '';
    ssRenderChips();
    ssUpdateActiveModel();
    ssRenderSessionList();
    ssShowGreeting(getMessages().length > 0);
  }

  // ── Chat history sidebar — this account's saved sessions ────────────────────

  function ssRelTime(sqliteUtc) {
    var t = Date.parse(String(sqliteUtc).replace(' ', 'T') + 'Z');
    if (isNaN(t)) return '';
    var mins = Math.round((Date.now() - t) / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + ' min ago';
    if (mins < 60 * 24) return Math.round(mins / 60) + ' h ago';
    return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }

  function ssRenderSessionList() {
    var el = document.getElementById('ssHistoryList');
    if (!el) return;
    var c = window._ip.session().chat;
    if (!c.sessions.length) {
      el.innerHTML = '<div class="ss-history-empty">Your chats with this account will appear here.</div>';
      return;
    }
    el.innerHTML = c.sessions.map(function (s) {
      return '<div class="ss-history-item' + (s.id === c.sessionId ? ' active' : '') + '" data-id="' + esc(s.id) + '" role="button" tabindex="0">' +
        '<div class="ss-history-title">' + (privacyOn() ? '••••••••' : esc(s.title || 'New chat')) + '</div>' +
        '<div class="ss-history-meta">' + esc(ssRelTime(s.updatedAt)) + ' · ' + Math.max(1, Math.round(s.messageCount / 2)) + ' question' + (s.messageCount > 2 ? 's' : '') + '</div>' +
        '<button type="button" class="ss-history-del" data-del="' + esc(s.id) + '" title="Delete this chat" aria-label="Delete this chat">&times;</button>' +
      '</div>';
    }).join('');
  }

  // Fetch the active account's session list. The reply belongs to the account that asked — dropped if the user switched.
  function ssLoadSessions() {
    var acct = window._ip.activeAccountId;
    browser.runtime.sendMessage({ action: 'listChatSessions' }).then(function (list) {
      if (window._ip.activeAccountId !== acct) return;
      window._ip.session().chat.sessions = Array.isArray(list) ? list : [];
      ssRenderSessionList();
    }).catch(function () {});
  }

  function ssOpenSession(id) {
    var c = window._ip.session().chat;
    if (id === c.sessionId) return;
    if (c.busy) { if (window._ip.showToast) window._ip.showToast('Wait for the answer, or press Stop.'); return; }
    var acct = window._ip.activeAccountId;
    browser.runtime.sendMessage({ action: 'getChatSession', sessionId: id }).then(function (s) {
      if (window._ip.activeAccountId !== acct || !s) return;
      c.sessionId = s.id;
      c.history = s.messages.map(function (m) {
        var meta = m.meta || {};
        return { role: m.role, content: m.content, _agent: meta.agentId || '', _thinking: meta.thinking || '', _steps: meta.steps || [],
                 _responseType: meta.responseType || 'text', _widgetHtml: meta.widgetHtml || '', _htmlWidget: meta.htmlWidget || '',
                 _sources: meta.sources || null, _selections: ssSelections(meta) };
      });
      c.selectedAgent = s.agentId || '';
      if (s.modelChip) chat.selectedModel = s.modelChip;    // the model is global; reuse the one this chat last used
      ssRerenderHistory();
      ssRenderChips();
      ssUpdateActiveModel();
      ssRenderSessionList();
    }).catch(function (err) {
      if (window._ip.showToast) window._ip.showToast('Could not open that chat: ' + (err && err.message ? err.message : err), { kind: 'error' });
    });
  }

  function ssDeleteSession(id) {
    if (!window.confirm('Delete this chat? It is removed from this computer.')) return;
    var acct = window._ip.activeAccountId;
    browser.runtime.sendMessage({ action: 'deleteChatSession', sessionId: id }).then(function () {
      if (window._ip.activeAccountId !== acct) return;
      var c = window._ip.session().chat;
      c.sessions = c.sessions.filter(function (s) { return s.id !== id; });
      if (c.sessionId === id) { c.busy = false; ssClearChat(); } else { ssRenderSessionList(); }
    }).catch(function () {});
  }

  function ssClearAllSessions() {
    if (!window.confirm('Delete all chats for this account? They are removed from this computer.')) return;
    var acct = window._ip.activeAccountId;
    browser.runtime.sendMessage({ action: 'clearChatSessions' }).then(function () {
      if (window._ip.activeAccountId !== acct) return;
      window._ip.session().chat.sessions = [];
      window._ip.session().chat.busy = false;
      ssClearChat();
    }).catch(function () {});
  }

  function ssWireHistoryPanel() {
    var layout = document.getElementById('ssLayout');
    var toggle = document.getElementById('ssHistoryToggle');
    var list   = document.getElementById('ssHistoryList');
    if (!layout || !toggle || !list) return;
    function setHidden(hidden) {
      layout.classList.toggle('ss-history-hidden', hidden);
      toggle.classList.toggle('active', !hidden);
      toggle.title = hidden ? 'Show chat history' : 'Hide chat history';
      try { localStorage.setItem('ss-history-hidden', hidden ? '1' : '0'); } catch (e) { /* private mode */ }
    }
    var saved = null;
    try { saved = localStorage.getItem('ss-history-hidden'); } catch (e) { /* private mode */ }
    setHidden(saved === null ? window.innerWidth < 1100 : saved === '1');
    toggle.addEventListener('click', function () { setHidden(!layout.classList.contains('ss-history-hidden')); });

    list.addEventListener('click', function (e) {
      var del  = e.target.closest('[data-del]');
      if (del) { e.stopPropagation(); ssDeleteSession(del.getAttribute('data-del')); return; }
      var item = e.target.closest('.ss-history-item');
      if (item) ssOpenSession(item.getAttribute('data-id'));
    });
    list.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var item = e.target.closest('.ss-history-item');
      if (item && e.target === item) { e.preventDefault(); ssOpenSession(item.getAttribute('data-id')); }
    });
    document.getElementById('ssHistoryClear').addEventListener('click', ssClearAllSessions);
  }

  // ── Bubble HTML helpers ────────────────────────────────────────────────────

  /** A question; asked through an agent, it carries that agent's badge so the thread shows who answered what. */
  function ssUserBubble(text, agentId) {
    var agent = agentId ? ssFindAgent(agentId) : null;
    var badge = agent ? '<span class="ss-user-agent" title="Asked with ' + esc(agent.name) + '">' + esc(agent.icon || '🤖') + ' ' + esc(agent.name) + '</span>' : '';
    return '<div class="ss-bubble ss-bubble-user"><div class="ss-bubble-inner">' + badge + esc(text) + '</div></div>';
  }

  var SS_BOT_AVATAR = [
    '<div class="ss-bubble-avatar">',
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">',
        '<rect x="3" y="6" width="14" height="10" rx="2"/>',
        '<path d="M7 6V4.5a3 3 0 016 0V6"/>',
        '<circle cx="8" cy="11" r="1" fill="currentColor" stroke="none"/>',
        '<circle cx="12" cy="11" r="1" fill="currentColor" stroke="none"/>',
      '</svg>',
    '</div>',
  ].join('');

  // ── Sources: the emails behind an answer, so it can be checked ───────────────────────────────────────────────
  /** An answer's review groups; older answers carried one plain `selection`. */
  function ssSelections(o) {
    if (o && Array.isArray(o.selections) && o.selections.length) return o.selections;
    if (o && o.selection && o.selection.ids && o.selection.ids.length) return [{ label: o.selection.label || 'Selected by the agent', ids: o.selection.ids, needsCare: false, stats: null }];
    return null;
  }

  function ssFmtBytes(b) {
    b = Number(b || 0);
    return b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GB' : b >= 1048576 ? Math.round(b / 1048576) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
  }
  function ssMonth(ms) { return ms ? new Date(ms).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : ''; }

  /**
   * The report an agent's answer ends with: a strip of totals, then one card per group it put up for review — how many
   * emails, how much space, how much is unread, the date range and who sends them, with a Review button each. Every
   * number here was counted in the main process (analytics/index.ts groupStats), never written by the model.
   * Groups the agent marked needs-care sit apart and are left out of "Review all".
   */
  function ssReportHtml(msg, idx) {
    var groups = msg && msg._selections;
    if (!groups || !groups.length) return '';
    var safe = groups.filter(function (g) { return !g.needsCare; });
    var careCount = groups.length - safe.length;
    var union = {};
    safe.forEach(function (g) { g.ids.forEach(function (id) { union[id] = 1; }); });
    var unionN = Object.keys(union).length;
    var biggest = Math.max.apply(null, groups.map(function (g) { return g.ids.length; }).concat([1]));
    var dEmail = function (e) { return window._ip.displayEmail ? window._ip.displayEmail(e) : e; };

    var cards = groups.map(function (g, gi) {
      var st = g.stats, n = g.ids.length;
      var unreadPct = st && st.emails ? Math.round((st.unread / st.emails) * 100) : null;
      var meta = st ? [st.senders > 1 ? fmtNum(st.senders) + ' senders' : '', ssFmtBytes(st.size), unreadPct != null ? unreadPct + '% unread' : '', st.oldest ? ssMonth(st.oldest) + (ssMonth(st.newest) !== ssMonth(st.oldest) ? ' – ' + ssMonth(st.newest) : '') : '']
        .filter(Boolean) : [];
      // Each sender is a way in: click one to review just its emails from this group.
      var top = st && st.topSenders ? st.topSenders.slice(0, 3) : [];
      var more = st && st.senders > top.length ? st.senders - top.length : 0;
      var senders = top.map(function (t) {
        return '<button type="button" class="ss-rep-sender" data-sel-idx="' + idx + '" data-group="' + gi + '" data-sender="' + esc(t.sender) + '" title="Review the ' + fmtNum(t.count) + ' from ' + esc(dEmail(t.sender)) + '">' +
          '<span class="ss-rep-sender-name">' + esc(t.name || dEmail(t.sender)) + '</span><b>' + fmtNum(t.count) + '</b></button>';
      }).join('') + (more ? '<button type="button" class="ss-rep-sender ss-rep-more" data-sel-idx="' + idx + '" data-group="' + gi + '">+ ' + fmtNum(more) + ' more sender' + (more === 1 ? '' : 's') + '</button>' : '');
      // Fixed slots (subgrid rows in the CSS), so every card's count, bar, senders and button line up across the row.
      return '<div class="ss-rep-card' + (g.needsCare ? ' ss-rep-care' : '') + '">' +
        '<div class="ss-rep-card-top">' + (g.needsCare ? '<span class="ss-rep-badge">Check yourself</span>' : '') + '<span class="ss-rep-label" title="' + esc(g.label) + '">' + esc(g.label) + '</span></div>' +
        '<div class="ss-rep-count">' + fmtNum(n) + '<small> email' + (n === 1 ? '' : 's') + '</small></div>' +
        '<div class="ss-rep-bar"><span style="width:' + Math.max(3, Math.round((n / biggest) * 100)) + '%"></span></div>' +
        '<div class="ss-rep-meta">' + meta.map(function (x) { return '<span>' + esc(x) + '</span>'; }).join('<i aria-hidden="true"> · </i>') + '</div>' +
        '<div class="ss-rep-senders">' + senders + '</div>' +
        '<button type="button" class="ss-rep-review" data-sel-idx="' + idx + '" data-group="' + gi + '">Review this group</button>' +
      '</div>';
    }).join('');

    return '<div class="ss-report">' +
      '<div class="ss-rep-head">' +
        '<div class="ss-rep-kpis">' +
          '<div class="ss-rep-kpi"><span>' + fmtNum(safe.length) + '</span><label>group' + (safe.length === 1 ? '' : 's') + ' to review</label></div>' +
          '<div class="ss-rep-kpi"><span>' + fmtNum(unionN) + '</span><label>emails in them</label></div>' +
          (careCount ? '<div class="ss-rep-kpi ss-rep-kpi-care"><span>' + fmtNum(careCount) + '</span><label>to check yourself</label></div>' : '') +
        '</div>' +
        (safe.length ? '<button type="button" class="ss-rep-review ss-rep-review-all" data-sel-idx="' + idx + '" data-group="all">Review all ' + fmtNum(unionN) + '</button>' : '') +
      '</div>' +
      '<div class="ss-rep-cards">' + cards + '</div>' +
      '<div class="ss-rep-foot">Nothing has been moved or deleted. Review groups the emails by these cards; check what to keep, then move or delete.</div>' +
    '</div>';
  }

  function ssSourcesLink(msg, idx) {
    var src = msg && msg._sources;
    var report = ssReportHtml(msg, idx);
    if (!src || !src.items || !src.items.length) return report;
    var n = src.items.length;
    var label = src.kind === 'counted'
      ? 'View sources · ' + fmtNum(n) + ' email' + (n === 1 ? '' : 's') + ' counted'
      : 'View sources · ' + fmtNum(n) + ' email' + (n === 1 ? '' : 's') + ' found';
    return report + '<div class="ss-sources-row"><button type="button" class="ss-sources-link" data-src-idx="' + idx + '">' +
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4.5h12v11H4z"/><path d="M4 5l6 5 6-5"/></svg>' +
      label + '</button></div>';
  }

  document.addEventListener('click', function (e) {
    var link = e.target.closest && e.target.closest('.ss-sources-link');
    if (!link) return;
    var msg = chat.history[Number(link.getAttribute('data-src-idx'))];
    if (msg && msg._sources) ssOpenSources(msg._sources);
  });

  // The report's ways into Review: "Review all" (grouped by the agent's groups), one group (grouped by its senders),
  // or one sender of a group (just those emails).
  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('.ss-rep-review, .ss-rep-sender');
    if (!btn) return;
    var msg = chat.history[Number(btn.getAttribute('data-sel-idx'))];
    var groups = msg && msg._selections;
    if (!groups || !window._ip.reviewIds) return;
    var which = btn.getAttribute('data-group');
    var picked = which === 'all' ? groups.filter(function (g) { return !g.needsCare; }) : [groups[Number(which)]].filter(Boolean);
    var sender = btn.getAttribute('data-sender');
    if (sender && picked[0]) {
      // the group's emails from this sender — the senders of loaded mail are known on this page
      var from = {};
      (window._ip.messages || []).forEach(function (m) { if (m.senderEmail === sender) from[String(m.id)] = 1; });
      var g0 = picked[0], name = (g0.stats && (g0.stats.topSenders || []).filter(function (t) { return t.sender === sender; })[0] || {}).name || sender;
      picked = [{ label: g0.label + ' · ' + name, needsCare: g0.needsCare, ids: g0.ids.filter(function (id) { return from[String(id)]; }) }];
    }
    var seen = {}, ids = [];
    picked.forEach(function (g) { g.ids.forEach(function (id) { if (!seen[id]) { seen[id] = 1; ids.push(id); } }); });
    // one group opens already expanded at its senders; one sender lists its emails; "Review all" shows the groups
    var r = window._ip.reviewIds(ids, { groups: picked, groupBy: sender ? 'none' : 'agent', expand: which !== 'all' && !sender });
    if (r.missing && window._ip.showToast) {
      window._ip.showToast(r.selected
        ? r.missing.toLocaleString() + ' of these are in folders not loaded on this page — load them to review all.'
        : 'These emails are in folders not loaded on this page.');
    }
  });

  var SS_SRC_MAX_ROWS = 3000;   // shortcut: the list is not virtualised; past this many rows it says how many are hidden

  /**
   * The sources window: every email behind the answer, grouped as it was counted (with the value read from it), or in
   * search order for a found answer. Click a row to read the email beside the list; "Select for review" hands them
   * to the review dialog.
   */
  function ssOpenSources(src, onlyGroup) {
    var old = document.getElementById('ssSourcesModal');
    if (old) old.remove();
    var overlay = document.createElement('div');
    overlay.id = 'ssSourcesModal';
    overlay.className = 'modal-overlay';
    var counted = src.kind === 'counted';
    var n = src.items.length;
    overlay.innerHTML =
      '<div class="modal-box ss-src-modal">' +
        '<div class="ss-src-head">' +
          '<div><h3>Sources</h3><p>' + (counted
            ? fmtNum(n) + ' email' + (n === 1 ? '' : 's') + ' went into this answer' +
              (src.considered && src.considered > n ? ' — ' + fmtNum(src.considered) + ' were looked at; the rest had nothing to count' : '') +
              '. Each one is listed under the group it was counted in, with the value read from it.'
            : 'The ' + fmtNum(n) + ' email' + (n === 1 ? '' : 's') + ' the search gave the AI to answer from, most relevant first.' +
              (function () { var k = src.items.filter(function (it) { return /meaning/.test(it.value || ''); }).length; return k ? ' ' + fmtNum(k) + ' found by meaning (Deep search).' : ''; })()) + '</p></div>' +
          '<button type="button" class="ic-close-btn" data-src-close aria-label="Close"><svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M1 1l12 12M13 1L1 13"/></svg></button>' +
        '</div>' +
        '<div class="ss-src-tools">' +
          '<span class="ss-src-only" id="ssSrcOnly" hidden></span>' +
          '<input type="text" class="search-input" id="ssSrcSearch" placeholder="Filter by subject, sender or value…">' +
          '<button type="button" class="btn btn-secondary" id="ssSrcSelect">Select these for review</button>' +
        '</div>' +
        '<div class="ss-src-body"><div class="ss-src-list" id="ssSrcList"><div class="ss-src-empty">Loading…</div></div>' +
          '<div class="sr-pane ss-src-pane" id="ssSrcPane" hidden><div class="vb-detail" id="ssSrcPaneBody"></div></div></div>' +
      '</div>';
    document.body.appendChild(overlay);
    var close = function () { overlay.remove(); document.removeEventListener('keydown', onKey); };
    var onKey = function (e) { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('click', function (e) { if (e.target === overlay || e.target.closest('[data-src-close]')) close(); });

    var ids = src.items.map(function (it) { return it.id; });
    browser.runtime.sendMessage({ action: 'getSourceMails', ids: ids }).then(function (rows) {
      var byId = {};
      (rows || []).forEach(function (r) { byId[r.id] = r; });
      var list = overlay.querySelector('#ssSrcList'), openId = null, collapsed = {};
      // Opened from a chart: only the clicked group (a composite group matches on any of its parts).
      var only = counted && onlyGroup ? onlyGroup : null;
      var inOnly = function (it) { return !only || it.group === only || String(it.group || '').split(' · ').indexOf(only) >= 0; };
      var onlyChip = overlay.querySelector('#ssSrcOnly');
      function paintOnly() {
        onlyChip.hidden = !only;
        if (only) onlyChip.innerHTML = 'Showing <strong>' + esc(only) + '</strong> <button type="button" data-src-all title="Show every group">Show all</button>';
      }
      onlyChip.addEventListener('click', function (e) { if (e.target.closest('[data-src-all]')) { only = null; paintOnly(); paint(); } });
      paintOnly();
      var missing = ids.filter(function (id) { return !byId[id]; }).length;

      function rowHtml(it) {
        var m = byId[it.id];
        if (!m) return '';
        var who = privacyOn() ? '••••••••' : esc(m.senderName || displayEmail(m.sender));
        var subj = privacyOn() ? '••••••••' : esc(m.subject || '(No Subject)');
        return '<div class="ss-src-row' + (openId === it.id ? ' open' : '') + '" data-id="' + esc(it.id) + '">' +
          '<div class="ss-src-main"><div class="ss-src-subj">' + subj + '</div>' +
            '<div class="ss-src-meta">' + who + ' · ' + esc(brFormatDate(m.date)) + ' · ' + esc(displayFolderName(m.folder) || m.folder || '') + '</div></div>' +
          (!counted && /meaning/.test(it.value || '')
            ? '<span class="ds-chip ds-found" title="Found by Deep search: it matched the question by meaning' + (/words/.test(it.value) ? ', and by its words too' : '') + '">' + (window._ip.dsSparkle || '') + 'Found by meaning</span>'
            : it.value ? '<span class="ss-src-value" title="' + (counted ? 'Value read from this email' : '') + '">' + esc(it.value) + '</span>' : '') +
        '</div>';
      }
      function paint() {
        var q = overlay.querySelector('#ssSrcSearch').value.trim().toLowerCase();
        var match = function (it) {
          var m = byId[it.id];
          if (!m || !inOnly(it)) return false;
          return !q || (m.subject + ' ' + m.sender + ' ' + m.senderName + ' ' + (it.value || '') + ' ' + (it.group || '')).toLowerCase().indexOf(q) >= 0;
        };
        var shown = 0, html = '';
        if (counted) {
          var groups = [], at = {};
          src.items.forEach(function (it) {
            if (!match(it)) return;
            var g = it.group || '—';
            if (!(g in at)) { at[g] = groups.length; groups.push({ label: g, items: [] }); }
            groups[at[g]].items.push(it);
          });
          groups.forEach(function (g) {
            var shut = !!collapsed[g.label];
            html += '<button type="button" class="ss-src-group' + (shut ? ' shut' : '') + '" data-group="' + esc(g.label) + '">' +
              '<span class="br-group-chev"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8l4 4 4-4"/></svg></span>' +
              '<span class="ss-src-group-label">' + esc(g.label) + '</span><span class="ss-src-group-count">' + fmtNum(g.items.length) + '</span></button>';
            if (!shut) g.items.forEach(function (it) { if (shown++ < SS_SRC_MAX_ROWS) html += rowHtml(it); });
          });
        } else {
          src.items.forEach(function (it) { if (match(it) && shown++ < SS_SRC_MAX_ROWS) html += rowHtml(it); });
        }
        if (shown > SS_SRC_MAX_ROWS) html += '<div class="ss-src-empty">' + fmtNum(shown - SS_SRC_MAX_ROWS) + ' more not shown — filter to narrow the list.</div>';
        if (missing) html += '<div class="ss-src-empty">' + fmtNum(missing) + ' email' + (missing === 1 ? ' is' : 's are') + ' no longer stored (deleted since this answer).</div>';
        list.innerHTML = html || '<div class="ss-src-empty">No emails match.</div>';
      }
      paint();
      overlay.querySelector('#ssSrcSearch').addEventListener('input', paint);
      list.addEventListener('click', function (e) {
        var g = e.target.closest('.ss-src-group');
        if (g) { var k = g.getAttribute('data-group'); collapsed[k] = !collapsed[k]; paint(); return; }
        var row = e.target.closest('.ss-src-row');
        if (!row) return;
        var m = byId[row.getAttribute('data-id')];
        openId = m.id;
        list.querySelectorAll('.ss-src-row').forEach(function (r) { r.classList.toggle('open', r === row); });
        overlay.querySelector('#ssSrcPane').hidden = false;
        overlay.querySelector('.ss-src-modal').classList.add('reading');
        brReadInto(overlay.querySelector('#ssSrcPaneBody'), {
          id: m.id, subject: m.subject, senderName: m.senderName, senderEmail: m.sender, domain: m.domain, date: m.date, size: m.size,
        }, function () { return openId === m.id && document.body.contains(overlay); });
      });
      overlay.querySelector('#ssSrcSelect').addEventListener('click', function () {
        var sel = window._ip.selectedIds, added = 0;
        src.items.forEach(function (it) { if (byId[it.id] && inOnly(it) && !sel.has(it.id)) { sel.add(it.id); added++; } });
        window._ip.selectionChanged();
        if (window._ip.showToast) window._ip.showToast(fmtNum(added) + ' email' + (added === 1 ? '' : 's') + ' added to the selection — open the floating pill to review them.');
      });
    }).catch(function (err) {
      overlay.querySelector('#ssSrcList').innerHTML = '<div class="ss-src-empty">Couldn\'t load the sources: ' + esc(err && err.message || String(err)) + '</div>';
    });
  }

  function ssAssistantBubble(htmlContent) {
    return '<div class="ss-bubble ss-bubble-assistant">' + SS_BOT_AVATAR +
      '<div class="ss-bubble-inner ss-bubble-prose">' + htmlContent + '</div></div>';
  }

  function ssWidgetBubble(widgetHtml, proseText) {
    if (!widgetHtml || !widgetHtml.trim()) return ssAssistantBubble(proseText);
    return '<div class="ss-bubble ss-bubble-assistant ss-bubble-widget">' + SS_BOT_AVATAR +
      '<div class="ss-bubble-body">' + widgetHtml + '</div></div>';
  }

  // ── MCP-UI style sandboxed HTML widget ─────────────────────────────────────
  // The model authors an HTML fragment; we render it inside a null-origin
  // <iframe sandbox="allow-scripts"> with a strict CSP (no network, no same-origin),
  // so it is fully isolated from the app and cannot phone home (privacy-first).

  var ssFrameSeq = 0;

  function ssWidgetProse(text) {
    if (!text) return '';
    return '<div class="ss-widget-prose">' + esc(text).replace(/\n/g, '<br>') + '</div>';
  }

  function ssEscAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }

  function ssWidgetThemeVars() {
    var cs = getComputedStyle(document.documentElement);
    function v(name, fb) { var x = cs.getPropertyValue(name); return (x && x.trim()) || fb; }
    return '--w-fg:' + v('--text-primary', '#e6e9ef') + ';' +
           '--w-muted:' + v('--text-muted', '#8892aa') + ';' +
           '--w-accent:' + v('--accent', '#6f8bff') + ';' +
           '--w-card:' + v('--bg-secondary', '#171b24') + ';' +
           '--w-border:' + v('--border', '#2a3040') + ';';
  }

  function ssBuildWidgetDoc(rawHtml, frameId) {
    var csp = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; " +
              "script-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'";
    return '<!doctype html><html><head>' +
      '<meta http-equiv="Content-Security-Policy" content="' + csp + '">' +
      '<style>' +
        ':root{' + ssWidgetThemeVars() + '}' +
        '*{box-sizing:border-box;max-width:100%}' +
        'html,body{margin:0;padding:0;background:transparent}' +
        // Generous, consistent padding + a sane base size so widgets never look cramped.
        'body{color:var(--w-fg);font:13px/1.55 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;padding:18px 20px}' +
        // Cap typography regardless of what the model emits (defends against giant inline fonts).
        'h1,h2,h3{margin:0 0 8px;line-height:1.25;font-weight:650}' +
        'h1{font-size:18px}h2{font-size:16px}h3{font-size:14px}' +
        'p{margin:0 0 8px}' +
        'ul,ol{margin:0 0 8px;padding-left:18px}li{margin:2px 0}' +
        // KPI / headline number — the model should use class="kpi"; cap the size hard.
        '.kpi,.headline{font-size:22px;font-weight:700;line-height:1.2;margin:2px 0 10px;color:var(--w-fg)}' +
        '.label,.eyebrow{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--w-muted);margin-bottom:2px}' +
        'table{border-collapse:collapse;width:100%;font-size:13px;margin-top:6px}' +
        'th,td{padding:7px 10px;border-bottom:1px solid var(--w-border);text-align:left;vertical-align:top}' +
        'th{color:var(--w-muted);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.03em}' +
        'td:nth-child(2),th:nth-child(2){white-space:nowrap}' +
        'a{color:var(--w-accent)}' +
      '</style></head><body>' + rawHtml +
      // Self-report content height, but guard hard against a resize feedback loop:
      // measure body.scrollHeight (content, NOT the viewport-inclusive documentElement),
      // only post when it CHANGES, debounce via rAF, and cap total posts as a backstop.
      '<script>(function(){var ID="' + frameId + '",last=-1,posts=0,pending=false;' +
        'function measure(){return document.body?Math.ceil(document.body.scrollHeight):0;}' +
        'function post(){pending=false;var h=measure();if(h===last)return;last=h;if(++posts>80)return;' +
        'parent.postMessage({type:"ss-widget-height",id:ID,height:h},"*");}' +
        'function schedule(){if(pending)return;pending=true;(window.requestAnimationFrame||setTimeout)(post);}' +
        'window.addEventListener("load",schedule);setTimeout(schedule,30);setTimeout(schedule,300);setTimeout(schedule,1000);' +
        'if(window.ResizeObserver){new ResizeObserver(schedule).observe(document.body);}})();<\/script>' +
      '</body></html>';
  }

  function ssIframeWidgetBubble(rawHtml, headerHtml) {
    var id  = 'sw-frame-' + (++ssFrameSeq);
    var doc = ssBuildWidgetDoc(rawHtml, id);
    return '<div class="ss-bubble ss-bubble-assistant ss-bubble-widget">' + SS_BOT_AVATAR +
      '<div class="ss-bubble-body">' + (headerHtml || '') +
        '<iframe class="ss-widget-frame" id="' + id + '" sandbox="allow-scripts" ' +
        'referrerpolicy="no-referrer" srcdoc="' + ssEscAttr(doc) + '"></iframe>' +
      '</div></div>';
  }

  // Size sandboxed widget iframes from their self-reported content height (once).
  // Apply only when the height actually changes — this is the other half of the
  // feedback-loop guard: a no-op resize never re-triggers the iframe's observer.
  if (!window.__ssWidgetHeightWired) {
    window.__ssWidgetHeightWired = true;
    window.addEventListener('message', function (e) {
      var d = e && e.data;
      if (!d || d.type !== 'ss-widget-height' || !d.id) return;
      var f = document.getElementById(d.id);
      if (!f) return;
      var nh = Math.min(1200, Math.max(40, (d.height || 0) + 4));
      if (String(nh) === f.dataset.h) return;
      f.dataset.h = String(nh);
      f.style.height = nh + 'px';
    });
  }

  function ssTypingBubble(id) {
    return '<div class="ss-bubble ss-bubble-assistant" id="' + id + '">' + SS_BOT_AVATAR +
      '<div class="ss-bubble-inner ss-typing">' +
        '<span class="ss-typing-dots"><span></span><span></span><span></span></span>' +
        '<span class="ss-typing-label" id="' + id + '_label"></span>' +
      '</div></div>';
  }

  function ssUpdateTypingLabel(id, label) {
    var el = document.getElementById(id + '_label');
    if (el) el.textContent = label;
  }

  // Live, streaming view of the agent's steps inside the pending bubble.
  function ssRenderLiveThinking(typingId, steps) {
    var el = document.getElementById(typingId);
    if (!el) return;
    var inner = el.querySelector('.ss-bubble-inner');
    if (!inner) return;
    inner.classList.remove('ss-typing');
    inner.classList.add('ss-live-thinking');
    var rows = steps.map(ssThinkStepHtml).join('');
    inner.innerHTML =
      '<div class="ss-live-head">' +
        '<span class="ss-typing-dots"><span></span><span></span><span></span></span>' +
        '<span class="ss-live-title">Thinking…</span>' +
      '</div>' +
      '<div class="ss-live-steps">' + rows + '</div>';
    ssScrollToBottom();
  }

  // Stream the model's answer (and reasoning, for thinking models) into the pending bubble.
  function ssRenderStreamingAnswer(typingId, raw, reasoning) {
    var el = document.getElementById(typingId);
    if (!el) return;
    var inner = el.querySelector('.ss-bubble-inner');
    if (!inner) return;
    // Strip any inline <think> tags from the answer text (separate reasoning is handled below).
    var clean = String(raw || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/<think>[\s\S]*$/i, '')
      .trim();
    inner.classList.remove('ss-typing', 'ss-live-thinking');
    inner.classList.add('ss-bubble-prose', 'ss-streaming');

    var html = '';
    var reason = String(reasoning || '').trim();
    if (reason && !clean) {
      // Reasoning phase — show the FULL thinking in a self-scrolling box (no tail-slicing,
      // which made lines shift). The box scrolls to its own bottom below.
      html = '<details class="ss-stream-reason" open><summary>Reasoning…</summary>' +
        '<div class="ss-stream-reason-body" id="' + typingId + '_reason">' + esc(reason).replace(/\n/g, '<br>') + '</div></details>';
    } else if (clean) {
      // Answer phase — collapse reasoning (if any) above the answer.
      if (reason) html += '<details class="ss-stream-reason"><summary>Reasoning</summary>' +
        '<div class="ss-stream-reason-body">' + esc(reason).replace(/\n/g, '<br>') + '</div></details>';
      html += '<div class="ss-stream-answer">' + esc(clean).replace(/\n/g, '<br>') + '<span class="ss-cursor"></span></div>';
    } else {
      html = '<span class="ss-stream-think">Thinking<span class="ss-cursor"></span></span>';
    }
    inner.innerHTML = html;
    // Keep the reasoning box pinned to its newest line (append, never "reverse").
    var rbox = document.getElementById(typingId + '_reason');
    if (rbox) rbox.scrollTop = rbox.scrollHeight;
    ssScrollToBottom();
  }

  function buildFallbackSteps(res) {
    var steps = [];
    if (!res) return steps;
    if (res.intent && res.intent !== 'error' && res.intent !== 'general') {
      steps.push({ type: 'intent', label: 'Intent', detail: res.intent });
    }
    if (res.rows !== undefined) {
      steps.push({ type: 'result', label: 'Result', detail: res.rows.length + ' row(s) returned' });
    }
    if (res.error) steps.push({ type: 'error', label: 'Error', detail: res.error });
    return steps;
  }

  var SS_THINK_ICONS = {
    think:  '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M7 1.5a3.5 3.5 0 012.8 5.6V8.5a.5.5 0 01-.5.5h-4.6a.5.5 0 01-.5-.5V7.1A3.5 3.5 0 017 1.5z"/><path d="M5.5 9v.5a1.5 1.5 0 003 0V9"/></svg>',
    intent: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="7" cy="7" r="5"/><circle cx="7" cy="7" r="2" fill="currentColor" stroke="none"/></svg>',
    sql:    '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><rect x="1.5" y="2.5" width="11" height="9" rx="1.5"/><path d="M4 5.5h2M4 7.5h6M4 9.5h4"/></svg>',
    result: '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7l3 3 6-6"/></svg>',
    retry:  '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M2 7a5 5 0 001 3M12 7a5 5 0 00-1-3M4 12.5l-1.5-2.5 2.5-.5"/></svg>',
    error:  '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M7 2l5.5 9.5H1.5L7 2z"/><path d="M7 5.5v2.5M7 9.5h.01"/></svg>',
  };

  // Render one thinking step (shared by the live stream + the collapsed block).
  function ssThinkStepHtml(s) {
    var icon = SS_THINK_ICONS[s.type] || SS_THINK_ICONS.intent;
    var detail = s.detail ? String(s.detail).trim() : '';
    var detailHtml = '';
    if (detail) {
      if (s.type === 'sql' || s.type === 'think') {
        detailHtml = '<code class="ss-think-detail-code">' + esc(detail) + '</code>';
      } else if (detail.indexOf('\n') !== -1) {
        // multi-line detail (e.g. the list of matched emails) → render each line
        detailHtml = '<div class="ss-think-detail-list">' +
          detail.split('\n').map(function (line) { return esc(line); }).join('<br>') +
          '</div>';
      } else {
        var short = detail.length > 160 ? detail.slice(0, 160) + '…' : detail;
        detailHtml = '<span class="ss-think-detail">— ' + esc(short) + '</span>';
      }
    }
    var extraClass = s.label === 'Data gap' ? ' ss-think-datagap' : '';
    return '<div class="ss-think-step ss-think-' + s.type + extraClass + '">' +
      '<span class="ss-think-icon">' + icon + '</span>' +
      '<span class="ss-think-label">' + esc(s.label) + '</span>' +
      detailHtml + '</div>';
  }

  function ssThinkingBlock(thinking, steps) {
    if (!thinking && (!steps || !steps.length)) return '';

    var bodyContent;
    var cleanThinking = thinking ? String(thinking).trim() : '';
    if (cleanThinking) {
      // Actual model chain-of-thought text (thinking models) — show verbatim
      bodyContent = '<div class="ss-thinking-reasoning">' + esc(cleanThinking).replace(/\n/g, '<br>') + '</div>';
    } else {
      // Agent pipeline steps — plain text, no icons/colours
      bodyContent = '<div class="ss-thinking-steps-text">' +
        (steps || []).map(function (s) {
          var detail = s.detail ? String(s.detail).trim() : '';
          var trunc  = detail.length > 200 ? detail.slice(0, 200) + '…' : detail;
          return '<div class="ss-think-step-plain">' +
            esc(s.label) +
            (trunc ? ' <span class="ss-think-detail-plain">— ' + esc(trunc) + '</span>' : '') +
          '</div>';
        }).join('') +
      '</div>';
    }

    var stepCount = (steps || []).length;
    return '<details class="ss-thinking-block" open>' +
      '<summary class="ss-thinking-summary">' +
        '<svg class="ss-thinking-brain" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2a4.5 4.5 0 013.5 7.3V11a1 1 0 01-1 1H5.5a1 1 0 01-1-1v-1.7A4.5 4.5 0 018 2z"/><path d="M6 12v1a2 2 0 004 0v-1"/></svg>' +
        '<span class="ss-thinking-label">Thinking</span>' +
        (stepCount > 0 ? '<span class="ss-thinking-count">' + stepCount + ' step' + (stepCount === 1 ? '' : 's') + '</span>' : '') +
        '<svg class="ss-thinking-chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 4.5l3 3 3-3"/></svg>' +
      '</summary>' +
      '<div class="ss-thinking-body">' + bodyContent + '</div>' +
      '</details>';
  }

  function ssScrollToBottom(force) {
    var thread = document.getElementById('ssChatThread');
    if (!thread) return;
    // Auto-follow only when the user is already near the bottom — otherwise streaming
    // updates would yank the view around while they read (the "reverse" jitter).
    var nearBottom = (thread.scrollHeight - thread.scrollTop - thread.clientHeight) < 140;
    if (force || nearBottom) thread.scrollTop = thread.scrollHeight;
  }

  function ssAutoResize(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 140) + 'px';
  }

  function ssRerenderHistory() {
    var body = document.getElementById('ssChatMessages');
    if (!body) return;
    body.innerHTML = '';
    chat.history.forEach(function (msg, idx) {
      if (msg.role === 'user') {
        body.insertAdjacentHTML('beforeend', ssUserBubble(msg.content, msg._agent));
      } else {
        var thinkBlock = ssThinkingBlock(msg._thinking || '', msg._steps || []);
        if (msg._htmlWidget && msg._htmlWidget.trim()) {
          body.insertAdjacentHTML('beforeend', ssIframeWidgetBubble(msg._htmlWidget, thinkBlock + ssWidgetProse(msg.content)));
        } else if (msg._responseType !== 'text' && msg._widgetHtml) {
          body.insertAdjacentHTML('beforeend', ssWidgetBubble(thinkBlock + msg._widgetHtml, msg.content));
        } else {
          body.insertAdjacentHTML('beforeend', ssAssistantBubble(thinkBlock + msg.content));
        }
        body.insertAdjacentHTML('beforeend', ssSourcesLink(msg, idx));
      }
    });
    ssInitCharts(body);
    // A question still being answered: its bubble again, with the progress so far, and Stop instead of Send.
    var live = chat.busy && chat.live;
    if (live) {
      body.insertAdjacentHTML('beforeend', ssTypingBubble(live.typingId));
      if (live.text || live.reasoning) ssRenderStreamingAnswer(live.typingId, live.text, live.reasoning);
      else if (live.steps.length) ssRenderLiveThinking(live.typingId, live.steps);
      else ssUpdateTypingLabel(live.typingId, 'Thinking…');
      var send = document.getElementById('ssChatSend'), stop = document.getElementById('ssChatStop'), inp = document.getElementById('ssChatInput');
      if (send) { send.disabled = true; send.style.display = 'none'; }
      if (stop) stop.style.display = 'flex';
      if (inp) inp.disabled = true;
    }
    ssScrollToBottom();
  }

  // ── ECharts initializer ────────────────────────────────────────────────────
  // Finds all .sw-echarts-host containers in `root` that haven't been
  // initialized yet and creates an ECharts instance for each one.
  function ssInitCharts(root) {
    if (!window.echarts) return;
    root.querySelectorAll('.sw-echarts-host[data-echarts-option]').forEach(function (el) {
      if (el._echartsInstance) return; // already initialized
      try {
        var optionStr = decodeURIComponent(el.getAttribute('data-echarts-option') || '{}');
        var option = JSON.parse(optionStr);
        // Themed for the current app theme; the option is kept so a theme switch can re-create the chart.
        el._echartsOption = option;
        // Clicking a bar / point / slice opens the sources of that group (when the answer has sources).
        el._echartsOnInit = function (inst) {
          inst.on('click', function (p) {
            var bubble = el.closest('.ss-bubble');
            var link = bubble && bubble.nextElementSibling && bubble.nextElementSibling.querySelector('.ss-sources-link');
            var msg = link && chat.history[Number(link.getAttribute('data-src-idx'))];
            if (msg && msg._sources && p && p.name != null) ssOpenSources(msg._sources, String(p.name));
          });
        };
        var inst = window._ipChart.mount(el, { renderer: 'canvas' });
        inst.setOption(option);
        el._echartsOnInit(inst);
      } catch (e) {
        console.warn('[ssInitCharts] failed to init chart:', e);
      }
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  AI SETTINGS PAGE
  // ══════════════════════════════════════════════════════════════════════════

  var ais = {
    form: null,    // the Add/Edit model form while open: { id?, provider, model, baseUrl }
    // Which accordion sections are open. Kept here (not in the DOM) because the page
    // re-renders on every state change — a DOM-only state would collapse the sections.
    open: { local: true, cloud: false, factory: false },
  };

  window.renderAISettings = function () {
    var panel = document.getElementById('aisettingsView');
    if (!panel) return;

    panel.innerHTML = '<div class="ais-shell" id="aisShell"><div class="ais-loading">Loading…</div></div>';

    Promise.all([
      browser.runtime.sendMessage({ action: 'getAISettings' }),
      browser.runtime.sendMessage({ action: 'checkOllama' }),
      browser.runtime.sendMessage({ action: 'getPreference', key: 'custom_agents_enabled', defaultVal: 'no' }).catch(function () { return 'no'; }),
    ]).then(function (results) {
      var s = results[0];
      var ollamaRes = results[1];
      aisApply(s);
      ais.customAgents = !!(results[2] && results[2].value === 'yes');
      chat.ollamaOk = ollamaRes && ollamaRes.available;
      if (chat.ollamaOk) chat.availableModels = ollamaRes.models || [];
      chat.ollamaCustom = (ollamaRes && ollamaRes.custom) || [];
      aisRender(s);
    }).catch(function () { aisRender(null); });
  };

  function aisRender(s) {
    var shell = document.getElementById('aisShell');
    if (!shell) return;

    var PROVIDER_ICONS = { openai: '✦', anthropic: '◆', google: '⬡', 'openai-compatible': '⇄' };

    function modelCard(m) {
      var isActive = chat.activeModel === m.id;
      return '<div class="ais-card' + (isActive ? ' ais-card-active' : '') + '">' +
        '<div class="ais-card-header">' +
          '<span class="ais-card-icon">' + (PROVIDER_ICONS[m.provider] || '☁') + '</span>' +
          '<div>' +
            '<div class="ais-card-name">' + esc(m.model) + '</div>' +
            '<div class="ais-card-sub">' + esc(CLOUD_PROVIDER_NAMES[m.provider] || m.provider) + (m.baseUrl ? ' · ' + esc(m.baseUrl) : '') + '</div>' +
          '</div>' +
          (isActive ? '<span class="ais-badge ais-badge-ok">✓ Default</span>' : '') +
        '</div>' +
        '<div class="ais-card-body">' +
          '<div class="ais-key-saved-row">' +
            '<span class="ais-masked-key">' + esc(m.maskedKey) + '</span>' +
            '<button class="ais-btn ais-btn-sm ais-model-edit" data-id="' + esc(m.id) + '">Edit</button>' +
            '<button class="ais-btn ais-btn-sm ais-btn-clear ais-model-delete" data-id="' + esc(m.id) + '">Delete</button>' +
          '</div>' +
          (isActive ? '' : '<button class="ais-btn ais-btn-use" data-ref="' + esc(m.id) + '" title="Use this model for every AgentChat question">Set as default</button>') +
        '</div>' +
      '</div>';
    }

    /** The Add / Edit model form: provider, model name, base URL (OpenAI-compatible only), key, Test and Save. */
    function modelForm(f) {
      var providerOpts = Object.keys(CLOUD_PROVIDER_NAMES).map(function (p) {
        return '<option value="' + p + '"' + (p === f.provider ? ' selected' : '') + '>' + esc(CLOUD_PROVIDER_NAMES[p]) + '</option>';
      }).join('');
      var suggestions = (MODEL_SUGGESTIONS[f.provider] || []).map(function (m) { return '<option value="' + esc(m) + '">'; }).join('');
      return '<div class="ais-card ais-model-form">' +
        '<div class="ais-card-header"><span class="ais-card-icon">＋</span><div><div class="ais-card-name">' + (f.id ? 'Edit model' : 'Add a model') + '</div>' +
          '<div class="ais-card-sub">Any model your provider offers — each model keeps its own key</div></div></div>' +
        '<div class="ais-card-body">' +
          '<div class="ais-model-row"><label class="ais-label" for="aisFormProvider">Provider</label>' +
            '<select class="ais-model-select" id="aisFormProvider">' + providerOpts + '</select></div>' +
          '<div class="ais-model-row"><label class="ais-label" for="aisFormModel">Model name</label>' +
            '<input class="ais-key-input" id="aisFormModel" list="aisFormModelList" placeholder="e.g. ' + esc((MODEL_SUGGESTIONS[f.provider] || [])[0] || 'llama-3.3-70b-versatile') + '" value="' + esc(f.model || '') + '" autocomplete="off">' +
            '<datalist id="aisFormModelList">' + suggestions + '</datalist></div>' +
          (f.provider === 'openai-compatible'
            ? '<div class="ais-model-row"><label class="ais-label" for="aisFormUrl">Base URL</label>' +
                '<input class="ais-key-input" id="aisFormUrl" placeholder="https://api.groq.com/openai/v1" value="' + esc(f.baseUrl || '') + '" autocomplete="off"></div>'
            : '') +
          '<div class="ais-model-row"><label class="ais-label" for="aisFormKey">API key</label>' +
            '<input type="password" class="ais-key-input" id="aisFormKey" placeholder="' + esc(f.id ? 'Leave blank to keep the current key' : (KEY_HINTS[f.provider] || 'API key')) + '" autocomplete="off"></div>' +
          '<div id="aisFormResult" class="ais-test-result" style="display:none"></div>' +
          '<div class="ais-form-actions">' +
            '<button class="ais-btn ais-btn-test" id="aisFormTest">Test</button>' +
            '<button class="ais-btn ais-btn-save" id="aisFormSave">Save</button>' +
            '<button class="ais-btn ais-btn-sm" id="aisFormCancel">Cancel</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }

    var cloudSection =
      chat.cloudModels.map(modelCard).join('') +
      (ais.form ? modelForm(ais.form) : '<button class="ais-btn ais-btn-add" id="aisAddModel">＋ Add model</button>');

    /**
     * One collapsible section of the settings page.
     *
     * The page is an accordion so the rarely-touched parts — the cloud keys and the
     * destructive reset — do not compete with the local-AI cards for attention, and so
     * the irreversible action is never the first thing on screen.
     */
    function section(key, title, sub, bodyHtml, extraClass) {
      var open = ais.open[key] === true;
      return '<section class="ais-section' + (open ? ' ais-section-open' : '') + (extraClass ? ' ' + extraClass : '') + '" data-section="' + esc(key) + '">' +
        '<button type="button" class="ais-section-head" aria-expanded="' + (open ? 'true' : 'false') + '">' +
          '<span class="ais-section-head-text">' +
            '<span class="ais-section-title">' + esc(title) + '</span>' +
            '<span class="ais-section-sub">' + esc(sub) + '</span>' +
          '</span>' +
          '<svg class="ais-section-chevron" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M6 8l4 4 4-4"/>' +
          '</svg>' +
        '</button>' +
        '<div class="ais-section-body">' + bodyHtml + '</div>' +
      '</section>';
    }

    // The reset lives here, in a section that is closed by default and styled as the
    // danger zone — a stray click must never be able to wipe an account.
    var factorySettings =
      '<div class="ais-card ais-card-danger">' +
        '<div class="ais-card-header">' +
          '<span class="ais-card-icon">⚠️</span>' +
          '<div>' +
            '<div class="ais-card-name">Reset this account</div>' +
            '<div class="ais-card-sub">Clears the scan results and the email text InboxPie stored</div>' +
          '</div>' +
        '</div>' +
        '<div class="ais-card-body">' +
          '<div class="ais-danger-note">This deletes everything InboxPie has for the <strong>active account</strong> — ' +
            'the scanned mail and the email text read for your questions. ' +
            'It cannot be undone. Other connected accounts and your AI settings are not touched.</div>' +
          '<button class="ais-btn ais-btn-danger" id="aisResetBtn">Reset this account…</button>' +
        '</div>' +
      '</div>';

    shell.innerHTML =
      '<div class="ais-page">' +
        '<div class="ais-header">' +
          '<h2 class="ais-title">Settings</h2>' +
          '<p class="ais-desc">Manage which AI engine answers your questions. Everything stays on your device unless you opt into a cloud provider with your own key.</p>' +
        '</div>' +

        section('local', 'Local AI', 'Runs on this Mac — nothing leaves the device',
          (function() {
            var ollamaBadge = chat.ollamaOk === false
              ? '<span class="ais-badge ais-badge-off">Offline</span>'
              : chat.ollamaOk === true
                ? '<span class="ais-badge ais-badge-ok">Online · ' + chat.availableModels.length + ' model' + (chat.availableModels.length !== 1 ? 's' : '') + '</span>'
                : '<span class="ais-badge">Checking…</span>';

            // One row per model (installed + added); "＋ Add model" takes any name Ollama serves, tested before saving
            var savedOllamaModel = chat._savedOllamaModel || chat.model || '';
            var ollamaModelRow = '';
            if (chat.ollamaOk === true) {
              var custom = chat.ollamaCustom || [];
              ollamaModelRow = chat.availableModels.map(function (m) {
                var isDefault = chat.activeModel === 'ollama' && m === savedOllamaModel;
                return '<div class="ais-key-saved-row">' +
                  '<span class="ais-masked-key">' + esc(m) + '</span>' +
                  (isDefault ? '<span class="ais-badge ais-badge-ok">✓ Default</span>'
                             : '<button class="ais-btn ais-btn-sm ais-ollama-use" data-model="' + esc(m) + '" title="Use this model for every AgentChat question">Set as default</button>') +
                  (custom.indexOf(m) !== -1 ? '<button class="ais-btn ais-btn-sm ais-btn-clear ais-ollama-delete" data-model="' + esc(m) + '">Delete</button>' : '') +
                '</div>';
              }).join('') +
              (ais.ollamaForm
                ? '<div class="ais-model-form">' +
                    '<div class="ais-model-row"><label class="ais-label" for="aisModel_ollama">Model name</label>' +
                      '<input class="ais-key-input" id="aisModel_ollama" placeholder="e.g. qwen3:8b or gpt-oss:120b-cloud" autocomplete="off"></div>' +
                    '<div id="aisOllamaResult" class="ais-test-result" style="display:none"></div>' +
                    '<div class="ais-form-actions">' +
                      '<button class="ais-btn ais-btn-test" id="aisOllamaTest">Test</button>' +
                      '<button class="ais-btn ais-btn-save" id="aisOllamaSave">Save</button>' +
                      '<button class="ais-btn ais-btn-sm" id="aisOllamaCancel">Cancel</button>' +
                    '</div>' +
                  '</div>'
                : '<button class="ais-btn ais-btn-add" id="aisOllamaAdd">＋ Add model</button>');
            } else if (chat.ollamaOk === false) {
              ollamaModelRow = '<div class="ais-ollama-hint">Install from <code>ollama.com</code> and run <code>ollama serve</code></div>';
            }

            var activeRow = chat.ollamaOk === true ? '' : chat.activeModel === 'ollama'
              ? '<div class="ais-active-row"><span class="ais-badge ais-badge-ok ais-badge-active-provider">✓ Default</span></div>'
              : '<button class="ais-btn ais-btn-use" data-ref="ollama" title="Use Ollama for every AgentChat question">Set as default</button>';

            return '<div class="ais-card' + (chat.activeModel === 'ollama' ? ' ais-card-active' : '') + '" id="aisCard_ollama">' +
              '<div class="ais-card-header">' +
                '<span class="ais-card-icon">🖥</span>' +
                '<div>' +
                  '<div class="ais-card-name">Ollama (Local)</div>' +
                  '<div class="ais-card-sub">100% private — runs on your machine</div>' +
                '</div>' +
                ollamaBadge +
              '</div>' +
              '<div class="ais-card-body">' +
                ollamaModelRow +
                activeRow +
              '</div>' +
            '</div>';
          })()
        ) +

        section('cloud', 'Cloud AI', 'Your keys, your accounts — nothing is sent unless you pick a cloud model', cloudSection) +

        (window._ip.dsSettingsCard ? section('deepsearch', 'Deep search', 'Find emails by meaning — on this Mac', window._ip.dsSettingsCard()) : '') +

        (featureAgents ? section('customagents', 'Custom agents', 'Write your own agents in the Agent Hub',
          '<div class="ais-card"><div class="ais-card-header" style="align-items:center"><span class="ais-card-icon">🤖</span><div>' +
            '<div class="ais-card-name">Custom agents</div>' +
            '<div class="ais-card-sub">Create agents with your own instructions and the request they run when picked. The built-in agents work without this.</div></div>' +
            '<label class="ds-switch"><input type="checkbox" id="aisCustomAgents"' + (ais.customAgents ? ' checked' : '') + '><span class="ds-switch-track"></span>' +
            '<span class="ds-switch-label">' + (ais.customAgents ? 'On' : 'Off') + '</span></label></div></div>') : '') +

        (window._ip.newMailSettingsCard ? section('newmail', 'New mail', 'How often InboxPie checks your inbox', window._ip.newMailSettingsCard()) : '') +

        (window._ip.updatesSettingsCard ? section('updates', 'Updates', 'Hear about new versions of InboxPie', window._ip.updatesSettingsCard()) : '') +

        (window._ip.galaxySettingsCard ? section('galaxy', 'Galaxy', 'A visual map of your senders — off by default', window._ip.galaxySettingsCard()) : '') +

        section('factory', 'Factory Settings', 'Irreversible actions', factorySettings, 'ais-section-danger')
      '</div>';


    if (window._ip.wireDsSettingsCard) window._ip.wireDsSettingsCard(shell);
    if (window._ip.wireGalaxySettingsCard) window._ip.wireGalaxySettingsCard(shell);
    if (window._ip.wireNewMailSettingsCard) window._ip.wireNewMailSettingsCard(shell);
    if (window._ip.wireUpdatesSettingsCard) window._ip.wireUpdatesSettingsCard(shell);
    var caSwitch = document.getElementById('aisCustomAgents');
    if (caSwitch) caSwitch.addEventListener('change', function () {
      ais.customAgents = caSwitch.checked;
      browser.runtime.sendMessage({ action: 'setPreference', key: 'custom_agents_enabled', value: caSwitch.checked ? 'yes' : 'no' }).then(function () {
        var lbl = caSwitch.parentNode.querySelector('.ds-switch-label'); if (lbl) lbl.textContent = caSwitch.checked ? 'On' : 'Off';
        if (window._ip.showToast) window._ip.showToast(caSwitch.checked ? 'Custom agents are on — create them in the Agent Hub' : 'Custom agents are off — your saved ones are kept, hidden');
        ssLoadAgents();
      });
    });

    // Accordion: expand/collapse a section. The open state lives in `ais.open`, so it
    // survives the re-render that follows any change on this page.
    shell.querySelectorAll('.ais-section-head').forEach(function (head) {
      head.addEventListener('click', function () {
        var sec = head.closest('.ais-section');
        if (!sec) return;
        var open = sec.classList.toggle('ais-section-open');
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
        var key = sec.getAttribute('data-section');
        if (key) ais.open[key] = open;
      });
    });

    // The destructive reset — the only way to reach it now.
    var resetBtn = document.getElementById('aisResetBtn');
    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        if (window.inboxpieResetAccount) {
          window.inboxpieResetAccount();
        } else {
          console.warn('[settings] window.inboxpieResetAccount unavailable — cannot reset');
        }
      });
    }

    // Wire up events
    function reload() { window.renderAISettings(); }
    function formValues() {
      var v = function (id) { var el = document.getElementById(id); return el ? el.value.trim() : ''; };
      return { id: ais.form && ais.form.id, provider: v('aisFormProvider'), model: v('aisFormModel'), baseUrl: v('aisFormUrl'), apiKey: v('aisFormKey') };
    }
    function formResult(ok, text) {
      var el = document.getElementById('aisFormResult');
      if (!el) return;
      el.style.display = '';
      el.className = 'ais-test-result ' + (ok ? 'ais-test-ok' : 'ais-test-err');
      el.textContent = (ok ? '✓ ' : '✗ ') + text;
    }

    var addBtn = document.getElementById('aisAddModel');
    if (addBtn) addBtn.addEventListener('click', function () {
      ais.form = { provider: 'openai', model: '', baseUrl: '' };
      aisRender(s);
    });

    shell.querySelectorAll('.ais-model-edit').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var m = cloudModelById(btn.getAttribute('data-id'));
        if (!m) return;
        ais.form = { id: m.id, provider: m.provider, model: m.model, baseUrl: m.baseUrl || '' };
        aisRender(s);
      });
    });

    shell.querySelectorAll('.ais-model-delete').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var m = cloudModelById(btn.getAttribute('data-id'));
        if (!m || !confirm('Delete ' + m.model + ' and its API key?')) return;
        browser.runtime.sendMessage({ action: 'deleteAIModel', id: m.id }).then(function () {
          if (chat.selectedModel === 'm:' + m.id) { chat.selectedModel = ''; ssRenderChips(); }
          reload();
        });
      });
    });

    var formProvider = document.getElementById('aisFormProvider');
    if (formProvider) formProvider.addEventListener('change', function () {
      var f = formValues();   // keep what was typed; the form re-renders for the new provider
      ais.form = { id: f.id, provider: f.provider, model: f.model, baseUrl: f.baseUrl };
      aisRender(s);
    });

    var formTest = document.getElementById('aisFormTest');
    if (formTest) formTest.addEventListener('click', function () {
      var f = formValues();
      if (!f.model) { formResult(false, 'Enter a model name'); return; }
      formTest.disabled = true; formTest.textContent = 'Testing…';
      browser.runtime.sendMessage({ action: 'testAIModel', id: f.id, provider: f.provider, model: f.model, apiKey: f.apiKey, baseUrl: f.baseUrl })
        .then(function (res) {
          formTest.disabled = false; formTest.textContent = 'Test';
          formResult(res && res.valid, res && res.valid ? f.model + ' answered — click Save to keep it' : ((res && res.error) || 'The model did not answer'));
        }).catch(function (e) {
          formTest.disabled = false; formTest.textContent = 'Test';
          formResult(false, String(e && e.message || e));
        });
    });

    var formSave = document.getElementById('aisFormSave');
    if (formSave) formSave.addEventListener('click', function () {
      var f = formValues();
      // Saving first checks the model answers, and learns which settings it accepts — a few seconds.
      formSave.disabled = true; formSave.textContent = 'Checking…';
      browser.runtime.sendMessage({ action: 'saveAIModel', id: f.id, provider: f.provider, model: f.model, apiKey: f.apiKey, baseUrl: f.baseUrl })
        .then(function (res) {
          formSave.disabled = false; formSave.textContent = 'Save';
          if (!res || !res.success) { formResult(false, (res && res.error) || 'Could not save'); return; }
          ais.form = null;
          reload();
        }).catch(function (e) { formSave.disabled = false; formSave.textContent = 'Save'; formResult(false, String(e && e.message || e)); });
    });

    var formCancel = document.getElementById('aisFormCancel');
    if (formCancel) formCancel.addEventListener('click', function () { ais.form = null; aisRender(s); });

    shell.querySelectorAll('.ais-btn-use').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var ref = btn.getAttribute('data-ref');
        browser.runtime.sendMessage({ action: 'setActiveModel', ref: ref }).then(function (res) {
          if (res && res.success === false) return;
          chat.activeModel = ref;
          ssUpdateActiveModel();
          reload();
        });
      });
    });

    // Ollama model: Test asks the model one tiny question; Save does the same check, then keeps the name.
    var ollamaInput = document.getElementById('aisModel_ollama');
    function ollamaResult(ok, text) {
      var el = document.getElementById('aisOllamaResult');
      if (!el) return;
      el.style.display = '';
      el.className = 'ais-test-result ' + (ok ? 'ais-test-ok' : 'ais-test-err');
      el.textContent = (ok ? '✓ ' : '✗ ') + text;
    }
    function ollamaCheck(btn, busyText, idleText, onValid) {
      var name = ollamaInput.value.trim();
      if (!name) { ollamaResult(false, 'Enter a model name'); return; }
      btn.disabled = true; btn.textContent = busyText;
      browser.runtime.sendMessage({ action: 'testAIModel', provider: 'ollama', model: name })
        .then(function (res) {
          btn.disabled = false; btn.textContent = idleText;
          if (!res || !res.valid) { ollamaResult(false, (res && res.error) || 'The model did not answer'); return; }
          onValid(name);
        }).catch(function (e) { btn.disabled = false; btn.textContent = idleText; ollamaResult(false, String(e && e.message || e)); });
    }
    var ollamaTest = document.getElementById('aisOllamaTest');
    if (ollamaTest) ollamaTest.addEventListener('click', function () {
      ollamaCheck(ollamaTest, 'Testing…', 'Test', function (name) { ollamaResult(true, name + ' answered — click Save to keep it'); });
    });
    function saveOllamaCustom(list) {
      return browser.runtime.sendMessage({ action: 'setPreference', key: 'ollama_custom_models', value: JSON.stringify(list) });
    }
    var ollamaSave = document.getElementById('aisOllamaSave');
    if (ollamaSave) ollamaSave.addEventListener('click', function () {
      ollamaCheck(ollamaSave, 'Checking…', 'Save', function (name) {
        var list = (chat.ollamaCustom || []).slice();
        if (list.indexOf(name) === -1 && chat.availableModels.indexOf(name) === -1) list.push(name);
        saveOllamaCustom(list).then(function () { ais.ollamaForm = false; reload(); })
          .catch(function (e) { ollamaResult(false, String(e && e.message || e)); });
      });
    });
    var ollamaAdd = document.getElementById('aisOllamaAdd');
    if (ollamaAdd) ollamaAdd.addEventListener('click', function () { ais.ollamaForm = true; aisRender(s); });
    var ollamaCancel = document.getElementById('aisOllamaCancel');
    if (ollamaCancel) ollamaCancel.addEventListener('click', function () { ais.ollamaForm = false; aisRender(s); });
    shell.querySelectorAll('.ais-ollama-delete').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var name = btn.getAttribute('data-model');
        saveOllamaCustom((chat.ollamaCustom || []).filter(function (m) { return m !== name; })).then(reload);
      });
    });
    shell.querySelectorAll('.ais-ollama-use').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var name = btn.getAttribute('data-model');
        browser.runtime.sendMessage({ action: 'setActiveModel', ref: 'ollama', ollamaModel: name }).then(function (res) {
          if (res && res.success === false) return;
          chat.activeModel = 'ollama';
          chat.model = name;
          chat._savedOllamaModel = name;
          ssUpdateActiveModel();
          reload();
        });
      });
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  GROUPS — the keyword buckets of the By Category chart
  // ══════════════════════════════════════════════════════════════════════════

  // ── Categories (built-in + user-defined, all editable) ─────────────────────
  // saveCategory validates every keyword now, so a rejected one must say why instead of silently
  // doing nothing — the chip would just fail to appear and look like a broken button.
  function aisSaveCategoryKeywords(name, keywords) {
    return browser.runtime.sendMessage({ action: 'saveCategory', name: name, keywords: keywords })
      .then(function (res) {
        if (res && res.success === false) { window.alert(res.error || 'Could not save.'); return; }
        aisLoadCategories();
      });
  }

  // ── Categories (keyword buckets that power the By Category chart) ──────────
  //
  // Categories are a user-owned ANALYTICS taxonomy and nothing else. They used to also route the auto tags,
  // which is how 382 LinkedIn job emails were filed under Social — "linkedin" is a Social keyword. The auto
  // tags now come from the model's own categorising (agent/categoriser.ts); these keywords only bucket the chart.

  function aisSaveCategoryKeywords(name, keywords) {
    return browser.runtime.sendMessage({ action: 'saveCategory', name: name, keywords: keywords })
      .then(function (res) {
        if (res && res.success === false) { window.alert(res.error || 'Could not save.'); return; }
        aisLoadCategories();
      });
  }

  function aisLoadCategories() {
    var list = document.getElementById('aisCategoriesList');
    if (!list) return;
    browser.runtime.sendMessage({ action: 'getCategories' }).then(function (cats) {
      cats = cats || [];
      if (!cats.length) {
        list.innerHTML = '<div class="ais-folders-empty">No categories yet. Add one below.</div>';
        return;
      }
      var byName = {};
      cats.forEach(function (c) { byName[c.name] = (c.keywords || []).slice(); });

      list.innerHTML = cats.map(function (c) {
        var chips = (c.keywords || []).map(function (k) {
          return '<span class="ais-cat-chip" data-cat="' + esc(c.name) + '" data-kw="' + esc(k) + '">' +
            esc(k) + '<button class="ais-cat-chip-x" title="Remove keyword">×</button></span>';
        }).join('');
        return '<div class="ais-cat-row">' +
          '<div class="ais-cat-head">' +
            '<span class="ais-cat-name">' + esc(c.icon || '🏷️') + ' ' + esc(c.name) +
              (c.builtin ? ' <span class="ais-cat-tag">built-in</span>' : '') + '</span>' +
            '<button class="ais-cat-del" title="Delete category" data-cat="' + esc(c.name) + '">✕</button>' +
          '</div>' +
          '<div class="ais-cat-kws">' + chips +
            '<input type="text" class="ais-cat-kwadd" data-cat="' + esc(c.name) + '" placeholder="+ keyword">' +
          '</div>' +
        '</div>';
      }).join('');

      list.querySelectorAll('.ais-cat-chip-x').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var chip = btn.closest('.ais-cat-chip');
          var cat = chip.getAttribute('data-cat'), kw = chip.getAttribute('data-kw');
          aisSaveCategoryKeywords(cat, (byName[cat] || []).filter(function (k) { return k !== kw; }));
        });
      });
      list.querySelectorAll('.ais-cat-kwadd').forEach(function (inp) {
        inp.addEventListener('keydown', function (e) {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          var cat = inp.getAttribute('data-cat'), val = inp.value.trim();
          if (!val) return;
          var adds = val.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
          var next = (byName[cat] || []).concat(adds);
          next = next.filter(function (k, i) { return next.indexOf(k) === i; });
          aisSaveCategoryKeywords(cat, next);
        });
      });
      list.querySelectorAll('.ais-cat-del').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var name = btn.getAttribute('data-cat');
          if (!window.confirm('Delete category "' + name + '"?')) return;
          browser.runtime.sendMessage({ action: 'deleteCategory', name: name })
            .then(function () { aisLoadCategories(); }).catch(function () {});
        });
      });
    }).catch(function () {
      list.innerHTML = '<div class="ais-folders-empty">Could not load categories.</div>';
    });
  }

  function aisWireCategoryAdd() {
    var btn  = document.getElementById('aisCatAdd');
    var name = document.getElementById('aisCatName');
    var kw   = document.getElementById('aisCatKeywords');
    if (!btn || !name || !kw) return;
    function add() {
      var n = name.value.trim();
      if (!n) { name.focus(); return; }
      var keywords = kw.value.split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      btn.disabled = true;
      browser.runtime.sendMessage({ action: 'saveCategory', name: n, keywords: keywords })
        .then(function (res) {
          btn.disabled = false;
          if (res && res.success === false) { window.alert(res.error || 'Could not save.'); return; }
          name.value = ''; kw.value = '';
          aisLoadCategories();
        })
        .catch(function () { btn.disabled = false; });
    }
    btn.addEventListener('click', add);
    kw.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  }

  // Mounted inside By Category rather than given its own nav item: it is settings for that one chart,
  // so it belongs where its effect is visible.
  window.renderCategoryEditor = function () {
    var panel = document.getElementById('catEditPanel');
    if (!panel) return;
    if (!panel.dataset.built) {
      panel.innerHTML =
        '<p class="an-cat-edit-desc">Keywords bucket emails into the chart above. They match whole words — ' +
          '<em>app</em> will not match <em>application</em>. Changes apply the next time this chart is drawn.</p>' +
        '<div id="aisCategoriesList" class="ais-cat-list"><div class="ais-folders-empty">Loading…</div></div>' +
        '<div class="ais-cat-add">' +
          '<input type="text" id="aisCatName" class="ais-cat-input" placeholder="Category name (e.g. Investments)">' +
          '<input type="text" id="aisCatKeywords" class="ais-cat-input ais-cat-kw" placeholder="keywords, comma separated">' +
          '<button class="ais-btn ais-btn-sm" id="aisCatAdd">Add</button>' +
        '</div>';
      panel.dataset.built = '1';
      aisWireCategoryAdd();
    }
    aisLoadCategories();
  };

  // ══════════════════════════════════════════════════════════════════════════
  //  BY CATEGORY view
  // ══════════════════════════════════════════════════════════════════════════

  // Cache only the category keyword definitions (rarely change).
  // Never cache counts — always re-classify from the current folder filter.
  var _catDefs = null;

  function anGetFilteredMsgs() {
    if (window._ip && window._ip.getFilteredMessages) return window._ip.getFilteredMessages();
    if (window._ip && window._ip.messages) return window._ip.messages;
    return [];
  }

  function anBuildCatDefs(rawCats) {
    // Mirror buildClusters() ordering: user categories first, then builtins, then Other
    var user    = rawCats.filter(function(c) { return !c.builtin && c.keywords && c.keywords.length; });
    var builtin = rawCats.filter(function(c) { return  c.builtin && c.keywords && c.keywords.length; });
    return user.concat(builtin)
      .map(function(c) { return { label: c.name, icon: c.icon || '📨', keywords: c.keywords }; })
      .concat([{ label: 'Other', icon: '📨', keywords: [] }]);
  }

  // Whole-word keyword matching, with ordinary English inflections allowed.
  //
  // This used to be `text.indexOf(keyword)`, a substring test, so "app" (Tech) matched *app*lication and
  // *app*ointment, "bill" (Finance) matched *bill*ion, and "order" matched re*order* and b*order*. Every
  // By Category count was wrong in ways nobody could see. Unicode-aware lookarounds rather than \b, since
  // \b is ASCII-only and would mis-anchor a non-English category name.
  var _anKwCache = {};
  function anKeywordRe(kw) {
    if (!_anKwCache[kw]) {
      var escaped = String(kw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      _anKwCache[kw] = new RegExp(
        '(?<![\\p{L}\\p{N}\\p{M}_])' + escaped + '(?:s|es|ed|ing)?(?![\\p{L}\\p{N}\\p{M}_])', 'iu');
    }
    return _anKwCache[kw];
  }

  function anClassifyMsg(msg, cats) {
    var text = (msg.subject || '') + ' ' + (msg.domain || '') + ' ' + (msg.senderEmail || '');
    for (var i = 0; i < cats.length - 1; i++) {
      var kws = cats[i].keywords || [];
      for (var j = 0; j < kws.length; j++) {
        if (kws[j] && anKeywordRe(kws[j]).test(text)) return i;
      }
    }
    return cats.length - 1; // Other
  }

  function anClassifyAndRender(cats) {
    var msgs       = anGetFilteredMsgs();
    var counts     = new Array(cats.length).fill(0);
    var topSubjects = cats.map(function() { return []; });
    msgs.forEach(function(m) {
      var idx = anClassifyMsg(m, cats);
      counts[idx]++;
      if (topSubjects[idx].length < 3 && m.subject && m.subject.trim()) {
        topSubjects[idx].push(m.subject.trim());
      }
    });
    var result = cats
      .map(function(c, i) { return { label: c.label, icon: c.icon, count: counts[i], topSubjects: topSubjects[i] }; })
      .filter(function(c) { return c.count > 0; })
      .sort(function(a, b) { return b.count - a.count; });
    anRenderCatUI(result);
  }

  window.renderCategories = function () {
    var panel = document.getElementById('categoriesView');
    if (!panel) return;

    var toggle = document.getElementById('catEditToggle');
    var editor = document.getElementById('catEditPanel');
    if (toggle && editor && !toggle.dataset.wired) {
      toggle.dataset.wired = '1';
      toggle.addEventListener('click', function () {
        var open = editor.style.display !== 'none';
        editor.style.display = open ? 'none' : '';
        toggle.textContent = open ? 'Edit categories' : 'Done';
        if (!open) {
          window.renderCategoryEditor();
        } else {
          _catDefs = null;              // keywords may have changed — recompute the chart
          window.renderCategories();
        }
      });
    }
    var grid    = document.getElementById('categoriesGrid');
    var drillEl = document.getElementById('categoriesDrill');

    if (drillEl) drillEl.style.display = 'none';
    if (grid)    grid.style.display    = '';

    var msgs = anGetFilteredMsgs();
    if (!msgs.length) {
      if (grid) grid.innerHTML = '<div class="an-empty">No emails loaded. Scan your mailbox first.</div>';
      return;
    }

    // Category definitions cached; counts always recomputed from current folder filter
    if (_catDefs) { anClassifyAndRender(_catDefs); return; }

    if (grid) grid.innerHTML = '<div class="an-loading">Loading categories…</div>';
    browser.runtime.sendMessage({ action: 'getCategories' }).then(function(rawCats) {
      _catDefs = anBuildCatDefs(rawCats || []);
      anClassifyAndRender(_catDefs);
    }).catch(function() {
      if (grid) grid.innerHTML = '<div class="an-empty">Could not load categories.</div>';
    });
  };

  function anRenderCatUI(cats) {
    var grid     = document.getElementById('categoriesGrid');
    var chartEl  = document.getElementById('categoriesChart');
    var topList  = document.getElementById('categoriesTopList');
    var subtitle = document.getElementById('categoriesSubtitle');

    if (!cats.length) {
      if (grid) grid.innerHTML = '<div class="an-empty">No categories yet — add one below.</div>';
      return;
    }

    var total = cats.reduce(function(s, c) { return s + c.count; }, 0);
    if (subtitle) subtitle.textContent = total.toLocaleString() + ' emails across ' + cats.length + ' categories';

    // ECharts donut
    if (chartEl && window.echarts) {
      window._ipChart.mount(chartEl);
      var pieData = cats.slice(0, 10).map(function(c) {
        return { name: c.icon + ' ' + c.label, value: c.count };
      });
      chartEl._echartsInstance.setOption({
        tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
        legend: { show: false },
        series: [{
          type: 'pie', radius: ['42%', '70%'], center: ['50%', '50%'],
          data: pieData,
          label: { formatter: '{b}\n{d}%', fontSize: 11 },
          emphasis: { itemStyle: { shadowBlur: 8, shadowColor: 'rgba(0,0,0,0.4)' } },
        }]
      });
    }

    // Top-list sidebar
    if (topList) {
      topList.innerHTML = cats.slice(0, 8).map(function(c) {
        var pct = total > 0 ? Math.round(c.count / total * 100) : 0;
        return '<div class="an-top-row">' +
          '<span class="an-top-icon">' + (c.icon || '📨') + '</span>' +
          '<span class="an-top-label">' + esc(c.label) + '</span>' +
          '<span class="an-top-count">' + c.count.toLocaleString() + '</span>' +
          '<div class="an-top-bar"><div class="an-top-bar-fill" style="width:' + pct + '%"></div></div>' +
        '</div>';
      }).join('');
    }

    // Category cards grid
    if (grid) {
      grid.innerHTML = cats.map(function(c) {
        return '<div class="an-cat-card" data-label="' + esc(c.label) + '">' +
          '<div class="an-cat-icon">' + (c.icon || '📨') + '</div>' +
          '<div class="an-cat-name">' + esc(c.label) + '</div>' +
          '<div class="an-cat-count">' + c.count.toLocaleString() + ' emails</div>' +
          (c.topSubjects && c.topSubjects.length ? '<div class="an-cat-subjects">' + c.topSubjects.slice(0, 2).map(function(s){ return '<span class="an-cat-subject">' + s.slice(0,40) + '</span>'; }).join('') + '</div>' : '') +
        '</div>';
      }).join('');

      grid.querySelectorAll('.an-cat-card').forEach(function(card) {
        card.addEventListener('click', function() {
          var label = card.getAttribute('data-label');
          anDrillCategory(label);
        });
      });
    }
  }

  function anDrillCategory(label) {
    var cats = _catDefs;
    if (!cats) return;
    var idx = -1;
    for (var i = 0; i < cats.length; i++) { if (cats[i].label === label) { idx = i; break; } }
    if (idx === -1) return;
    var msgs = anGetFilteredMsgs();
    var rows = msgs
      .filter(function(m) { return anClassifyMsg(m, cats) === idx; })
      .map(function(m) { return { subject: m.subject, sender_email: m.senderEmail }; });
    if (rows.length && window._ip && window._ip.openCategoryReview) {
      window._ip.openCategoryReview(rows);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  SUBSCRIPTIONS view
  // ══════════════════════════════════════════════════════════════════════════

  var _subFreqFilter = 'All';
  var AN_ICON_SELECT = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="14" height="14" rx="3"/><path d="M7 10.2l2.2 2.2L13.5 8"/></svg>';
  var anSenderKey = function(m) { return (m.senderEmail || '').toLowerCase(); };
  // True when every email from this sender is in the selection.
  function anSubPicked(sender) {
    var sel = window._ip.selectedIds, any = false;
    var msgs = anGetFilteredMsgs();
    for (var i = 0; i < msgs.length; i++) if (anSenderKey(msgs[i]) === sender) { if (!sel.has(msgs[i].id)) return false; any = true; }
    return any;
  }

  var AN_FREQ_ORDER = ['Daily', 'Every few days', 'Weekly', 'Bi-weekly', 'Monthly', 'Quarterly'];
  function anFreqColor(f) { return window._ip.colorFor ? window._ip.colorFor(AN_FREQ_ORDER.indexOf(f)) : '#7c6af7'; }
  var AN_DAY = 86400;

  /**
   * Recurring senders. One sender ADDRESS is one subscription (a domain mixes a newsletter with personal mail —
   * gmail.com — or many unrelated lists — linkedin.com). Cadence is the MEDIAN gap, so one long pause or one burst
   * doesn't decide it. No "stopped sending" verdict: a gap at the end can just as well be mail the user deleted.
   * Newsletter = most of its mail
   * came through a mailing list (List-Unsubscribe / List-Id header); `newsletterKnown` is false when the scan did not
   * record that yet.
   */
  function anComputeSubStats(msgs) {
    var bySender = {}, known = false;
    msgs.forEach(function(m) {
      var key = anSenderKey(m);
      var ts = m.date ? Math.floor(new Date(m.date).getTime() / 1000) : 0;
      if (!key || !ts || isNaN(ts)) return;
      var g = bySender[key] || (bySender[key] = { dates: [], name: '', domain: m.domain || '', size: 0, list: 0, listKnown: 0 });
      g.dates.push(ts);
      if (!g.name && m.senderName && m.senderName.toLowerCase() !== key) g.name = m.senderName;
      g.size += m.size || 0;
      if (m.listMail != null) { g.listKnown++; known = true; if (m.listMail) g.list++; }
    });

    var results = [];
    Object.keys(bySender).forEach(function(sender) {
      var g = bySender[sender];
      if (g.dates.length < 3) return;
      g.dates.sort(function(a, b) { return a - b; });
      var gaps = [];
      for (var i = 1; i < g.dates.length; i++) gaps.push((g.dates[i] - g.dates[i - 1]) / AN_DAY);
      gaps.sort(function(a, b) { return a - b; });
      var mid = gaps.length >> 1;
      var median = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;

      var cadence = median <= 1.5 ? 'Daily' : median <= 4 ? 'Every few days' : median <= 10 ? 'Weekly'
        : median <= 25 ? 'Bi-weekly' : median <= 55 ? 'Monthly' : median <= 100 ? 'Quarterly' : null;
      if (!cadence) return;   // no regular rhythm

      results.push({
        sender:            sender,
        name:              g.name,
        domain:            g.domain,
        email_count:       g.dates.length,
        interval_days:     Math.round(median * 10) / 10,
        frequency:         cadence,
        is_newsletter:     g.listKnown > 0 && g.list * 2 > g.listKnown,
        last_date_unix:    g.dates[g.dates.length - 1],
        size_bytes:        g.size,
      });
    });
    results.newsletterKnown = known;
    return results.sort(function(a, b) { return b.email_count - a.email_count; });
  }

  // shortcut: plain asserts on synthetic mail, run once at load; move to a test file if this logic grows.
  (function anSubSelfCheck() {
    var day = function(n, extra) { return Object.assign({ senderEmail: 'a@x.com', date: new Date(Date.UTC(2026, 0, 1) + n * AN_DAY * 1000).toISOString() }, extra || {}); };
    var weekly = [0, 7, 14, 21, 28].map(function(n) { return day(n, { listMail: true }); });
    var r = anComputeSubStats(weekly.concat([day(28, { senderEmail: 'b@x.com' })]));
    console.assert(r.length === 1 && r[0].frequency === 'Weekly' && r[0].is_newsletter, 'subs: weekly list sender');
    var burst = anComputeSubStats([0, 2, 4, 200].map(function(n) { return day(n); }));
    console.assert(burst[0].frequency === 'Every few days', 'subs: one long gap does not change the rhythm');
    console.assert(burst.newsletterKnown === false, 'subs: list flag unknown');
  })();

  function anShowSubDetectionInfo() {
    var existing = document.getElementById('anDetectModal');
    if (existing) { existing.remove(); return; }

    var overlay = document.createElement('div');
    overlay.id = 'anDetectModal';
    overlay.className = 'modal-overlay';
    overlay.innerHTML = [
      '<div class="modal-box an-detect-modal">',
        '<div class="an-detect-modal-head">',
          '<h3>How subscriptions are detected</h3>',
          '<button class="ic-close-btn" id="anDetectModalClose" aria-label="Close">',
            '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M1 1l12 12M13 1L1 13"/></svg>',
          '</button>',
        '</div>',
        '<div class="an-detect-scroll">',
        '<p class="an-detect-intro">Everything here is worked out from each email&#39;s sender address, date and mailing-list headers. No email body is read.</p>',
        '<div class="an-detect-methods">',
          '<div class="an-detect-method">',
            '<div class="an-detect-method-icon an-detect-icon-1"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></div>',
            '<div class="an-detect-method-body">',
              '<div class="an-detect-method-title">Recurring sender</div>',
              '<div class="an-detect-method-desc">One sender <em>address</em> with at least 3 emails that arrive on a regular rhythm. Each address is counted on its own, so a newsletter is never mixed with personal mail from the same domain (gmail.com) or with other lists from the same company (linkedin.com). Senders with no rhythm (a usual gap over about 100 days) are left out.</div>',
              '<div class="an-detect-method-tag">Every card on this page</div>',
            '</div>',
          '</div>',
          '<div class="an-detect-method">',
            '<div class="an-detect-method-icon an-detect-icon-2"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></div>',
            '<div class="an-detect-method-body">',
              '<div class="an-detect-method-title">Frequency</div>',
              '<div class="an-detect-method-desc">Set by the sender&#39;s <em>usual gap</em>: the typical (median) time between its emails, so one long pause or one burst doesn&#39;t decide it. Daily is up to 1.5 days, Every few days up to 4, Weekly up to 10, Bi-weekly up to 25, Monthly up to 55 and Quarterly up to 100.</div>',
              '<div class="an-detect-method-tag">Daily · Every few days · Weekly · Bi-weekly · Monthly · Quarterly</div>',
            '</div>',
          '</div>',
          '<div class="an-detect-method">',
            '<div class="an-detect-method-icon an-detect-icon-4"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg></div>',
            '<div class="an-detect-method-body">',
              '<div class="an-detect-method-title">Newsletter</div>',
              '<div class="an-detect-method-desc">Mail sent through a mailing list carries a <em>List-Unsubscribe</em> or <em>List-Id</em> header (the one that puts an Unsubscribe link at the top of your mail app). A sender is a Newsletter when most of its emails have one. The headers are recorded during a scan; until a sync has recorded them the count shows a dash.</div>',
              '<div class="an-detect-method-tag">Newsletter badge and tab</div>',
            '</div>',
          '</div>',
        '</div>',
        '<div class="an-detect-glossary">',
          '<div class="an-detect-gloss-title">On each card</div>',
          '<dl>',
            '<dt>Emails</dt><dd>How many emails this sender has in the folders you are viewing.</dd>',
            '<dt>Usual gap</dt><dd>The typical number of days between its emails.</dd>',
            '<dt>Last email</dt><dd>When its most recent email arrived.</dd>',
            '<dt>Select icon</dt><dd>Selects every email from this sender for review, move or delete.</dd>',
          '</dl>',
          '<div class="an-detect-gloss-title">In the summary</div>',
          '<dl>',
            '<dt>Recurring senders</dt><dd>Every sender on this page.</dd>',
            '<dt>High frequency</dt><dd>Senders that are Daily or Every few days.</dd>',
            '<dt>Emails from recurring senders</dt><dd>All emails from the senders on this page.</dd>',
          '</dl>',
        '</div>',
        '</div>',
        '<div class="an-detect-footer">',
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/></svg>',
          'Results follow the folder filter at the top of the dashboard.',
        '</div>',
      '</div>',
    ].join('');

    document.body.appendChild(overlay);

    document.getElementById('anDetectModalClose').addEventListener('click', function() { overlay.remove(); });
    overlay.addEventListener('click', function(e) { if (e.target === overlay) overlay.remove(); });
  }

  window.renderSubscriptions = function () {
    var panel = document.getElementById('subscriptionsView');
    if (!panel) return;

    var msgs = anGetFilteredMsgs();
    var grid = document.getElementById('subscriptionsGrid');

    if (!msgs.length) {
      if (grid) grid.innerHTML = '<div class="an-empty">No emails loaded. Scan your mailbox first.</div>';
      return;
    }

    // Always recompute from current filtered messages — respects folder selection
    var data = anComputeSubStats(msgs);
    anRenderSubUI(data, _subFreqFilter);

    var tabs = document.getElementById('subscriptionsTabs');
    if (tabs && !tabs._subWired) {
      tabs._subWired = true;
      tabs.addEventListener('click', function(e) {
        var btn = e.target.closest('.an-tab');
        if (!btn) return;
        _subFreqFilter = btn.getAttribute('data-freq');
        anRenderSubUI(anComputeSubStats(anGetFilteredMsgs()), _subFreqFilter);
      });
    }
  };

  function anRenderSubUI(data, freqFilter) {
    if (freqFilter !== 'All' && freqFilter !== 'Newsletter' && AN_FREQ_ORDER.indexOf(freqFilter) < 0) freqFilter = _subFreqFilter = 'All';
    var chartEl = document.getElementById('subscriptionsChart');
    var statsEl = document.getElementById('subscriptionsStats');
    var grid    = document.getElementById('subscriptionsGrid');
    var subtitle= document.getElementById('subscriptionsSubtitle');

    // Filter
    var filtered = freqFilter === 'All'
      ? data
      : freqFilter === 'Newsletter'
        ? data.filter(function(s) { return s.is_newsletter; })
        : data.filter(function(s) { return s.frequency === freqFilter; });
    var nl = data.filter(function(s) { return s.is_newsletter; }).length;
    var nlText = data.newsletterKnown ? fmtNum(nl) : '—';   // rescan to read the mailing-list headers

    if (subtitle) {
      subtitle.innerHTML =
        fmtNum(data.length) + ' recurring senders &nbsp;·&nbsp; ' +
        (data.newsletterKnown ? fmtNum(nl) + ' newsletters' : 'newsletters appear after the next sync') +
        ' &nbsp;<a class="an-detect-link" id="anDetectInfoLink" href="javascript:void(0)">How is this detected? &#9432;</a>';
      var infoLink = document.getElementById('anDetectInfoLink');
      if (infoLink) infoLink.addEventListener('click', anShowSubDetectionInfo);
    }

    var slices = AN_FREQ_ORDER, freqCounts = {};
    slices.forEach(function(f) { freqCounts[f] = 0; });
    data.forEach(function(s) { freqCounts[s.frequency]++; });

    var tabs = document.getElementById('subscriptionsTabs');
    if (tabs) {
      tabs.innerHTML = ['All', 'Newsletter'].concat(slices).map(function(f) {
        var n = f === 'All' ? fmtNum(data.length) : f === 'Newsletter' ? nlText : fmtNum(freqCounts[f]);
        return '<button type="button" class="an-tab' + (f === freqFilter ? ' active' : '') + '" data-freq="' + f + '">' + f + ' (' + n + ')</button>';
      }).join('');
    }

    // Frequency mix as a donut; each frequency keeps its colour on the cards below.
    if (chartEl && window.echarts) {
      window._ipChart.mount(chartEl);
      chartEl._echartsInstance.setOption({
        tooltip: { trigger: 'item', formatter: function(p) { return p.name + ': ' + fmtNum(p.value) + ' senders (' + p.percent + '%)'; } },
        series: [{
          type: 'pie', radius: ['42%', '72%'], center: ['50%', '50%'],
          data: slices.filter(function(f) { return freqCounts[f]; }).map(function(f) {
            return { name: f, value: freqCounts[f], itemStyle: { color: anFreqColor(f) } };
          }),
          label: { formatter: '{b}\n{d}%', fontSize: 11 },
          itemStyle: { borderColor: 'transparent', borderWidth: 2 },
        }]
      }, true);
    }

    // Stats sidebar
    if (statsEl) {
      var totalEmails = data.reduce(function(s, r) { return s + r.email_count; }, 0);
      statsEl.innerHTML =
        '<div class="an-stat-row"><span class="an-stat-val">' + fmtNum(data.length) + '</span><span class="an-stat-lbl">Recurring senders</span></div>' +
        '<div class="an-stat-row"><span class="an-stat-val">' + nlText + '</span><span class="an-stat-lbl">Newsletters</span></div>' +
        '<div class="an-stat-row"><span class="an-stat-val">' + fmtNum(totalEmails) + '</span><span class="an-stat-lbl">Emails from recurring senders</span></div>' +
        '<div class="an-stat-row"><span class="an-stat-val">' + fmtNum(freqCounts['Daily'] + freqCounts['Every few days']) + '</span><span class="an-stat-lbl">High frequency</span></div>';
    }

    // Cards grid
    if (grid) {
      if (!filtered.length) {
        grid.innerHTML = '<div class="an-empty">No senders in this frequency category.</div>';
        return;
      }
      grid.innerHTML = filtered.slice(0, 60).map(function(s) {
        var lastDate  = s.last_date_unix ? new Date(s.last_date_unix * 1000).toLocaleDateString() : '—';
        var nlBadge   = s.is_newsletter ? '<span class="an-sub-badge an-sub-badge-nl">Newsletter</span>' : '';
        var freqBadge = '<span class="an-sub-badge an-sub-badge-freq">' + s.frequency + '</span>';
        var picked    = anSubPicked(s.sender);
        var who       = privacyOn() ? '••••••••' : esc(s.name || displayEmail(s.sender));
        var addr      = privacyOn() || !s.name ? '' : esc(displayEmail(s.sender));
        var btns      = '<button type="button" class="an-sub-icon-btn an-sub-sel-btn' + (picked ? ' active' : '') + '" data-sender="' + esc(s.sender) + '"' +
                        ' title="' + (picked ? 'Clear these emails from the selection' : 'Select these emails for review') + '" aria-pressed="' + picked + '">' + AN_ICON_SELECT + '</button>';
        return '<div class="an-sub-card" style="border-left-color:' + anFreqColor(s.frequency) + '">' +
          '<div class="an-sub-head">' +
            '<div class="an-sub-who"><div class="an-sub-domain">' + who + '</div>' + (addr ? '<div class="an-sub-addr">' + addr + '</div>' : '') + '</div>' +
            '<div class="an-sub-card-footer">' + btns + '</div>' +
          '</div>' +
          '<div class="an-sub-badges">' + freqBadge + nlBadge + '</div>' +
          '<div class="an-sub-meta">' +
            '<div><strong>' + fmtNum(s.email_count) + '</strong>emails</div>' +
            '<div><strong>~' + s.interval_days + ' days</strong>usual gap</div>' +
            '<div><strong>' + lastDate + '</strong>last email</div>' +
          '</div>' +
        '</div>';
      }).join('');

      // Select (or clear) every email from this sender for the review pill, like the other analytics views.
      grid.querySelectorAll('.an-sub-sel-btn').forEach(function(btn) {
        btn.addEventListener('click', function(e) {
          e.stopPropagation();
          var sender = btn.getAttribute('data-sender'), on = !anSubPicked(sender), sel = window._ip.selectedIds;
          anGetFilteredMsgs().forEach(function(m) { if (anSenderKey(m) === sender) on ? sel.add(m.id) : sel.delete(m.id); });
          btn.classList.toggle('active', on);
          btn.title = on ? 'Clear these emails from the selection' : 'Select these emails for review';
          btn.setAttribute('aria-pressed', String(on));
          window._ip.selectionChanged();
        });
      });

    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  READING PANE — shared by Browse (avatar colours, decoding fixes, the detail view)
  // ══════════════════════════════════════════════════════════════════════════

  // 10 fixed, muted hues (Outlook-contact-style) — subtle enough for dark theme, evenly
  // spread so adjacent senders rarely collide. Assignment is a stable hash, not random,
  // so the same sender always gets the same color across renders/sessions.
  var VB_AVATAR_COLORS = [
    '#7c6af7', '#5b8def', '#3fb6c4', '#2fae8a', '#6cb44e',
    '#d3a13c', '#e08a4e', '#e0687a', '#cd6bc9', '#6e7fe0',
  ];
  function vbAvatarColor(key) {
    var str = String(key || '');
    var hash = 0;
    for (var i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) | 0;
    return VB_AVATAR_COLORS[Math.abs(hash) % VB_AVATAR_COLORS.length];
  }

  var VB_EMPTY_DETAIL =
    '<div class="vb-detail-empty">' +
      '<div class="vb-empty-glyph"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg></div>' +
      '<p class="vb-empty-title">Select an email</p>' +
      '<p class="vb-empty-sub">Read its content here.</p>' +
    '</div>';

  // Some bodies were decoded as Windows-1252 although they are UTF-8, which shows up as
  // "Â ", "â€™", "â‚¹"… Re-decode those runs for display (bodies already stored stay untouched).
  var VB_CP1252 = { 0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
    0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
    0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A,
    0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F };
  function vbCleanText(text) {
    var src = String(text || '');
    if (!/[Â-ô]/.test(src) || typeof TextDecoder === 'undefined') return src;
    var run = /[Â-ô][\u0080-¿€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]+/g;
    // A lone "Â" before whitespace is a non-breaking space whose second byte was flattened — drop it.
    return src.replace(run, function(chunk) {
      var bytes = [];
      for (var k = 0; k < chunk.length; k++) {
        var c = chunk.charCodeAt(k);
        bytes.push(VB_CP1252[c] !== undefined ? VB_CP1252[c] : c);
      }
      try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)); }
      catch (e) { return chunk; }
    }).replace(/\u00c2(?=[ \t\r\n\u00a0]|$)/g, '');
  }

  // The "Content" block of the reading pane: the body when it has been read, else a note ("Loading…").
  function vbBodySection(m, browse) {
    if (m.body_text) {
      var bodyContent = privacyOn()
        ? '<div class="vb-body-blur">Content hidden in privacy mode</div>'
        : '<div class="vb-body-text">' + vbFormatBody(vbCleanText(m.body_text)) + '</div>';
      return '<div class="vb-body"><div class="vb-body-label">Content</div>' + bodyContent + '</div>';
    }
    var note = browse && browse.bodyNote;
    if (!note && m.has_body && m.body_text == null) note = 'Loading…';
    return note ? '<div class="vb-body"><div class="vb-body-label">Content</div><div class="vb-body-empty">' + esc(note) + '</div></div>' : '';
  }

  function vbDetailHtml(m, browse) {
    var subject = privacyOn() ? '••••••••' : esc(m.subject || '(No Subject)');
    var sender  = privacyOn() ? '••••' : esc(m.sender || m.domain || '');
    var initial = privacyOn() ? '?' : (m.domain || '?')[0].toUpperCase();
    var date    = m.created_at ? new Date(m.created_at).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
    var size    = m.size ? (m.size > 1048576 ? (m.size / 1048576).toFixed(1) + ' MB' : Math.round(m.size / 1024) + ' KB') : '';

    return '<div class="vb-detail-head">' +
        '<div class="vb-detail-avatar" style="background:' + vbAvatarColor(m.sender || m.domain || '') + ';">' + initial + '</div>' +
        '<div class="vb-detail-headtext">' +
          '<div class="vb-detail-subject">' + subject + '</div>' +
          '<div class="vb-detail-sub">' + sender + ' &nbsp;·&nbsp; ' + esc(date) + (size ? ' &nbsp;·&nbsp; ' + size : '') + '</div>' +
        '</div>' +
      '</div>' +
      vbBodySection(m, browse);
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  BROWSE — search the full scanned mailbox, pick and read emails
  //  A virtual-scrolled list (53k+ rows stay smooth): only the rows in view exist in the DOM.
  // ══════════════════════════════════════════════════════════════════════════

  function brDefaultState() {
    return { query: '', sort: 'date-desc', folder: '', unread: false, lists: false, deep: false, range: '', from: '', to: '', group: 'when' };
  }
  var browseState = brDefaultState();

  // Date presets → [start, end) in local time; '' = any time. Custom uses the two calendar fields (inclusive days).
  var BR_RANGES = [
    ['', 'Any time'], ['today', 'Today'], ['7d', 'Last 7 days'], ['prevweek', 'Previous week'], ['30d', 'Last 30 days'],
    ['thismonth', 'This month'], ['lastmonth', 'Last month'], ['thisyear', 'This year'], ['custom', 'Custom range…'],
  ];
  function brRangeBounds(st) {
    var now = new Date(), day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    var add = function(d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; };
    switch (st.range) {
      case 'today':     return [day.getTime(), Infinity];
      case '7d':        return [add(day, -6).getTime(), Infinity];
      case '30d':       return [add(day, -29).getTime(), Infinity];
      case 'prevweek': { var monday = add(day, -((day.getDay() + 6) % 7)); return [add(monday, -7).getTime(), monday.getTime()]; }
      case 'thismonth': return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), Infinity];
      case 'lastmonth': return [new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(), new Date(now.getFullYear(), now.getMonth(), 1).getTime()];
      case 'thisyear':  return [new Date(now.getFullYear(), 0, 1).getTime(), Infinity];
      case 'custom': {
        var from = st.from ? new Date(st.from + 'T00:00:00').getTime() : -Infinity;
        var to = st.to ? add(new Date(st.to + 'T00:00:00'), 1).getTime() : Infinity;
        return [from, to];
      }
      default: return null;
    }
  }
  var BR_GROUPS = [['when', 'Group by when'], ['', 'No grouping'], ['sender', 'Group by sender'], ['domain', 'Group by domain'], ['month', 'Group by month']];
  // "When" buckets, newest first; the key is the rank so groups sort in this order. Weeks start on Monday.
  var BR_WHEN = ['Today', 'Yesterday', 'Earlier this week', 'Last week', 'Earlier this month', 'Older'];
  function brWhen(ts, now) {
    var d = new Date(now); d.setHours(0, 0, 0, 0);
    var today = d.getTime(), day = 864e5;
    var weekStart = today - ((d.getDay() + 6) % 7) * day;
    var monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    if (ts >= today) return 0;
    if (ts >= today - day) return 1;
    if (ts >= weekStart) return 2;
    if (ts >= weekStart - 7 * day) return 3;
    if (ts >= monthStart) return 4;
    return 5;
  }
  function brGroupKey(m, ts, by) {
    if (by === 'when') { var r = brWhen(ts, Date.now()); return { key: String(r), label: BR_WHEN[r] }; }
    if (by === 'sender') return { key: (m.senderEmail || '').toLowerCase(), label: privacyOn() ? '••••••••' : (m.senderName ? m.senderName + ' <' + displayEmail(m.senderEmail) + '>' : displayEmail(m.senderEmail) || '(unknown sender)') };
    if (by === 'domain') return { key: (m.domain || '').toLowerCase(), label: privacyOn() ? '••••' : (m.domain || '(unknown domain)') };
    var d = new Date(ts);
    return isNaN(d.getTime()) || !ts ? { key: '0000-00', label: 'Unknown date' }
      : { key: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'), label: d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) };
  }
  var brCollapsed = new Set();      // group keys folded shut; cleared when the grouping changes
  var brSelected = window._ip.selectedIds;   // the analytics selection — drives the floating pill + review modal
  var BR_ROW_HEIGHT = 64;            // must match .br-row height in styles.css
  var BR_VIRTUAL_BUFFER = 8;
  var brIndexCache = null;
  var brBodies = new Map();          // id → body for the last few emails opened, so going back costs no provider read
  var BR_BODY_CACHE_MAX = 50;

  function brFormatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  // A row's arrival: just the time today, otherwise the date and the time.
  function brFormatWhen(dateValue) {
    var d = new Date(dateValue);
    if (isNaN(d.getTime())) return 'Unknown date';
    var time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    if (d.toDateString() === new Date().toDateString()) return time;
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) + ', ' + time;
  }
  function brFormatDate(dateValue) {
    var d = new Date(dateValue);
    if (isNaN(d.getTime())) return 'Unknown date';
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  // Lower-cased search text and numeric timestamps, computed once per scan (~15 ms at 53k emails)
  // and kept OUT of the shared message objects, which the exports serialise. Filtering and
  // sorting then take roughly 1-30 ms per change at that size.
  function brIndex(all) {
    if (brIndexCache && brIndexCache.all === all && brIndexCache.n === all.length) return brIndexCache;
    var hay = new Array(all.length), ts = new Array(all.length);
    for (var i = 0; i < all.length; i++) {
      var m = all[i];
      hay[i] = ((m.subject || '') + '\n' + (m.senderName || '') + '\n' + (m.senderEmail || '') + '\n' +
                (m.domain || '') + '\n' + (m.folder || '') + '\n' + (m.account || '')).toLowerCase();
      ts[i] = Date.parse(m.date) || 0;
    }
    brIndexCache = { all: all, n: all.length, hay: hay, ts: ts };
    return brIndexCache;
  }

  // Indices into the message list that match the filters, in the chosen order.
  function brGetFiltered() {
    var all = getMessages(), ix = brIndex(all);
    var q = browseState.query.trim().toLowerCase(), out = [];
    var bounds = brRangeBounds(browseState);
    for (var i = 0; i < all.length; i++) {
      var m = all[i];
      if (browseState.folder && (m.folder || '') !== browseState.folder) continue;
      if (bounds && (ix.ts[i] < bounds[0] || ix.ts[i] >= bounds[1])) continue;
      if (browseState.unread && m.read) continue;
      if (browseState.lists && !m.listMail) continue;
      if (browseState.deep && !m.deepSearch) continue;
      if (q && ix.hay[i].indexOf(q) === -1) continue;
      out.push(i);
    }
    var sort = browseState.sort;
    out.sort(function(a, b) {
      if (sort === 'date-asc')    return ix.ts[a] - ix.ts[b];
      if (sort === 'size-desc')   return (Number(all[b].size) || 0) - (Number(all[a].size) || 0);
      if (sort === 'sender-asc')  return (all[a].senderEmail || '').localeCompare(all[b].senderEmail || '');
      if (sort === 'subject-asc') return (all[a].subject || '').localeCompare(all[b].subject || '');
      return ix.ts[b] - ix.ts[a];
    });
    return out;
  }

  /**
   * What the list shows, row by row: a number = a position in the returned `filtered` (an email), an object = a group
   * header. With grouping, `filtered` is reordered into group order so positions match the screen — shift-select and
   * select-all then follow what the user sees. Groups keep the chosen sort inside; by sender/domain the biggest group
   * comes first, by month the newest. A collapsed group shows only its header; its emails stay in `filtered`.
   */
  function brLayout(all, filtered) {
    var by = browseState.group;
    if (!by) return { filtered: filtered, rows: filtered.map(function(_, p) { return p; }) };
    var ts = brIndex(all).ts, groups = new Map();
    filtered.forEach(function(i) {
      var g = brGroupKey(all[i], ts[i], by);
      if (!groups.has(g.key)) groups.set(g.key, { key: g.key, label: g.label, mails: [] });
      groups.get(g.key).mails.push(i);
    });
    var list = Array.from(groups.values());
    list.sort(by === 'when' ? function(a, b) { return browseState.sort === 'date-asc' ? b.key - a.key : a.key - b.key; }
      : by === 'month' ? function(a, b) { return b.key.localeCompare(a.key); }
      : function(a, b) { return b.mails.length - a.mails.length || a.label.localeCompare(b.label); });
    var ordered = [], rows = [];
    list.forEach(function(g) {
      var items = g.mails.map(function(i) { ordered.push(i); return ordered.length - 1; });
      rows.push({ header: true, key: g.key, label: g.label, items: items });
      if (!brCollapsed.has(g.key)) rows.push.apply(rows, items);
    });
    return { filtered: ordered, rows: rows };
  }

  var BR_ICON_PANE = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="15" height="12" rx="1.5"/><path d="M12 4v12"/></svg>';
  var BR_ICON_CAL = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="14" height="12.5" rx="1.5"/><path d="M3 8.5h14M7 3v3M13 3v3"/></svg>';
  var BR_ICON_GROUP = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h14M6 10h11M6 15h11M3 10h.01M3 15h.01"/></svg>';
  var BR_ICON_SEARCH = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="9" r="6"/><path d="M17 17l-4.3-4.3"/></svg>';

  window.renderBrowse = function() {
    var panel = document.getElementById('browseView');
    if (!panel) return;

    var all = getMessages();
    panel._br = null;   // the pane below is rebuilt empty, so nothing may stay marked as open

    if (!all.length) {
      panel.innerHTML = '<div class="vb-shell">' +
        '<div class="vb-header"><div class="vb-title-block"><h2>Browse</h2>' +
          '<p class="vb-tagline">Search and read everything you\'ve scanned — select emails to review them</p></div></div>' +
        '<div class="vb-empty">' +
          '<div class="vb-empty-glyph vb-empty-glyph-lg"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg></div>' +
          '<h3>Nothing scanned yet</h3>' +
          '<p>Scan a mailbox first, then come back here to search it and pick the emails you want AI to know about.</p>' +
          '<div class="vb-empty-actions"><button type="button" class="vb-btn vb-btn-primary" data-nav="indexes">Go to Indexes</button></div>' +
        '</div></div>';
      panel.querySelector('[data-nav]').addEventListener('click', function(e) {
        var tab = document.querySelector('.tab.nav-item[data-view="' + e.currentTarget.getAttribute('data-nav') + '"]');
        if (tab) tab.click();
      });
      return;
    }

    var folderCounts = {};
    all.forEach(function(m) { if (m.folder) folderCounts[m.folder] = (folderCounts[m.folder] || 0) + 1; });
    var folders = Object.keys(folderCounts).sort();
    // The calendar is limited to the dates this account's mail actually spans.
    var tsAll = brIndex(all).ts, minTs = Infinity, maxTs = -Infinity;
    for (var t = 0; t < tsAll.length; t++) if (tsAll[t]) { if (tsAll[t] < minTs) minTs = tsAll[t]; if (tsAll[t] > maxTs) maxTs = tsAll[t]; }
    var isoDay = function(ms) { var d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
    var minDay = isFinite(minTs) ? isoDay(minTs) : '', maxDay = isFinite(maxTs) ? isoDay(maxTs) : '';

    panel.innerHTML =
      '<div class="vb-shell br-shell">' +
        '<div class="vb-header">' +
          '<div class="vb-title-block"><h2>Browse</h2><p class="vb-tagline">Search and read everything you\'ve scanned — select emails to review them</p></div>' +
          '<div class="vb-header-actions">' +
            '<button type="button" id="brDetailToggle" class="vb-icon-btn" title="Hide reading pane" aria-label="Toggle reading pane">' + BR_ICON_PANE + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="vb-statusbar" id="brStatus"></div>' +
        '<div class="vb-layout" id="brLayout"><div class="vb-list-panel">' +
        '<div class="br-toolbar">' +
          '<div class="br-search">' + BR_ICON_SEARCH +
            '<input type="text" id="brSearch" placeholder="Search subject, sender, folder…" autocomplete="off" aria-label="Search scanned emails">' +
            '<button type="button" id="brSearchClear" class="br-search-clear" title="Clear search" aria-label="Clear search" hidden>&times;</button>' +
          '</div>' +
          '<select id="brFolder" class="br-select" aria-label="Folder">' +
            '<option value="">All folders</option>' +
            folders.map(function(f) {
              return '<option value="' + esc(f) + '">' + esc(displayFolderName(f) || f) + ' (' + fmtNum(folderCounts[f]) + ')</option>';
            }).join('') +
          '</select>' +
          '<select id="brSort" class="br-select" aria-label="Sort">' +
            '<option value="date-desc">Newest first</option>' +
            '<option value="date-asc">Oldest first</option>' +
            '<option value="size-desc">Largest first</option>' +
            '<option value="sender-asc">Sender A→Z</option>' +
            '<option value="subject-asc">Subject A→Z</option>' +
          '</select>' +
          '<span class="br-iconsel" title="Date range">' + BR_ICON_CAL +
            '<select id="brRange" class="br-select" aria-label="Date range">' +
              BR_RANGES.map(function(r) { return '<option value="' + r[0] + '">' + r[1] + '</option>'; }).join('') +
            '</select></span>' +
          '<span class="br-iconsel" title="Group by">' + BR_ICON_GROUP +
            '<select id="brGroup" class="br-select" aria-label="Group by">' +
              BR_GROUPS.map(function(g) { return '<option value="' + g[0] + '">' + g[1] + '</option>'; }).join('') +
            '</select></span>' +
        '</div>' +
        '<div class="br-daterange" id="brDateRange" hidden>' +
          '<label>From <input type="date" id="brFrom" min="' + minDay + '" max="' + maxDay + '"></label>' +
          '<label>To <input type="date" id="brTo" min="' + minDay + '" max="' + maxDay + '"></label>' +
          '<span class="br-daterange-hint">Your emails span ' + esc(minDay ? brFormatDate(minTs) + ' – ' + brFormatDate(maxTs) : 'no dates') + '</span>' +
        '</div>' +
        '<div class="br-listbar">' +
          '<label class="br-selectall"><input type="checkbox" id="brSelectAll"><span id="brSelectAllLabel"></span></label>' +
          '<div class="br-chips">' +
            '<button type="button" class="br-chip" id="brUnread" aria-pressed="false">Unread</button>' +
            '<button type="button" class="br-chip" id="brLists" aria-pressed="false" title="Emails sent through a mailing list — they carry an Unsubscribe header">Has unsubscribe</button>' +
            '<button type="button" class="br-chip ds-only" id="brDeep" aria-pressed="false" title="Emails you added to Deep search — search also finds them by meaning">In Deep search</button>' +
          '</div>' +
        '</div>' +
        '<div id="brList" class="br-list" tabindex="0" aria-label="Scanned emails"><div class="br-spacer" id="brSpacer"></div></div>' +
        '</div>' +
        '<div class="vb-detail-panel"><div id="brDetail" class="vb-detail">' + VB_EMPTY_DETAIL + '</div></div>' +
        '</div>' +
      '</div>';

    brWire(panel, folderCounts);
  };

  function brWire(panel, folderCounts) {
    var search    = panel.querySelector('#brSearch');
    var clearBtn  = panel.querySelector('#brSearchClear');
    var folderSel = panel.querySelector('#brFolder');
    var sortSel   = panel.querySelector('#brSort');
    var unreadBtn = panel.querySelector('#brUnread');
    var list      = panel.querySelector('#brList');

    var rangeSel  = panel.querySelector('#brRange');
    var groupSel  = panel.querySelector('#brGroup');
    var rangeBox  = panel.querySelector('#brDateRange');
    var fromIn    = panel.querySelector('#brFrom');
    var toIn      = panel.querySelector('#brTo');

    search.value    = browseState.query;
    folderSel.value = folderCounts[browseState.folder] ? browseState.folder : '';
    browseState.folder = folderSel.value;
    sortSel.value   = browseState.sort;
    rangeSel.value  = browseState.range;
    groupSel.value  = browseState.group;
    fromIn.value    = browseState.from;
    toIn.value      = browseState.to;
    rangeBox.hidden = browseState.range !== 'custom';

    rangeSel.addEventListener('change', function() {
      browseState.range = rangeSel.value;
      rangeBox.hidden = browseState.range !== 'custom';
      if (browseState.range === 'custom' && !fromIn.value) fromIn.focus();
      brRefresh(panel, true);
    });
    [fromIn, toIn].forEach(function(inp) {
      inp.addEventListener('change', function() {
        browseState.from = fromIn.value; browseState.to = toIn.value;
        if (fromIn.value) toIn.min = fromIn.value;   // "to" never before "from"
        brRefresh(panel, true);
      });
    });
    groupSel.addEventListener('change', function() { browseState.group = groupSel.value; brCollapsed.clear(); brRefresh(panel, true); });

    // Reading pane can fold away for a wider list; opening an email brings it back.
    var layoutRoot = panel.querySelector('#brLayout'), paneBtn = panel.querySelector('#brDetailToggle');
    panel._brSetPane = function(hidden) {
      layoutRoot.classList.toggle('vb-detail-hidden', hidden);
      paneBtn.classList.toggle('active', hidden);
      paneBtn.title = hidden ? 'Show reading pane' : 'Hide reading pane';
    };
    paneBtn.addEventListener('click', function() { panel._brSetPane(!layoutRoot.classList.contains('vb-detail-hidden')); });

    var debounce = null;
    search.addEventListener('input', function() {
      browseState.query = search.value;
      clearBtn.hidden = !search.value;
      clearTimeout(debounce);
      debounce = setTimeout(function() { brRefresh(panel, true); }, 120);
    });
    search.addEventListener('keydown', function(e) {
      if (e.key === 'Escape' && search.value) { search.value = ''; browseState.query = ''; clearBtn.hidden = true; brRefresh(panel, true); }
    });
    clearBtn.addEventListener('click', function() {
      search.value = ''; browseState.query = ''; clearBtn.hidden = true; search.focus(); brRefresh(panel, true);
    });
    folderSel.addEventListener('change', function() { browseState.folder = folderSel.value; brRefresh(panel, true); });
    sortSel.addEventListener('change',   function() { browseState.sort   = sortSel.value;   brRefresh(panel, true); });
    function toggleChip(btn, key) {
      btn.addEventListener('click', function() {
        browseState[key] = !browseState[key];
        btn.classList.toggle('active', browseState[key]);
        btn.setAttribute('aria-pressed', String(browseState[key]));
        brRefresh(panel, true);
      });
    }
    toggleChip(unreadBtn, 'unread');
    var listsBtn = panel.querySelector('#brLists');
    toggleChip(listsBtn, 'lists');
    listsBtn.classList.toggle('active', browseState.lists); listsBtn.setAttribute('aria-pressed', String(browseState.lists));
    var deepBtn = panel.querySelector('#brDeep');
    toggleChip(deepBtn, 'deep');
    deepBtn.classList.toggle('active', browseState.deep); deepBtn.setAttribute('aria-pressed', String(browseState.deep));
    unreadBtn.classList.toggle('active', browseState.unread); unreadBtn.setAttribute('aria-pressed', String(browseState.unread));
    clearBtn.hidden = !search.value;

    // Select all matches.
    panel.querySelector('#brSelectAll').addEventListener('change', function(e) {
      var st = panel._br;
      st.filtered.forEach(function(i) { var id = st.all[i].id; e.target.checked ? brSelected.add(id) : brSelected.delete(id); });
      brSelectionChanged(panel);
    });

    // Row interaction: the checkbox selects (shift = range); anywhere else on the row opens it in the reading pane.
    list.addEventListener('click', function(e) {
      var head = e.target.closest('.br-group');
      if (head) {
        var st0 = panel._br, g = st0.rows[Number(head.getAttribute('data-row'))];
        if (!g || !g.header) return;
        if (!e.target.closest('.br-check')) {
          brCollapsed.has(g.key) ? brCollapsed.delete(g.key) : brCollapsed.add(g.key);
          brRefresh(panel, false);
          return;
        }
        var allOn = g.items.every(function(p) { return brSelected.has(st0.all[st0.filtered[p]].id); });
        g.items.forEach(function(p) { var id = st0.all[st0.filtered[p]].id; allOn ? brSelected.delete(id) : brSelected.add(id); });
        brSelectionChanged(panel);
        return;
      }
      var row = e.target.closest('.br-row');
      if (!row) return;
      var st = panel._br, idx = Number(row.getAttribute('data-idx'));;
      if (!e.target.closest('.br-check')) { brOpen(panel, idx); return; }
      var on = !brSelected.has(st.all[st.filtered[idx]].id);
      var a = e.shiftKey && st.lastIdx != null ? Math.min(st.lastIdx, idx) : idx;
      var b = e.shiftKey && st.lastIdx != null ? Math.max(st.lastIdx, idx) : idx;
      for (var i = a; i <= b; i++) {
        var id = st.all[st.filtered[i]].id;
        on ? brSelected.add(id) : brSelected.delete(id);
      }
      st.lastIdx = idx;
      brSelectionChanged(panel);
    });
    // Let the native checkbox click fall through to the row handler exactly once.
    list.addEventListener('change', function(e) { e.stopPropagation(); });

    var raf = false;
    list.addEventListener('scroll', function() {
      if (raf) return; raf = true;
      requestAnimationFrame(function() { raf = false; brRenderRows(panel); });
    });

    brRefresh(panel, true);
  }

  // Recompute what matches, then repaint. `resetScroll` = the filter changed, go back to the top.
  function brRefresh(panel, resetScroll) {
    var all = getMessages();
    var laid = brLayout(all, brGetFiltered());
    var filtered = laid.filtered, rows = laid.rows;
    var prev = panel._br || {};
    panel._br = { all: all, filtered: filtered, rows: rows, lastIdx: resetScroll ? null : prev.lastIdx, openId: prev.openId };

    var list = panel.querySelector('#brList');
    var spacer = panel.querySelector('#brSpacer');
    if (resetScroll && list) list.scrollTop = 0;
    if (spacer) spacer.style.height = (rows.length * BR_ROW_HEIGHT) + 'px';
    brPaint(panel);
  }

  function brPaint(panel) {
    var st = panel._br; if (!st) return;
    var total = st.all.length, matched = st.filtered.length;
    var status = panel.querySelector('#brStatus');
    if (status) {
      status.innerHTML =
        '<span class="vb-stat vb-stat-total"><span class="vb-stat-value">' + fmtNum(total) + '</span><span class="vb-stat-label">scanned</span></span>' +
        (matched !== total ? '<span class="vb-stat"><span class="vb-stat-value">' + fmtNum(matched) + '</span><span class="vb-stat-label">match' + (matched === 1 ? '' : 'es') + '</span></span>' : '');
    }

    // Select-all checkbox + label reflect the matches.
    var n = matched, checkedHere = 0;
    for (var i = 0; i < n; i++) if (brSelected.has(st.all[st.filtered[i]].id)) checkedHere++;
    var cb = panel.querySelector('#brSelectAll'), label = panel.querySelector('#brSelectAllLabel');
    if (cb) {
      cb.disabled = n === 0;
      cb.checked = n > 0 && checkedHere === n;
      cb.indeterminate = checkedHere > 0 && checkedHere < n;
    }
    if (label) {
      label.textContent = n === 0 ? 'No matches'
        : checkedHere > 0 ? fmtNum(checkedHere) + ' of ' + fmtNum(n) + ' selected'
        : 'Select all ' + fmtNum(n) + (n === 1 ? ' match' : ' matches');
    }

    // Empty state vs rows
    var list = panel.querySelector('#brList'), spacer = panel.querySelector('#brSpacer');
    var existingEmpty = panel.querySelector('.br-empty');
    if (existingEmpty) existingEmpty.remove();
    if (!matched) {
      spacer.innerHTML = '';
      var hasFilter = browseState.query || browseState.folder || browseState.unread || browseState.lists || browseState.deep || browseState.range;
      var empty = document.createElement('div');
      empty.className = 'br-empty';
      empty.innerHTML = '<div class="vb-empty-glyph">' + BR_ICON_SEARCH + '</div>' +
        '<p class="vb-empty-title">No emails match</p>' +
        '<p class="vb-empty-sub">' + (hasFilter ? 'Try a different search, or clear the filters.' : 'There is nothing to show.') + '</p>' +
        (hasFilter ? '<button type="button" class="vb-btn" id="brClearFilters">Clear filters</button>' : '');
      list.appendChild(empty);
      var cf = empty.querySelector('#brClearFilters');
      if (cf) cf.addEventListener('click', function() {
        var keepSort = browseState.sort, keepGroup = browseState.group;
        browseState = brDefaultState(); browseState.sort = keepSort; browseState.group = keepGroup;
        panel.querySelector('#brSearch').value = ''; panel.querySelector('#brSearchClear').hidden = true;
        panel.querySelector('#brFolder').value = '';
        panel.querySelector('#brRange').value = ''; panel.querySelector('#brDateRange').hidden = true;
        panel.querySelector('#brFrom').value = ''; panel.querySelector('#brTo').value = '';
        ['#brUnread', '#brLists', '#brDeep'].forEach(function(s) { var b = panel.querySelector(s); b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); });
        brRefresh(panel, true);
      });
      return;
    }
    brRenderRows(panel);
  }

  function brGroupHtml(panel, g, rowPos) {
    var st = panel._br, on = 0;
    g.items.forEach(function(p) { if (brSelected.has(st.all[st.filtered[p]].id)) on++; });
    var open = !brCollapsed.has(g.key);
    return '<div class="br-group' + (open ? '' : ' collapsed') + '" data-row="' + rowPos + '" style="top:' + (rowPos * BR_ROW_HEIGHT) + 'px;" role="button" aria-expanded="' + open + '" title="' + (open ? 'Collapse' : 'Expand') + ' this group">' +
      '<span class="br-check" title="Select or clear every email in this group"><input type="checkbox"' + (on && on === g.items.length ? ' checked' : '') + ' aria-label="Select this group"></span>' +
      '<span class="br-group-chev" aria-hidden="true"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8l4 4 4-4"/></svg></span>' +
      '<span class="br-group-label">' + esc(g.label) + '</span>' +
      '<span class="br-group-count">' + fmtNum(g.items.length) + ' email' + (g.items.length === 1 ? '' : 's') + (on ? ' · ' + fmtNum(on) + ' selected' : '') + '</span>' +
    '</div>';
  }

  function brRowHtml(panel, m, idx, rowPos) {
    var mid         = String(m.id);
    var checked     = brSelected.has(m.id);
    var identity    = m.senderEmail || m.domain || '';
    var initial     = privacyOn() ? '?' : ((m.senderName || m.domain || m.senderEmail || '?')[0] || '?').toUpperCase();
    var subject     = privacyOn() ? '••••••••' : esc(m.subject || '(No Subject)');
    var senderName  = privacyOn() ? '••••••••' : esc(m.senderName || displayEmail(m.senderEmail));
    var senderEmail = privacyOn() ? '' : esc(displayEmail(m.senderEmail) || '');
    var unread      = !m.read;
    return '<div class="br-row' + (checked ? ' checked' : '') + (panel._br.openId === mid ? ' selected' : '') + (unread ? ' unread' : '') +
        '" data-id="' + esc(mid) + '" data-idx="' + idx + '" style="top:' + (rowPos * BR_ROW_HEIGHT) + 'px;">' +
      '<span class="br-check"><input type="checkbox"' + (checked ? ' checked' : '') + ' aria-label="Select email"></span>' +
      '<div class="br-avatar" style="background:' + vbAvatarColor(identity) + ';">' + esc(initial) + '</div>' +
      '<div class="br-main">' +
        '<div class="br-subject-line">' + (unread ? '<span class="br-unread-dot" title="Unread"></span>' : '') +
          '<button type="button" class="br-subject" title="Read this email">' + subject + '</button></div>' +
        '<div class="br-meta"><strong>' + senderName + '</strong>' + (senderEmail ? ' <span class="br-email">' + senderEmail + '</span>' : '') +
          ' <span class="br-dot">·</span> <span>' + esc(displayFolderName(m.folder) || 'Unknown folder') + '</span></div>' +
      '</div>' +
      '<div class="br-side">' +
        '<span class="br-date">' + esc(brFormatWhen(m.date)) + '</span>' +
        '<span class="br-side-row">' + (window._ip.dsChip ? window._ip.dsChip(m) : '') +
          '<span class="br-size">' + esc(brFormatBytes(m.size)) + '</span></span>' +
      '</div>' +
    '</div>';
  }

  // Render only the rows in (or just outside) the viewport.
  function brRenderRows(panel) {
    var st = panel._br; if (!st) return;
    var list = panel.querySelector('#brList'), spacer = panel.querySelector('#brSpacer');
    if (!list || !spacer || !st.filtered.length) return;
    var start = Math.max(0, Math.floor(list.scrollTop / BR_ROW_HEIGHT) - BR_VIRTUAL_BUFFER);
    var count = Math.ceil(list.clientHeight / BR_ROW_HEIGHT) + BR_VIRTUAL_BUFFER * 2;
    var end = Math.min(st.rows.length, start + count);
    var html = '';
    for (var i = start; i < end; i++) {
      var r = st.rows[i];
      html += typeof r === 'number' ? brRowHtml(panel, st.all[st.filtered[r]], r, i) : brGroupHtml(panel, r, i);
    }
    spacer.innerHTML = html;
  }

  // Selection lives in the shared analytics set — repaint here, then let the floating pill catch up.
  function brSelectionChanged(panel) {
    brPaint(panel);
    window._ip.selectionChanged();
  }
  // Deep search changed which emails carry the chip — re-filter and redraw the rows in place (scroll kept).
  window._ip.refreshBrowse = function() {
    var panel = document.getElementById('browseView');
    if (panel && panel._br) brRefresh(panel, false);
  };
  window.paintBrowse = function() {
    var panel = document.getElementById('browseView');
    if (panel && panel._br) brPaint(panel);
  };

  // Show one email in the reading pane. The body is read on demand; the pane never goes blank while it loads.
  function brOpen(panel, idx) {
    var st = panel._br, m = st.all[st.filtered[idx]];
    if (!m) return;
    var mid = String(m.id);
    st.openId = mid;
    if (panel._brSetPane) panel._brSetPane(false);   // clicking a row always means "show me this email"
    brRenderRows(panel);
    brReadInto(panel.querySelector('#brDetail'), m, function() { return panel._br && panel._br.openId === mid; });
  }

  /**
   * Show one scanned email (a MessageRecord) in `detail`, reading its body on demand. `stillOpen()` says whether the
   * user is still on this email when the body arrives. Shared with the selection review dialog.
   */
  function brReadInto(detail, m, stillOpen) {
    var mid = String(m.id);
    function show(body, note) {
      var email = displayEmail(m.senderEmail) || '';
      detail.innerHTML = vbDetailHtml({
        id: m.id, subject: m.subject, domain: m.domain, created_at: m.date, size: m.size, body_text: body,
        sender: m.senderName && email ? m.senderName + ' <' + email + '>' : (m.senderName || email),
      }, { bodyNote: note });
      var head = detail.querySelector('.vb-detail-head');
      if (head && window._ip.dsPaneBar) head.insertAdjacentHTML('afterend', window._ip.dsPaneBar(m));
      detail.scrollTop = 0;
    }
    var NO_TEXT = 'This email has no readable text.';
    if (brBodies.has(mid)) { show(brBodies.get(mid), NO_TEXT); return; }
    show(null, 'Loading…');
    browser.runtime.sendMessage({ action: 'getMailBody', mailId: m.id }).then(function(r) {
      if (r && r.error) { if (stillOpen()) show(null, 'Couldn\'t read this email\'s content: ' + r.error); return; }
      var body = (r && r.body_text) || '';
      brBodies.set(mid, body);
      if (brBodies.size > BR_BODY_CACHE_MAX) brBodies.delete(brBodies.keys().next().value);
      if (stillOpen()) show(body, NO_TEXT);
    }).catch(function() {
      if (stillOpen()) show(null, 'Couldn\'t read this email\'s content');
    });
  }

  window._ip.readMailInto = brReadInto;

  // Render plain-text email body with light markdown: bold, inline code, headings, bullets, URLs
  function vbFormatBody(text) {
    var lines = text.split('\n');
    var out = '';
    var inList = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      // Heading
      var hm = line.match(/^(#{1,3}) (.+)/);
      if (hm) {
        if (inList) { out += '</ul>'; inList = false; }
        var lvl = Math.min(hm[1].length + 2, 6);
        out += '<h' + lvl + ' class="vb-md-h">' + vbInline(hm[2]) + '</h' + lvl + '>';
        continue;
      }
      // Bullet list
      var lm = line.match(/^[\-\*\+] (.+)/);
      if (lm) {
        if (!inList) { out += '<ul class="vb-md-ul">'; inList = true; }
        out += '<li>' + vbInline(lm[1]) + '</li>';
        continue;
      }
      if (inList) { out += '</ul>'; inList = false; }
      // Blank line → spacer
      if (line.trim() === '') {
        out += '<div class="vb-md-gap"></div>';
      } else {
        out += '<p class="vb-md-p">' + vbInline(line) + '</p>';
      }
    }
    if (inList) out += '</ul>';
    return out;
  }

  function vbInline(text) {
    var s = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    s = s.replace(/`([^`\n]+)`/g, '<code class="vb-md-code">$1</code>');
    s = s.replace(/(https?:\/\/[^\s<>"]+)/g, '<a href="$1" target="_blank" rel="noopener" class="vb-md-link">$1</a>');
    return s;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  PER-ACCOUNT STATE — swapped when the active account changes (see account-session.js)
  //  The chat reads its fields straight from the account's session (the `chat` views above). What is kept here as
  //  plain variables is parked in the account being left and restored from the one being entered; everything that is
  //  only a cache of one account's data is dropped, and reloads on demand.
  // ══════════════════════════════════════════════════════════════════════════
  document.addEventListener('inboxpie:account-changed', function (e) {
    var from = e.detail.from, to = e.detail.to;
    if (from) {
      var parked = window._ip.session(from).browse;
      parked.state = browseState; parked.bodies = brBodies; parked.index = brIndexCache;
    }
    var mine = window._ip.session(to).browse;
    browseState  = mine.state  || brDefaultState();
    brBodies     = mine.bodies || new Map();
    brIndexCache = mine.index  || null;

    // Caches of the previous account's Groups and keywords.
    _catDefs = null;
    _anKwCache = {};
  });

})();
