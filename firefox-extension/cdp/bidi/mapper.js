/**
 * The bidi-mapper — CDP <-> WebDriver BiDi transition layer.
 *
 * Pure translation tables + transformers. No browser.* dependency (except the
 * injected DOM-walk script strings, which run in the page, not here).
 *
 * Command path:  ForwardHandler gets {method, params, contextId} -> translateCommand
 *                -> {bidiMethod, bidiParams} -> BidiClient.send -> transformCommandResult
 * Event path:    BidiClient delivers {method, params} -> translateEvent -> 0..n CDP events
 *                -> ResponseBuilder.sendEvent with the CDP session of that context.
 */
var Mapper = (function() {
  'use strict';

  var UNSUPPORTED_CODE = -32601;

  /** Injected DOM-walk script (runs in the target context via script.evaluate). */
  var DOM_WALK_SCRIPT = ["(() => {",
    "  var MAX_DEPTH = 12, MAX_NODES = 2000, MAX_CHARS = 200;",
    "  var seq = 0, ids = new WeakMap();",
    "  function idFor(n){ if (!ids.has(n)) ids.set(n, ++seq); return ids.get(n); }",
    "  function walk(node, depth){",
    "    if (seq > MAX_NODES) return null;",
    "    var o = { nodeId: idFor(node), backendNodeId: idFor(node), nodeType: node.nodeType,",
    "              nodeName: node.nodeName, localName: node.localName || '',",
    "              childNodeCount: node.childNodes.length, attributes: [] };",
    "    if (node.nodeType === 1) {",
    "      for (var i = 0; i < node.attributes.length; i++) o.attributes.push(node.attributes[i].name, node.attributes[i].value);",
    "      if (node === document) { o.documentURL = location.href; o.baseURL = document.baseURI; }",
    "    }",
    "    if (node.nodeType === 3 && node.nodeValue != null) o.nodeValue = node.nodeValue.substring(0, MAX_CHARS);",
    "    if (node.nodeType !== 3 && depth < MAX_DEPTH) {",
    "      o.children = [];",
    "      for (var c = 0; c < node.childNodes.length; c++) {",
    "        var w = walk(node.childNodes[c], depth + 1);",
    "        if (w) o.children.push(w);",
    "      }",
    "    }",
    "    return o;",
    "  }",
    "  return JSON.stringify(walk(document, 0));",
    "})()"].join('\n');

  function domQueryScript(selector) {
    return ["(() => {",
      "  var el = document.querySelector(", JSON.stringify(selector), ");",
      "  if (!el) return JSON.stringify({ nodeId: 0 });",
      "  var seq = 0, ids = new WeakMap();",
      "  function idFor(n){ if (!ids.has(n)) ids.set(n, ++seq); return ids.get(n); }",
      "  var r = { nodeId: idFor(el), backendNodeId: idFor(el), nodeType: el.nodeType,",
      "            nodeName: el.nodeName, localName: el.localName || '',",
      "            childNodeCount: el.childNodes.length, attributes: [] };",
      "  for (var i = 0; i < el.attributes.length; i++) r.attributes.push(el.attributes[i].name, el.attributes[i].value);",
      "  if (el === document) { r.documentURL = location.href; r.baseURL = document.baseURI; }",
      "  return JSON.stringify(r);",
      "})()"].join('\n');
  }

  // ---------- input dispatch helpers ----------
  //
  // WebDriver BiDi input.performActions rules (spec §input):
  //   - every input source has a STRING id, unique per source type; the id
  //     keeps its input state (pressed keys/buttons) across calls, so each
  //     source type gets one fixed id and never shares it with another type;
  //   - pointer/wheel `origin` is the string "viewport" (or "pointer", or an
  //     element origin object) — never { type: 'viewport' };
  //   - pointer/wheel coordinates and deltas are integers;
  //   - a key action's `value` is a single code point / grapheme: named keys
  //     use the WebDriver key code points below, printable keys their text.

  var POINTER_SOURCE_ID = 'navigator-mouse';
  var KEY_SOURCE_ID = 'navigator-keyboard';
  var WHEEL_SOURCE_ID = 'navigator-wheel';

  // CDP MouseButton -> WebDriver button number.
  var MOUSE_BUTTONS = { left: 0, middle: 1, right: 2, back: 3, forward: 4 };

  // CDP/DOM `key` names -> WebDriver normalized key code points.
  var WEBDRIVER_KEYS = {
    Unidentified: '', Cancel: '', Help: '', Backspace: '',
    Tab: '', Clear: '', Enter: '', Shift: '',
    Control: '', Alt: '', Pause: '', Escape: '',
    PageUp: '', PageDown: '', End: '', Home: '',
    ArrowLeft: '', ArrowUp: '', ArrowRight: '', ArrowDown: '',
    Insert: '', Delete: '',
    F1: '', F2: '', F3: '', F4: '', F5: '', F6: '',
    F7: '', F8: '', F9: '', F10: '', F11: '', F12: '',
    Meta: '', ZenkakuHankaku: ''
  };
  // Right-hand modifiers have their own code points (selected by `code`).
  var WEBDRIVER_CODES = {
    ShiftRight: '', ControlRight: '', AltRight: '', MetaRight: ''
  };

  function toInt(n) {
    var v = Math.round(Number(n));
    return isFinite(v) ? v : 0;
  }

  /** Split a string into code points (surrogate pairs stay together). */
  function codePoints(str) {
    return Array.from(String(str || ''));
  }

  /** The single WebDriver key value for a CDP key event, or null. */
  function keyValue(params, useText) {
    if (params.code && WEBDRIVER_CODES[params.code]) return WEBDRIVER_CODES[params.code];
    if (params.key && WEBDRIVER_KEYS[params.key]) return WEBDRIVER_KEYS[params.key];
    if (useText && params.text && codePoints(params.text).length === 1) return params.text;
    if (params.key && codePoints(params.key).length === 1) return params.key;
    if (params.unmodifiedText && codePoints(params.unmodifiedText).length === 1) return params.unmodifiedText;
    return null;
  }

  function mouseToActions(params) {
    var x = toInt(params.x);
    var y = toInt(params.y);
    if (params.type === 'mouseWheel') {
      return [{
        type: 'wheel',
        id: WHEEL_SOURCE_ID,
        actions: [{
          type: 'scroll', x: x, y: y,
          deltaX: toInt(params.deltaX), deltaY: toInt(params.deltaY),
          duration: 0, origin: 'viewport'
        }]
      }];
    }
    var btn = MOUSE_BUTTONS[params.button] != null ? MOUSE_BUTTONS[params.button] : 0;
    var actions = [];
    var move = { type: 'pointerMove', x: x, y: y, duration: 0, origin: 'viewport' };
    if (params.type === 'mouseMoved') {
      actions.push(move);
    } else if (params.type === 'mousePressed') {
      actions.push(move, { type: 'pointerDown', button: btn });
    } else if (params.type === 'mouseReleased') {
      actions.push(move, { type: 'pointerUp', button: btn });
    } else {
      return null;
    }
    return [{ type: 'pointer', id: POINTER_SOURCE_ID, parameters: { pointerType: 'mouse' }, actions: actions }];
  }

  function keyToActions(params) {
    var type = params.type;
    var actions = [];
    if (type === 'keyDown' || type === 'rawKeyDown') {
      var down = keyValue(params, type === 'keyDown');
      if (down != null) {
        actions.push({ type: 'keyDown', value: down });
      } else if (type === 'keyDown' && params.text) {
        // Multi-code-point text with no single key (IME/compose output):
        // type it as a sequence; the matching keyUp then has nothing to lift.
        codePoints(params.text).forEach(function(ch) {
          actions.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
        });
      }
    } else if (type === 'keyUp') {
      // keyUp carries no text; lift by key name / code.
      var up = keyValue(params, false);
      if (up != null) actions.push({ type: 'keyUp', value: up });
    } else if (type === 'char') {
      // CDP `char` = text input with no key press of its own.
      codePoints(params.text).forEach(function(ch) {
        actions.push({ type: 'keyDown', value: ch }, { type: 'keyUp', value: ch });
      });
    } else {
      return null;
    }
    // Nothing mappable (e.g. an unknown named key): an explicit no-op pause
    // keeps the command valid instead of sending an empty/invalid value.
    if (!actions.length) actions.push({ type: 'pause', duration: 0 });
    return [{ type: 'key', id: KEY_SOURCE_ID, actions: actions }];
  }

  /**
   * Input.insertText body, run with script.callFunction and the text passed
   * as an ARGUMENT — never spliced into source, so quotes, backslashes, \r,
   * U+2028/2029 and any other character arrive verbatim. Inserts at the
   * caret through execCommand('insertText') (fires input events, respects
   * the selection); falls back to setRangeText for inputs/textareas. A
   * non-editable focus is left untouched (it used to overwrite the focused
   * element's textContent — e.g. the whole <body>).
   */
  var INSERT_TEXT_FUNCTION = [
    'function (text) {',
    '  var t = document.activeElement;',
    '  while (t && t.shadowRoot && t.shadowRoot.activeElement) t = t.shadowRoot.activeElement;',
    '  if (!t) return "no-active-element";',
    '  var isField = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;',
    '  if (!isField && !t.isContentEditable) return "not-editable";',
    '  try { if (document.execCommand("insertText", false, text)) return "inserted"; } catch (e) {}',
    '  if (isField) {',
    '    try {',
    '      var s = t.selectionStart, e2 = t.selectionEnd;',
    '      if (typeof s === "number" && typeof e2 === "number") t.setRangeText(text, s, e2, "end");',
    '      else t.value += text;',
    '    } catch (err) { t.value += text; }',
    '  } else {',
    '    var sel = window.getSelection();',
    '    if (sel && sel.rangeCount) { var r = sel.getRangeAt(0); r.deleteContents(); r.insertNode(document.createTextNode(text)); r.collapse(false); }',
    '    else t.appendChild(document.createTextNode(text));',
    '  }',
    '  t.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));',
    '  return "inserted";',
    '}'
  ].join('\n');

  // ---------- command table ----------

  var COMMAND_ROUTES = {
    'Page.navigate': {
      bidi: 'browsingContext.navigate',
      params: function(p, contextId) {
        return { context: contextId, url: p.url || 'about:blank', wait: p.waitLoad ? 'complete' : 'interactive' };
      },
      result: function(r) {
        return { frameId: r.navigation || null, loaderId: r.navigation || null, errorText: null };
      }
    },

    'Page.reload': {
      bidi: 'browsingContext.reload',
      params: function(p, contextId) {
        return { context: contextId, ignoreCache: !!p.ignoreCache };
      },
      result: function(r) {
        return { frameId: r.navigation || null, loaderId: r.navigation || null };
      }
    },

    'Page.captureScreenshot': {
      bidi: 'browsingContext.captureScreenshot',
      params: function(p, contextId) {
        var q = { context: contextId, format: 'image/png' };
        if (p.clip) {
          q.clip = { type: 'box', x: p.clip.x, y: p.clip.y, width: p.clip.width, height: p.clip.height };
        }
        return q;
      },
      result: function(r) {
        var d = r.data || '';
        if (d.indexOf('base64,') >= 0) d = d.slice(d.indexOf('base64,') + 7);
        return { data: d, format: 'png' };
      }
    },

    'Runtime.evaluate': {
      bidi: 'script.evaluate',
      params: function(p, contextId) {
        return {
          expression: p.expression,
          target: { context: contextId },
          awaitPromise: !!p.awaitPromise,
          returnByValue: true,
          userActivation: !!p.userGesture
        };
      },
      result: function(r) { return RuntimeResult.toCdpResult(r); }
    },

    'Runtime.callFunctionOn': {
      bidi: 'script.callFunction',
      params: function(p, contextId) {
        var args = (p.arguments || []).map(function(a) {
          return RuntimeResult.cdpArgToBidi(a);
        }).filter(function(a) { return a !== null; });
        return {
          functionDeclaration: p.functionDeclaration,
          target: { context: contextId },
          arguments: args,
          awaitPromise: !!p.awaitPromise,
          returnByValue: true,
          userActivation: !!p.userGesture
        };
      },
      result: function(r) { return RuntimeResult.toCdpResult(r); }
    },

    'Input.dispatchMouseEvent': {
      bidi: 'input.performActions',
      params: function(p, contextId) {
        var acts = mouseToActions(p);
        if (!acts) throw new Error('Unsupported mouse event type: ' + p.type);
        // `context` is required: input state is per top-level context.
        return { context: contextId, actions: acts };
      },
      result: function() { return {}; }
    },

    'Input.dispatchKeyEvent': {
      bidi: 'input.performActions',
      params: function(p, contextId) {
        var acts = keyToActions(p);
        if (!acts) throw new Error('Unsupported key event type: ' + p.type);
        // `context` is required: input state is per top-level context.
        return { context: contextId, actions: acts };
      },
      result: function() { return {}; }
    },

    'Input.insertText': {
      bidi: 'script.callFunction',
      params: function(p, contextId) {
        return {
          functionDeclaration: INSERT_TEXT_FUNCTION,
          arguments: [{ type: 'string', value: String(p.text == null ? '' : p.text) }],
          target: { context: contextId },
          awaitPromise: false,
          resultOwnership: 'none',
          userActivation: true
        };
      },
      // CDP Input.insertText returns an empty object.
      result: function() { return {}; }
    },

    'DOM.getDocument': {
      bidi: 'script.evaluate',
      params: function(p, contextId) {
        return { expression: DOM_WALK_SCRIPT, target: { context: contextId }, returnByValue: true };
      },
      result: function(r) {
        return { root: RuntimeResult.plainValue(r) || { nodeId: 0, nodeName: '#document' } };
      }
    },

    'DOM.querySelector': {
      bidi: 'script.evaluate',
      params: function(p, contextId) {
        return { expression: domQueryScript(p.selector || ''), target: { context: contextId }, returnByValue: true };
      },
      result: function(r) {
        var v = RuntimeResult.plainValue(r);
        return { nodeId: (v && v.nodeId) || 0 };
      }
    },

    'Network.enable': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Network.disable': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Page.enable': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Page.setLifecycleEventsEnabled': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Runtime.enable': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Runtime.disable': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Runtime.runIfWaitingForDebugger': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Target.setAutoAttach': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Target.setDiscoverTargets': { bidi: null, params: function() { return {}; }, result: function() { return {}; } },
    'Page.setDownloadBehavior': { bidi: null, params: function() { return {}; }, result: function() { return {}; } }
  };

  // ---------- event table ----------

  var EVENT_ROUTES = {
    'browsingContext.contextCreated': function(p) {
      return [{
        method: 'Target.attachedToTarget',
        params: {
          sessionId: CDPSessionManager.sessionForContext(p.context) || '',
          targetInfo: {
            targetId: p.context,
            type: 'page',
            title: '',
            url: p.url || 'about:blank',
            attached: !!CDPSessionManager.sessionForContext(p.context),
            canAccessOpener: false,
            browserContextId: 'default'
          }
        },
        context: p.context
      }];
    },

    'browsingContext.contextDestroyed': function(p) {
      return [{
        method: 'Target.detachedFromTarget',
        params: { sessionId: CDPSessionManager.sessionForContext(p.context) || '', targetId: p.context },
        context: p.context
      }];
    },

    'browsingContext.navigationStarted': function(p) {
      var url = p.url || p.navigation ? (p.url || 'about:blank') : 'about:blank';
      return [{
        method: 'Page.frameNavigated',
        params: {
          frame: {
            id: p.context,
            url: p.url || 'about:blank',
            mimeType: '',
            securityOrigin: '',
            loaderId: p.navigation || null,
            parentId: p.parent || undefined
          }
        },
        context: p.context
      }, {
        method: 'Page.lifecycleEvent',
        params: { frameId: p.context, loaderId: p.navigation || null, name: 'init', timestamp: Date.now() / 1000 },
        context: p.context
      }];
    },

    'browsingContext.domContentLoaded': function(p) {
      return [{
        method: 'Page.domContentEventFired',
        params: { timestamp: Date.now() / 1000 },
        context: p.context
      }, {
        method: 'Page.lifecycleEvent',
        params: { frameId: p.context, loaderId: p.loaderId || null, name: 'DOMContentLoaded', timestamp: Date.now() / 1000 },
        context: p.context
      }];
    },

    'browsingContext.load': function(p) {
      return [{
        method: 'Page.loadEventFired',
        params: { timestamp: Date.now() / 1000 },
        context: p.context
      }, {
        method: 'Page.frameStoppedLoading',
        params: { frameId: p.context },
        context: p.context
      }, {
        method: 'Page.lifecycleEvent',
        params: { frameId: p.context, loaderId: p.loaderId || null, name: 'load', timestamp: Date.now() / 1000 },
        context: p.context
      }];
    },

    'browsingContext.userPromptOpened': function(p) {
      return [{
        method: 'Page.javascriptDialogOpening',
        params: { message: p.message || '', type: p.type || 'alert', defaultPrompt: '' },
        context: p.context
      }];
    },

    'script.realmCreated': function(p) {
      return [{
        method: 'Runtime.executionContextCreated',
        params: {
          context: {
            id: hashRealmId(p.realm),
            origin: p.origin || '',
            name: p.type || '',
            auxData: { frameId: p.context || '', isDefault: true }
          }
        },
        context: p.context
      }];
    },

    'script.realmDestroyed': function(p) {
      return [{
        method: 'Runtime.executionContextDestroyed',
        params: { executionContextId: hashRealmId(p.realm) },
        context: p.context
      }];
    },

    'log.entryAdded': function(p) {
      var levelMap = { error: 'error', warn: 'warning', info: 'log', debug: 'debug', trace: 'log' };
      return [{
        method: 'Runtime.consoleAPICalled',
        params: {
          type: p.level === 'error' ? 'error' : 'log',
          args: p.args ? p.args.map(RuntimeResult.toCdp) : [{ type: 'string', value: String(p.text || '') }],
          executionContextId: hashRealmId(p.source && p.source.realm),
          timestamp: Date.now(),
          level: levelMap[p.level] || 'log',
          stackTrace: undefined
        },
        context: p.context || (p.source && p.source.context)
      }];
    },

    'network.responseCompleted': function(p) {
      var requestId = p.request && p.request.request;
      return [{
        method: 'Network.loadingFinished',
        params: {
          requestId: requestId || 'req-0',
          timestamp: Date.now() / 1000,
          encodedDataLength: (p.response && p.response.body && p.response.body.size) || 0
        },
        context: p.context
      }, {
        method: 'Network.responseReceived',
        params: {
          requestId: requestId || 'req-0',
          type: 'Document',
          response: {
            url: (p.response && p.response.url) || '',
            status: (p.response && p.response.status) || 200,
            statusText: (p.response && p.response.statusText) || '',
            headers: {},
            mimeType: (p.response && p.response.mimeType) || ''
          }
        },
        context: p.context
      }];
    }
  };

  /** Deterministic numeric id for a realm id string (CDP execution ids are ints). */
  function hashRealmId(realm) {
    if (realm == null) return 0;
    if (typeof realm === 'number') return realm;
    var h = 0;
    for (var i = 0; i < realm.length; i++) h = ((h << 5) - h + realm.charCodeAt(i)) | 0;
    return Math.abs(h) || 1;
  }

  // ---------- public API ----------

  function isMapped(method) {
    return Object.prototype.hasOwnProperty.call(COMMAND_ROUTES, method);
  }

  /**
   * CDP command -> { method, params } BiDi command.
   * @throws {Error} for unmapped methods (code propagated by callers).
   */
  function translateCommand(method, params, contextId) {
    var route = COMMAND_ROUTES[method];
    if (!route) {
      var err = new Error('UnsupportedOperation: ' + method);
      err.code = UNSUPPORTED_CODE;
      throw err;
    }
    if (!route.bidi) {
      // Local-only no-op routes (Network.enable etc.) — handled without BiDi.
      return null;
    }
    if (!contextId) {
      var err2 = new Error('No target context for command: ' + method);
      err2.code = -32000;
      throw err2;
    }
    return { method: route.bidi, params: route.params(params, contextId) };
  }

  function transformCommandResult(method, bidiResult) {
    var route = COMMAND_ROUTES[method];
    if (!route) return {};
    try {
      return route.result(bidiResult);
    } catch (e) {
      return {};
    }
  }

  /**
   * BiDi event -> array of { method, params, context } CDP events.
   * The caller resolves the CDP session from `context` and drops events for
   * contexts with no attached CDP session.
   */
  function translateEvent(method, params) {
    var fn = EVENT_ROUTES[method];
    if (!fn) return [];
    try {
      return fn(params || {}) || [];
    } catch (e) {
      Logger.warn('[Mapper] Event translation failed:', method, e.message);
      return [];
    }
  }

  /** Dispatch a BiDi event through CDP event routing. */
  function handleBiDiEvent(ev) {
    var events = translateEvent(ev.method, ev.params);
    if (events.length === 0) return;
    events.forEach(function(cdpEvent) {
      var sessionId = CDPSessionManager.sessionForContext(cdpEvent.context);
      var send = cdpEvent.method === 'Target.detachedFromTarget';
      if (!send && sessionId == null) return;
      ResponseBuilder.sendEvent(cdpEvent.method, cdpEvent.params, sessionId, ConnectionManager);
    });
    // After the events went out (they need the session id): the context is
    // gone, so its sessions and tab mapping go too, and the relay is told
    // via tab_detached (it ignores extension-sent Target.detachedFromTarget).
    if (ev.method === 'browsingContext.contextDestroyed' && ev.params) {
      CDPSessionManager.handleContextDestroyed(ev.params.context);
    }
  }

  function unsupportedMethod(method) {
    var err = new Error('UnsupportedOperation: ' + method);
    err.code = UNSUPPORTED_CODE;
    return err;
  }

  return {
    COMMAND_ROUTES: COMMAND_ROUTES,
    EVENT_ROUTES: EVENT_ROUTES,
    DOM_WALK_SCRIPT: DOM_WALK_SCRIPT,
    INSERT_TEXT_FUNCTION: INSERT_TEXT_FUNCTION,
    WEBDRIVER_KEYS: WEBDRIVER_KEYS,
    unsupportedMethod: unsupportedMethod,
    isMapped: isMapped,
    translateCommand: translateCommand,
    transformCommandResult: transformCommandResult,
    translateEvent: translateEvent,
    handleBiDiEvent: handleBiDiEvent
  };
})();