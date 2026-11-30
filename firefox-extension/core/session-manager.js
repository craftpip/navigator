/**
 * CDPSessionManager — maps the CDP session concept (what navigator's resource
 * model expects after Target.attachToTarget) onto WebDriver BiDi browsing
 * contexts (what Firefox's Remote Agent actually operates on), and correlates
 * contexts with real tabs.
 *
 * Maps maintained here (not on State):
 *   sessionId   -> { contextId, tabId }
 *   contextId   -> tabId        (_contextTabs)
 *   tabId       -> contextId    (_tabContexts)
 * plus FIFO pairing of `browsingContext.create` replies with `tabs.onCreated`
 * (the BiDi API exposes context ids, the tabs API exposes tab ids — the event
 * ordering is not guaranteed, so we bridge the two and pair in arrival order).
 */
var CDPSessionManager = (function() {
  'use strict';

  var _sessions = new Map();      // sessionId -> { contextId, tabId }
  var _contextTabs = new Map();   // contextId -> tabId
  var _tabContexts = new Map();   // tabId -> contextId
  var _knownContexts = new Set(); // every context id we've ever seen
  var _windowContexts = new Set();// context ids created as type:'window' (plan 56)
  var _unpairedContexts = [];     // { contextId, at } awaiting a tabs.onCreated
  var _stashedTabIds = [];        // { tabId, at } awaiting a browsingContext.create reply
  var _createsInFlight = 0;       // browsingContext.create commands awaiting a reply
  var _createdContexts = new Set();// contexts navigator created (Target.createTarget)

  // A create reply and its tabs.onCreated arrive within milliseconds of each
  // other; anything older in a pairing queue belongs to something else and
  // must not be paired (a stale entry would bind a context to the wrong tab).
  var PAIRING_WINDOW_MS = 5000;

  // ------------------------------------------------------------ mapping

  function addContextMapping(contextId, tabId) {
    if (!contextId) return;
    if (_contextTabs.has(contextId)) {
      var oldTab = _contextTabs.get(contextId);
      if (_tabContexts.get(oldTab) === contextId) _tabContexts.delete(oldTab);
    }
    _contextTabs.set(contextId, tabId);
    _tabContexts.set(tabId, contextId);
    _knownContexts.add(contextId);
  }

  function contextIdForTab(tabId) { return _tabContexts.get(tabId) || null; }
  function tabIdForContext(contextId) { return _contextTabs.get(contextId) || null; }

  function _fresh(entry) { return Date.now() - entry.at <= PAIRING_WINDOW_MS; }

  /**
   * Bracket a browsingContext.create command (SpecialHandler). Only tabs
   * that appear while one of OUR creates is in flight may be stashed for
   * pairing — a tab the user opens by hand (Ctrl+T, a link) at any other
   * time must never be bound to the next context navigator creates.
   */
  function beginCreate() { _createsInFlight++; }
  function endCreate() { if (_createsInFlight > 0) _createsInFlight--; }

  /** Called when a browsingContext.create reply lands with a context id. */
  function noteContextCreated(contextId, opts) {
    _knownContexts.add(contextId);
    _createdContexts.add(contextId);
    if (opts && opts.window) _windowContexts.add(contextId);
    _stashedTabIds = _stashedTabIds.filter(_fresh);
    if (_stashedTabIds.length) {
      _pairContextWithTab(contextId, _stashedTabIds.shift().tabId);
    } else {
      _unpairedContexts.push({ contextId: contextId, at: Date.now() });
    }
  }

  function _pairContextWithTab(contextId, tabId) {
    addContextMapping(contextId, tabId);
    // Window-created contexts (plan 56) must NOT be tab-hidden — hiding the
    // only tab of a fresh window leaves the user staring at an empty window.
    if (!_windowContexts.has(contextId)) {
      TabIsolation.isolate(tabId);
    }
  }

  /** Called on tabs.onCreated — pairs the oldest waiting context (FIFO) with the tab. */
  function handleTabCreated(tab) {
    var tabId = tab && tab.id;
    if (!tabId) return;
    _unpairedContexts = _unpairedContexts.filter(_fresh);
    if (_unpairedContexts.length) {
      _pairContextWithTab(_unpairedContexts.shift().contextId, tabId);
    } else if (_createsInFlight > 0) {
      _stashedTabIds.push({ tabId: tabId, at: Date.now() });
    }
    // else: a tab the user opened — nothing of ours is waiting for it.
  }

  /** tabs.onRemoved — forget a closed tab everywhere it could be pending. */
  function handleTabRemoved(tabId) {
    _stashedTabIds = _stashedTabIds.filter(function(e) { return e.tabId !== tabId; });
    if (State.getCurrentTabId() === tabId) State.setCurrentTabId(null);
  }

  /** Contexts navigator itself created and that are still open. */
  function getCreatedContexts() { return Array.from(_createdContexts); }

  /** True when the context was created as a real window (plan 56). */
  function isWindowContext(contextId) {
    return _windowContexts.has(contextId);
  }

  // ------------------------------------------------------------ sessions

  function createSession(contextId, tabId) {
    if (!contextId) return null;
    var sid = CDPUtils.generateSessionId();
    if (tabId) {
      addContextMapping(contextId, tabId);
      State.addAttachedTab(tabId);
      State.setCurrentTabId(tabId);
    }
    _sessions.set(sid, { contextId: contextId, tabId: tabId || null });
    State.addCDPClient(sid);
    return sid;
  }

  function findBySession(sessionId) { return _sessions.get(sessionId) || null; }

  function sessionForContext(contextId) {
    for (var it = _sessions.entries(); ; ) {
      var e = it.next();
      if (e.done) return null;
      if (e.value[1].contextId === contextId) return e.value[0];
    }
  }

  function isContextAttached(contextId) { return sessionForContext(contextId) != null; }

  function isTabAttached(tabId) {
    if (!tabId) return false;
    for (var it = _sessions.entries(); ; ) {
      var e = it.next();
      if (e.done) return false;
      var m = e.value[1];
      if (m.tabId === tabId) return true;
      if (m.contextId && _contextTabs.get(m.contextId) === tabId) return true;
    }
  }

  function detach(sessionId) {
    var m = _sessions.get(sessionId);
    if (!m) return Promise.resolve(null);
    _sessions.delete(sessionId);
    State.removeCDPClient(sessionId);
    if (m.tabId && !isTabAttached(m.tabId)) {
      State.removeAttachedTab(m.tabId);
    }
    return Promise.resolve(m);
  }

  function detachForTab(tabId) {
    var dels = [];
    var sessions = Array.from(_sessions.entries());
    sessions.forEach(function(pair) {
      if (pair[1].tabId === tabId) dels.push(pair[0]);
    });
    return Promise.all(dels.map(detach));
  }

  function detachAll() {
    var sessions = Array.from(_sessions.entries());
    sessions.forEach(function(pair) {
      _sessions.delete(pair[0]);
      State.removeCDPClient(pair[0]);
    });
    State.getAttachedTabIds().forEach(function(t) { State.removeAttachedTab(t); });
    State.setCurrentTabId(null);
    return Promise.resolve();
  }

  // ------------------------------------------------------------ attach / resolve

  /**
   * Target.attachToTarget targetId -> { contextId, tabId }.
   * Accepts: BiDi context ids, 'tab-<n>' tab handles, raw numeric tab ids.
   */
  function resolveContext(targetId) {
    var tabId = CDPUtils.parseTabTargetId(targetId);
    if (tabId != null) {
      return resolveTab(tabId);
    }
    var contextId = String(targetId);
    var known = _knownContexts.has(contextId) || _contextTabs.has(contextId) || sessionForContext(contextId);
    if (known) {
      State.setCurrentTabId(tabIdForContext(contextId));
      return Promise.resolve({ contextId: contextId, tabId: tabIdForContext(contextId) });
    }
    // Unknown string — accept optimistically; a bad context surfaces as a
    // clean BiDi error on the first mapped command, not a brittle guess.
    return Promise.resolve({ contextId: contextId, tabId: null });
  }

  /** Attach to a target, returning an existing or new CDP session id. */
  function attachToTarget(targetId) {
    return resolveContext(targetId).then(function(res) {
      if (!res || !res.contextId) {
        var e = new Error('Target not found');
        e.code = -32000;
        throw e;
      }
      var existing = sessionForContext(res.contextId);
      if (existing) return { sessionId: existing, contextId: res.contextId, tabId: res.tabId };
      var sid = createSession(res.contextId, res.tabId);
      return { sessionId: sid, contextId: res.contextId, tabId: res.tabId };
    });
  }

  /** Attach to a tab id directly (popup attach button). */
  function attachToTab(tabId) {
    return resolveTab(tabId).then(function(res) {
      if (!res || !res.contextId) {
        var e = new Error('Could not map tab ' + tabId + ' to a BiDi context');
        e.code = -32000;
        throw e;
      }
      var existing = sessionForContext(res.contextId);
      if (existing) return { sessionId: existing, contextId: res.contextId, tabId: tabId };
      var sid = createSession(res.contextId, tabId);
      return { sessionId: sid, contextId: res.contextId, tabId: tabId };
    });
  }

  function resolveTab(tabId) {
    return new Promise(function(resolve) {
      var known = contextIdForTab(tabId);
      if (known) {
        resolve({ contextId: known, tabId: tabId });
        return;
      }
      chrome.tabs.get(tabId, function(tab) {
        if (chrome.runtime.lastError || !tab) {
          resolve(null);
          return;
        }
        discoverContextForTab(tab).then(function(contextId) {
          resolve(contextId ? { contextId: contextId, tabId: tabId } : null);
        });
      });
    });
  }

  /**
   * Best-effort BiDi context lookup for a tab: getTree + URL match.
   *
   * This must NEVER guess. A wrong context binding is not a transient mistake:
   * it is persisted in _contextTabs/_tabContexts, so every later command aimed
   * at this tab is silently executed against somebody else's page — the user
   * watches one tab while the agent drives another. Guessing was especially
   * easy to hit because two tabs on the same URL (or a tab whose URL differs
   * from the context's after a redirect/normalization) both fell through to
   * "first free top-level context".
   *
   * So we only bind when the evidence is unambiguous:
   *   - an exact URL match, ignoring the fragment, and
   *   - exactly one unclaimed candidate.
   * Anything else returns null. An unresolved context is not lost: it stays
   * visible through getUnpairedContexts() and the caller reports "context
   * unknown" instead of driving the wrong tab.
   */
  function discoverContextForTab(tab) {
    return BidiClient.send('browsingContext.getTree', {}).then(function(tree) {
      var tops = (tree && tree.contexts) || [];
      if (!Array.isArray(tops) || tops.length === 0) return null;
      var wantUrl = (tab.url || '').split('#')[0];
      if (!wantUrl) return null; // no URL to correlate on — never guess

      var matches = tops.filter(function(c) {
        return wantUrl && (c.url || '').split('#')[0] === wantUrl;
      });
      if (matches.length === 0) return null; // NO fallback to the whole tree

      var free = matches.filter(function(c) { return !tabIdForContext(c.context); });
      // Ambiguous among free contexts, or already claimed: refuse to bind.
      if (free.length !== 1) return null;

      var pick = free[0];
      if (pick.context) {
        addContextMapping(pick.context, tab.id);
        _knownContexts.add(pick.context);
      }
      return pick.context || null;
    }).catch(function() { return null; });
  }

  // ------------------------------------------------------------ listing

  function getKnownContexts() {
    var out = Array.from(_knownContexts);
    _sessions.forEach(function(m) {
      if (out.indexOf(m.contextId) < 0) out.push(m.contextId);
    });
    return out;
  }

  /** BiDi contexts that don't (yet) map to a tab — surfaced in target lists. */
  function getUnpairedContexts() {
    return getKnownContexts().filter(function(c) { return !_contextTabs.has(c); });
  }

  /**
   * Tell navigator's relay a tab's CDP session is gone (same message the
   * Chrome extension sends from chrome.debugger.onDetach). The relay drops
   * Target.detachedFromTarget cdp_events from extensions and relies on this
   * to emit the session-scoped detach puppeteer's page.close() waits for and
   * to purge its stale session maps.
   */
  function _sendTabDetached(tabId, reason) {
    if (tabId == null) return;
    try {
      ConnectionManager.send({ type: 'tab_detached', tabId: tabId, reason: reason || '' });
    } catch (e) {}
  }

  /**
   * browsingContext.contextDestroyed — the tab/window closed (or navigated
   * its top-level context away). Every session bound to the context is dead:
   * drop it, drop the context<->tab mapping, and tell the relay.
   */
  function handleContextDestroyed(contextId) {
    if (!contextId) return;
    var tabId = tabIdForContext(contextId);
    var dead = [];
    _sessions.forEach(function(m, sid) { if (m.contextId === contextId) dead.push(sid); });
    dead.forEach(function(sid) {
      var m = _sessions.get(sid);
      _sessions.delete(sid);
      State.removeCDPClient(sid);
      if (m && m.tabId != null) tabId = tabId != null ? tabId : m.tabId;
    });
    if (_contextTabs.has(contextId)) {
      var t = _contextTabs.get(contextId);
      _contextTabs.delete(contextId);
      if (_tabContexts.get(t) === contextId) _tabContexts.delete(t);
    }
    _knownContexts.delete(contextId);
    _windowContexts.delete(contextId);
    _createdContexts.delete(contextId);
    _unpairedContexts = _unpairedContexts.filter(function(e) { return e.contextId !== contextId; });
    if (tabId != null) {
      if (!isTabAttached(tabId)) State.removeAttachedTab(tabId);
      if (State.getCurrentTabId() === tabId) State.setCurrentTabId(null);
      if (dead.length) _sendTabDetached(tabId, 'target_closed');
    }
  }

  /** Full teardown when the BiDi socket drops. */
  function handleBidiDisconnected() {
    // Every session id navigator holds is about to become unknown; tell the
    // relay per tab so it re-attaches instead of replaying dead sessions.
    var detachedTabs = [];
    _sessions.forEach(function(m) {
      var t = m.tabId != null ? m.tabId : _contextTabs.get(m.contextId);
      if (t != null && detachedTabs.indexOf(t) < 0) detachedTabs.push(t);
    });
    _sessions.clear();
    _contextTabs.clear();
    _tabContexts.clear();
    _knownContexts.clear();
    _windowContexts.clear();
    _unpairedContexts = [];
    _stashedTabIds = [];
    _createsInFlight = 0;
    _createdContexts.clear();
    State.getAttachedTabIds().forEach(function(t) { State.removeAttachedTab(t); });
    State.getCDPClients().forEach(function(c) { State.removeCDPClient(c.id); });
    // The "current tab" was a fallback target derived from a session that no
    // longer exists; keeping it would route session-less commands to a tab
    // nothing is attached to any more.
    State.setCurrentTabId(null);
    detachedTabs.forEach(function(t) { _sendTabDetached(t, 'bidi_disconnected'); });
  }

  return {
    addContextMapping: addContextMapping,
    contextIdForTab: contextIdForTab,
    tabIdForContext: tabIdForContext,
    noteContextCreated: noteContextCreated,
    handleTabCreated: handleTabCreated,
    handleTabRemoved: handleTabRemoved,
    handleContextDestroyed: handleContextDestroyed,
    beginCreate: beginCreate,
    getCreatedContexts: getCreatedContexts,
    endCreate: endCreate,
    isWindowContext: isWindowContext,
    createSession: createSession,
    findBySession: findBySession,
    sessionForContext: sessionForContext,
    isContextAttached: isContextAttached,
    isTabAttached: isTabAttached,
    detach: detach,
    detachForTab: detachForTab,
    detachAll: detachAll,
    resolveContext: resolveContext,
    attachToTarget: attachToTarget,
    attachToTab: attachToTab,
    discoverContextForTab: discoverContextForTab,
    getKnownContexts: getKnownContexts,
    getUnpairedContexts: getUnpairedContexts,
    handleBidiDisconnected: handleBidiDisconnected
  };
})();