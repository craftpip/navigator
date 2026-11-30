var TabIsolation = (function() {
  var NAVIGATOR_PREFIX = 'Navigator';

  /**
   * Firefox has no chrome.tabGroups — the closest to "don't clutter my tab
   * bar" is tabs.hide() (tabHide permission), which collapses automation tabs
   * out of the tab strip. Hidden tabs keep running and remain addressable via
   * BiDi (input activation handled in ForwardHandler.ensureVisibleFor).
   */
  function hasHideSupport() {
    return typeof chrome.tabs.hide === 'function';
  }

  /**
   * Firefox declares tabs.hide/show as promise-only (schema `async: true`, no
   * callback parameter): passing a callback makes the call throw synchronously
   * ("Incorrect argument types for tabs.hide"), which used to abort the
   * Target.createTarget that triggered it. Hiding is cosmetic, so a failure is
   * logged and never propagates.
   */
  function _setHidden(method, tabId) {
    if (!hasHideSupport()) return;
    try {
      var pending = chrome.tabs[method]([tabId]);
      if (pending && typeof pending.catch === 'function') {
        pending.catch(function(err) {
          Logger.warn('[TabIsolation] ' + method + ' failed:', tabId, err && err.message);
        });
      }
    } catch (err) {
      Logger.warn('[TabIsolation] ' + method + ' failed:', tabId, err && err.message);
    }
  }

  function isolate(tabId) { _setHidden('hide', tabId); }

  function unisolate(tabId) { _setHidden('show', tabId); }

  return {
    NAVIGATOR_PREFIX: NAVIGATOR_PREFIX,
    hasHideSupport: hasHideSupport,
    isolate: isolate,
    unisolate: unisolate
  };
})();