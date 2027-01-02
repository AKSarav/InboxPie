// account-session.js — what the page remembers PER ACCOUNT while the app is open (until it closes).
//
// Every account has its own world: its chat (and which session is open), its Browse filters and open email, its
// row selection, the analytics view it was on. Switching account does not clear these — the account's own copy is
// swapped in, and swapped out again when you come back. The key is the account's mailbox id, the same id the main
// process scopes everything by.
//
// Loaded before every other script that keeps account-dependent state.
(function () {
  "use strict";

  window._ip = window._ip || {};
  var NONE = "_none";                 // no account is active yet (the wizard / home screen)
  var byAccount = {};
  window._ip.activeAccountId = null;

  function fresh() {
    return {
      // The AgentChat: the open session (its id is also LangGraph's thread id), its messages as drawn, the agent
      // chosen for it, and the sidebar's list of this account's saved sessions.
      chat: { sessionId: null, history: [], selectedAgent: "", agents: [], busy: false, sessions: [] },
      browse: { state: null, bodies: null, index: null },
      selection: [],                  // ids ticked on the analytics pages (shared with the floating pill)
      view: null,                     // the analytics view the account was last on
    };
  }

  /** The remembered state of an account — the active one unless an id is given. */
  window._ip.session = function (accountId) {
    var id = accountId || window._ip.activeAccountId || NONE;
    return byAccount[id] || (byAccount[id] = fresh());
  };

  /** Drop an account's remembered state (its data was reset, or the account was removed). */
  window._ip.forgetSession = function (accountId) {
    if (accountId) delete byAccount[accountId];
  };

  /**
   * Make `accountId` the active one and tell the rest of the page, so each part swaps in that account's state:
   * `inboxpie:account-changed` carries `{from, to}`. Called once per switch, after the dashboard was reset.
   */
  window._ip.setActiveAccount = function (accountId) {
    var from = window._ip.activeAccountId, to = accountId || null;
    if (from === to) return;
    window._ip.activeAccountId = to;
    document.dispatchEvent(new CustomEvent("inboxpie:account-changed", { detail: { from: from, to: to } }));
  };
})();
