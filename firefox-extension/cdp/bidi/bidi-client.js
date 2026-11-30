/**
 * BidiClient — the WebSocket to Firefox's Remote Agent (WebDriver BiDi endpoint).
 *
 * Handles the connection lifecycle: WS open -> mandatory `session.new` ->
 * `session.subscribe` (auto-subscribe to the modules navigator cares about).
 * JSON-RPC framing: { id, method, params } out, { id, result } replies with
 * id-correlated promises, { method, params } events to listeners.
 */
var BidiClient = (function() {
  'use strict';

  var SEND_TIMEOUT_MS = 30000;

  // Module/event names auto-subscribed once a session exists. Firefox 129+.
  var SUBSCRIPTIONS = [
    'browsingContext.contextCreated',
    'browsingContext.contextDestroyed',
    'browsingContext.navigationStarted',
    'browsingContext.domContentLoaded',
    'browsingContext.load',
    'browsingContext.userPromptOpened',
    'script.message',
    'script.realmCreated',
    'script.realmDestroyed',
    'log.entryAdded',
    'network.responseCompleted'
  ];

  var _ws = null;
  var _sessionId = null;
  var _browserVersion = null;
  var _browserName = null;
  var _nextId = 1;
  var _listeners = [];
  var _statusListeners = [];
  // The one in-flight connect attempt: { ws, url, callbacks[] }. Every
  // caller that needs a session while it is pending joins it instead of
  // opening (and killing each other with) its own socket.
  var _attempt = null;

  // ------------------------------------------------------------ accessors

  function getSocket() { return _ws; }
  function isConnected() { return !!(_ws && _ws.readyState === WebSocket.OPEN && _sessionId); }
  function getSessionId() { return _sessionId; }
  function getBrowserVersion() { return _browserVersion; }
  function getBrowserName() { return _browserName; }

  function setListener(fn) { _listeners.push(fn); }
  function addStatusListener(fn) { _statusListeners.push(fn); }

  function _notifyStatus() {
    for (var i = 0; i < _statusListeners.length; i++) {
      try { _statusListeners[i](); } catch (e) {}
    }
  }

  /** Pending replies belong to the socket the request went out on. */
  function _pendingOf(ws) {
    if (!ws._bidiPending) ws._bidiPending = new Map();
    return ws._bidiPending;
  }

  function _rejectPending(ws, message) {
    var pending = _pendingOf(ws);
    var list = Array.from(pending.values());
    pending.clear();
    list.forEach(function(p) { if (p.reject) p.reject(new Error(message)); });
  }

  function _finishAttempt(ws, result) {
    if (!_attempt || _attempt.ws !== ws) return;
    var callbacks = _attempt.callbacks;
    _attempt = null;
    callbacks.forEach(function(cb) { try { cb(result); } catch (e) {} });
  }

  /**
   * Drop the live session (socket closed or replaced, or disconnect()).
   * Only ever called for the CURRENT socket — a superseded socket's late
   * close must not wipe the session that replaced it.
   */
  function _teardownSession(reason) {
    var hadSession = !!_sessionId;
    _sessionId = null;
    _browserVersion = null;
    CDPSessionManager.handleBidiDisconnected();
    if (hadSession || State.isBidiConnected()) {
      State.setBidiConnected(false);
      State.setBidiError(reason);
      _notifyStatus();
    }
  }

  // ------------------------------------------------------------ lifecycle

  function connect(url, callback) {
    callback = callback || function() {};

    if (isConnected()) {
      callback({ success: true, already: true });
      return;
    }
    // Same target already being dialed (socket opening or session.new in
    // flight): join it.
    if (_attempt && _attempt.url === url && _attempt.ws === _ws &&
        (_ws.readyState === WebSocket.CONNECTING || _ws.readyState === WebSocket.OPEN)) {
      _attempt.callbacks.push(callback);
      return;
    }
    // A different URL (the popup's "Connect BiDi" with a new endpoint) or a
    // dead leftover socket: replace it. Its late onclose sees `_ws !== ws`
    // and only settles its own pending replies.
    if (_ws) {
      var old = _ws;
      _ws = null;
      if (_attempt && _attempt.ws === old) _finishAttempt(old, { success: false, error: 'superseded' });
      _teardownSession('BiDi connection replaced');
      try { old.close(); } catch (e) {}
      _rejectPending(old, 'BiDi connection replaced');
    }

    Logger.info('[BiDi] Connecting to', url);
    var ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      Logger.error('[BiDi] Failed to create WS:', e);
      State.setBidiError('Invalid BiDi URL: ' + url);
      _notifyStatus();
      callback({ success: false, error: String(e) });
      return;
    }
    _ws = ws;
    _attempt = { ws: ws, url: url, callbacks: [callback] };

    ws.onopen = function() {
      if (_ws !== ws) return;
      Logger.info('[BiDi] Socket open');
      _sendRaw(ws, { method: 'session.new', params: { capabilities: {} } }, {
        resolve: function(result) {
          if (_ws !== ws) return;
          _handleSessionNew(result);
          _finishAttempt(ws, { success: true, sessionId: _sessionId, browserVersion: _browserVersion });
        },
        reject: function(err) {
          if (_ws !== ws) return;
          Logger.error('[BiDi] session.new failed:', err.message);
          State.setBidiError('session.new: ' + err.message);
          _notifyStatus();
          _finishAttempt(ws, { success: false, error: err.message });
        }
      });
    };

    ws.onmessage = function(event) { _handleMessage(ws, event.data); };

    ws.onerror = function() {
      if (_ws !== ws) return;
      Logger.error('[BiDi] Socket error');
      State.setBidiError('BiDi WebSocket error');
      _notifyStatus();
    };

    ws.onclose = function(event) {
      var code = (event && event.code) || '';
      // This socket's own requests can never be answered now.
      _rejectPending(ws, 'BiDi connection closed');
      if (_ws !== ws) return; // superseded socket: the live one is untouched
      Logger.info('[BiDi] Closed:', code, event && event.reason);
      _ws = null;
      _finishAttempt(ws, { success: false, error: 'BiDi connection closed (' + code + ')' });
      _teardownSession('BiDi disconnected (' + code + ')');
    };
  }

  function disconnect() {
    var ws = _ws;
    _ws = null;
    if (ws) {
      if (_attempt && _attempt.ws === ws) _finishAttempt(ws, { success: false, error: 'disconnected' });
      try { ws.close(); } catch (e) {}
      _rejectPending(ws, 'BiDi disconnected');
    }
    // The socket's onclose now sees `_ws !== ws`, so tear down here.
    _teardownSession('BiDi disconnected');
  }

  function ensureConnected() {
    if (isConnected()) return;
    Config.getBidiUrl(function(url) {
      connect(url || Config.defaultBidiUrl);
    });
  }

  /**
   * Lazily ensure a live BiDi session before dispatching a command. If the
   * session dropped (e.g. the background event page suspended the WS, or the
   * Remote Agent wasn't up at extension load), this (re)connects so navigator
   * driving Firefox "just works" on the next CDP command instead of failing
   * forever with "BiDi not connected". Concurrent callers share ONE attempt.
   */
  function _ensureSession(timeoutMs) {
    return new Promise(function(resolve, reject) {
      if (isConnected()) { resolve(); return; }
      var settled = false;
      var timer = setTimeout(function() {
        if (settled) return;
        settled = true;
        reject(new Error('BiDi not connected'));
      }, timeoutMs || 4000);
      function done(res) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (res && res.success && isConnected()) resolve();
        else reject(new Error('BiDi not connected' + (res && res.error ? ': ' + res.error : '')));
      }
      // Join an attempt already in flight, whatever URL it dials.
      if (_attempt && _attempt.ws === _ws && _ws &&
          (_ws.readyState === WebSocket.CONNECTING || _ws.readyState === WebSocket.OPEN)) {
        _attempt.callbacks.push(done);
        return;
      }
      Config.getBidiUrl(function(url) {
        connect(url || Config.defaultBidiUrl, done);
      });
    });
  }

  // ------------------------------------------------------------ transport

  function _sendRaw(ws, msg, handlers) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (handlers && handlers.reject) handlers.reject(new Error('BiDi socket not open'));
      return;
    }
    var id = msg.id || (_nextId++);
    msg.id = id;
    var pending = _pendingOf(ws);
    if (handlers) pending.set(id, handlers);
    try {
      ws.send(JSON.stringify(msg));
    } catch (e) {
      pending.delete(id);
      if (handlers && handlers.reject) handlers.reject(e);
    }
  }

  function send(method, params, timeoutMs) {
    return _ensureSession().then(function() {
      return new Promise(function(resolve, reject) {
        var ws = _ws;
        if (!ws || ws.readyState !== WebSocket.OPEN || !_sessionId) {
          reject(new Error('BiDi not connected'));
          return;
        }
        var id = _nextId++;
        var timer = setTimeout(function() {
          var pending = _pendingOf(ws);
          if (pending.has(id)) { pending.delete(id); reject(new Error('BiDi timeout: ' + method)); }
        }, timeoutMs || SEND_TIMEOUT_MS);

        _sendRaw(ws, { id: id, method: method, params: params || {} }, {
          resolve: function(r) { clearTimeout(timer); resolve(r); },
          reject: function(e) { clearTimeout(timer); reject(e); }
        });
      });
    });
  }

  // ------------------------------------------------------------ protocol

  function _handleSessionNew(result) {
    _sessionId = result.sessionId || null;
    var caps = result.capabilities || {};
    _browserVersion = caps.browserVersion || null;
    _browserName = caps.browserName || 'firefox';
    Logger.info('[BiDi] Session established:', _sessionId, 'Firefox', _browserVersion);
    State.setBidiConnected(true);
    State.setBidiUrl(State.getBidiUrl() || Config.defaultBidiUrl);
    State.clearBidiError();
    _notifyStatus();
    _subscribe(_ws);
  }

  function _subscribe(ws) {
    _sendRaw(ws, { method: 'session.subscribe', params: { events: SUBSCRIPTIONS } }, {
      resolve: function() { Logger.info('[BiDi] Subscribed to events'); },
      reject: function(err) { Logger.warn('[BiDi] subscribe failed:', err.message); }
    });
  }

  function _handleMessage(ws, data) {
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      data.text().then(function(t) { _parse(ws, t); }).catch(function() {});
      return;
    }
    _parse(ws, data);
  }

  function _parse(ws, text) {
    var msg;
    try { msg = JSON.parse(text); } catch (e) { return; }

    var pending = _pendingOf(ws);
    if (msg.id != null && pending.has(msg.id)) {
      var p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.type === 'error' || msg.error) {
        var err = msg.error || {};
        // BiDi errors: { type:'error', error:'<code string>', message }.
        var errMsg = msg.message || (typeof err === 'object' ? err.message : null) ||
          ('BiDi error ' + (typeof err === 'string' ? err : (err.code || 'unknown')));
        if (p.reject) p.reject(new Error(errMsg));
      } else {
        if (p.resolve) p.resolve(msg.result || {});
      }
      return;
    }

    // Events from a superseded socket describe a session we no longer hold.
    if (msg.method && ws === _ws) {
      var ev = { method: msg.method, params: msg.params || {} };
      for (var i = 0; i < _listeners.length; i++) {
        try { _listeners[i](ev); } catch (e) {}
      }
    }
  }

  return {
    getSocket: getSocket,
    isConnected: isConnected,
    getSessionId: getSessionId,
    getBrowserVersion: getBrowserVersion,
    getBrowserName: getBrowserName,
    setListener: setListener,
    addStatusListener: addStatusListener,
    connect: connect,
    disconnect: disconnect,
    ensureConnected: ensureConnected,
    send: send
  };
})();
