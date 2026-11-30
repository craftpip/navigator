var ForwardHandler = (function() {
  var SYNTHETIC_INPUT_METHODS = [
    'Input.dispatchKeyEvent',
    'Input.dispatchMouseEvent',
    'Input.dispatchTouchEvent'
  ];

  function execute(context) {
    var method = context.method;
    var params = context.params || {};
    var state = context._state;
    var target = resolveTarget(context, state);

    if (target.error) {
      Logger.warn('[Forward] ' + target.error.message + ':', context.sessionId, method);
      return Promise.reject(target.error);
    }
    var tabId = target.tabId;
    if (!tabId) {
      return Promise.reject({ code: CDPError.SERVER_ERROR, message: 'No target found for command: ' + method });
    }

    if (state && state.isTabAttached && !state.isTabAttached(tabId)) {
      Logger.warn('[Forward] Tab not attached, skipping:', method, tabId);
      return Promise.reject({ code: CDPError.SERVER_ERROR, message: 'Tab not attached: ' + tabId });
    }

    return ensureVisibleFor(method, tabId, params).then(function() {
      return chrome.debugger.sendCommand({ tabId: tabId }, method, params).then(function(result) {
        return result || {};
      });
    });
  }

  /**
   * Which tab a forwarded command runs on (plan 86, shared with Firefox):
   *   - explicit `tabId` on the message wins;
   *   - a sessionId we issued runs on that session's tab;
   *   - an unknown/stale sessionId is an error (-32001) — NEVER the current
   *     tab: guessing ran commands (input, navigation, evaluate) on whatever
   *     tab was attached last, i.e. possibly the user's own;
   *   - no sessionId (or the tabless browser pseudo-session) keeps the
   *     historical meaning: the current tab.
   */
  function resolveTarget(context, state) {
    if (context.tabId) return { tabId: context.tabId };
    var sessionId = context.sessionId;
    if (sessionId && sessionId !== CDPUtils.BROWSER_SESSION_ID) {
      var tabId = state && state.getSessionTabId ? state.getSessionTabId(sessionId) : null;
      if (tabId == null) return { error: CDPError.sessionNotFound() };
      return { tabId: tabId };
    }
    return { tabId: state && state.getCurrentTabId ? state.getCurrentTabId() : null };
  }

  function ensureVisibleFor(method, tabId, params) {
    var needsVisible = SYNTHETIC_INPUT_METHODS.indexOf(method) >= 0 ||
      (method === 'Page.captureScreenshot' && params && params.clip);
    if (!needsVisible) return Promise.resolve();

    return new Promise(function(resolve) {
      chrome.tabs.get(tabId, function(tab) {
        if (chrome.runtime.lastError || !tab) { resolve(tabId); return; }
        if (!tab.active) {
          chrome.tabs.update(tabId, { active: true }, function() {
            resolve(tabId);
          });
        } else {
          resolve(tabId);
        }
      });
    });
  }

  return {
    execute: execute,
    resolveTarget: resolveTarget
  };
})();
