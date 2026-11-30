var SpecialHandler = (function() {
  function promisifyGetTargets() {
    return new Promise(function(resolve) {
      var resolved = false;
      var finish = function(targets) {
        if (!resolved) { resolved = true; resolve(targets || []); }
      };
      try {
        var res = chrome.debugger.getTargets(function(targets) {
          finish(targets);
        });
        // Chrome 116+ (MV3) may return a Promise instead of using the callback
        if (res && typeof res.then === 'function') {
          res.then(function(targets) { finish(targets); }).catch(function() { finish([]); });
        }
      } catch (e) {
        finish([]);
      }
    });
  }

  function targetAttachToTarget(context) {
    var state = context._state;
    var params = context.params || {};
    var targetId = params.targetId;
    var tabId = null;
    return Promise.resolve().then(function() {
      return resolveTabId(targetId);
    }).then(function(resolvedTabId) {
      tabId = resolvedTabId;
      if (!tabId) {
        throw new Error('Target not resolvable to a tab: ' + targetId + ' (id not in chrome.debugger.getTargets)');
      }
      if (!state.isTabAttached(tabId)) {
        return DebuggerManager.attach(tabId, targetId).then(function(attached) {
          if (!attached) throw new Error('Failed to attach to target ' + targetId + ' (tab ' + tabId + '): ' + DebuggerManager.getLastAttachError());
          state.addAttachedTab(tabId);
          state.isCDPCreatedTab(tabId) && SpecialHandler.addTabToAutomationGroup(tabId);
        });
      }
    }).then(function() {
      var sessionId = CDPUtils.generateSessionId();
      mapSession(state, sessionId, tabId, targetId);
      return { sessionId: sessionId };
    });
  }

  /**
   * Drop a CDP session; release chrome.debugger when it was the tab's last.
   *
   * The old guard was inverted (`tabId && !isTabAttached(tabId)` → detach(),
   * which itself returns early for an unattached tab), so the debugger was
   * never released and the "is debugging this browser" bar stayed up.
   * Several sessions may share one tab — the debugger attachment is per tab —
   * so it is released only when no session is left on it. The relay is told
   * (`tab_detached`), exactly like a user-initiated detach, so it purges the
   * session it would otherwise replay; the next attach re-attaches fresh.
   * Detaching an unknown/already-gone session stays a no-op `{}` (idempotent
   * cleanup — puppeteer's page.close() must not throw on a stale session).
   */
  function targetDetachFromTarget(context) {
    var state = context._state;
    var params = context.params || {};
    var sessionIds = [];
    if (params.sessionId) {
      sessionIds = [params.sessionId];
    } else if (params.targetId && state.sessionIdToTargetId) {
      state.sessionIdToTargetId.forEach(function(targetId, sessId) {
        if (targetId === params.targetId) sessionIds.push(sessId);
      });
    }

    var tabIds = [];
    sessionIds.forEach(function(sessId) {
      var tabId = unmapSession(state, sessId);
      if (tabId != null && tabIds.indexOf(tabId) === -1) tabIds.push(tabId);
    });

    return Promise.all(tabIds.map(function(tabId) {
      if (state.getSessionsForTab(tabId).length > 0) return null; // still in use
      if (!state.isTabAttached(tabId)) return null;
      return DebuggerManager.detach(tabId).then(function() {
        try {
          ConnectionManager.send({ type: 'tab_detached', tabId: tabId, reason: 'target_detached' });
        } catch (e) {}
        ConnectionManager.notify({ type: 'stateUpdate' });
      });
    })).then(function() { return {}; });
  }

  function targetCreateTarget(context) {
    var params = context.params || {};
    var url = params.url || 'about:blank';
    var needsNavigate = url !== 'about:blank' && url !== '';
    var wantWindow = !!(params.newWindow ||
      (params.browserContextId && params.browserContextId !== 'default'));
    return Config.promisifiedGetOpenInWindow().then(function(flag) {
      var createInWindow = wantWindow || flag === true;
      return createInWindow
        ? createWindowTab(url, needsNavigate, context)
        : createPlainTab(url, needsNavigate, context);
    });
  }

  // Flag OFF — today's behavior: a tab in the current window, grouped.
  function createPlainTab(url, needsNavigate, context) {
    var state = context._state;
    return new Promise(function(resolve, reject) {
      chrome.tabs.create({ url: 'about:blank', active: false }, function(tab) {
        if (!tab || !tab.id) {
          reject(new Error('Failed to create tab'));
          return;
        }
        var tabId = tab.id;
        state.addCDPCreatedTab(tabId);

        SpecialHandler.addTabToAutomationGroup(tabId, state);

        // Chrome registers the new tab in chrome.debugger.getTargets a beat
        // after tabs.create; resolve once it does so the targetId we hand back
        // is the REAL debuggable id (puppeteer attaches to it immediately).
        waitForTargetByTabId(tabId, 2000).then(function(target) {
          var targetId = target ? target.id : String(tabId);
          var realUrl = target && target.url ? target.url : url;
          if (needsNavigate) {
            chrome.tabs.update(tabId, { url: url }, function() {
              resolve({ targetId: targetId, tabId: tabId, url: realUrl, _sayGoodbye: true });
            });
          } else {
            resolve({ targetId: targetId, tabId: tabId, url: realUrl });
          }
        });
      });
    });
  }

  // Flag ON — a brand-new OS window (background, unfocused) holding one tab.
  // Skips tab grouping: a lone tab in its own window needs no collapsed group.
  function createWindowTab(url, needsNavigate, context) {
    var state = context._state;
    return new Promise(function(resolve, reject) {
      // chrome.windows.create has no `active` property (tabs.create does) —
      // `focused: false` is what keeps the new window off your screen.
      chrome.windows.create({ url: 'about:blank', focused: false, state: 'normal' }, function(win) {
        if (!win || !win.id || !win.tabs || !win.tabs[0] || !win.tabs[0].id) {
          reject(new Error('Failed to create window'));
          return;
        }
        var winId = win.id;
        var tabId = win.tabs[0].id;
        var browserContextId = 'window-' + winId;
        state.addCDPCreatedTab(tabId);
        state.addCDPCreatedWindow(winId);

        waitForTargetByTabId(tabId, 2000).then(function(target) {
          var targetId = target ? target.id : String(tabId);
          var realUrl = target && target.url ? target.url : url;
          state.bumpCDPCreatedWindow(winId);
          var base = {
            targetId: targetId,
            tabId: tabId,
            url: realUrl,
            windowId: winId,
            browserContextId: browserContextId
          };
          if (needsNavigate) {
            chrome.tabs.update(tabId, { url: url }, function() {
              base._sayGoodbye = true;
              resolve(base);
            });
          } else {
            resolve(base);
          }
        });
      });
    });
  }

  function targetActivateTarget(context) {
    var params = context.params || {};
    var targetId = params.targetId;
    if (!targetId) return {};
    return resolveTabId(targetId).then(function(tabId) {
      if (!tabId) return {};
      return new Promise(function(resolve) {
        chrome.tabs.update(tabId, { active: true }, function() {
          resolve({});
        });
      });
    }).catch(function() {
      return {};
    });
  }

  function targetCloseTarget(context) {
    var params = context.params || {};
    var targetId = params.targetId;
    if (!targetId) return { success: true };
    return resolveTabId(targetId).then(function(tabId) {
      if (!tabId) return { success: true };
      var state = context._state;
      return new Promise(function(resolve) {
        chrome.tabs.get(tabId, function(tab) {
          var finish = function() {
            if (state) {
              state.removeAttachedTab(tabId);
              state.removeCDPCreatedTab(tabId);
            }
            resolve({ success: true });
          };
          if (chrome.runtime.lastError || !tab || !tab.windowId) { finish(); return; }
          var windowId = tab.windowId;
          if (!state.cdpWindows.has('window-' + windowId)) {
            // Plain tab (or CDP tab in a shared window) — remove the tab
            // (Chrome auto-closes the window when the last tab goes anyway).
            chrome.tabs.remove(tabId, finish);
            return;
          }
          // CDP-created window — close the whole window when this is its last tab.
          chrome.windows.get(windowId, { populate: true }, function(win) {
            if (chrome.runtime.lastError || !win) { finish(); return; }
            if (win.tabs && win.tabs.length <= 1) {
              chrome.windows.remove(windowId, function() {
                if (!chrome.runtime.lastError) state.removeCDPCreatedWindow(windowId);
                finish();
              });
            } else {
              chrome.tabs.remove(tabId, finish);
            }
          });
        });
      });
    }).catch(function() {
      return { success: true };
    });
  }

  // ---------------------------------------------------------------- windows

  function normalizeChromeWindow(win) {
    var state = String(win.state || 'normal');
    var C = ['normal', 'minimized', 'maximized', 'fullscreen'];
    return {
      left: typeof win.left === 'number' ? win.left : 0,
      top: typeof win.top === 'number' ? win.top : 0,
      width: typeof win.width === 'number' ? win.width : 0,
      height: typeof win.height === 'number' ? win.height : 0,
      windowState: C.indexOf(state) !== -1 ? state : 'normal'
    };
  }

  function getWindowByTabId(tabId) {
    return new Promise(function(resolve, reject) {
      chrome.tabs.get(tabId, function(tab) {
        if (chrome.runtime.lastError || !tab) {
          reject(new Error('Tab not found: ' + tabId + (chrome.runtime.lastError ? ' — ' + chrome.runtime.lastError.message : '')));
          return;
        }
        resolve(tab.windowId);
      });
    });
  }

  function getChromeWindowById(windowId) {
    return new Promise(function(resolve, reject) {
      chrome.windows.get(windowId, function(win) {
        if (chrome.runtime.lastError || !win) {
          reject(new Error('Window not found: ' + windowId + (chrome.runtime.lastError ? ' — ' + chrome.runtime.lastError.message : '')));
          return;
        }
        resolve(win);
      });
    });
  }

  function getCurrentWindowId() {
    return new Promise(function(resolve, reject) {
      chrome.windows.getCurrent(function(win) {
        if (chrome.runtime.lastError || !win || win.id === undefined) {
          reject(new Error('No current window'));
          return;
        }
        resolve(win.id);
      });
    });
  }

  function resolveWindowId(context) {
    var params = context.params || {};
    if (params.windowId !== undefined && params.windowId !== null) {
      return Promise.resolve(Number(params.windowId));
    }
    if (params.targetId) {
      return resolveTabId(params.targetId).then(function(tabId) {
        if (!tabId) return Promise.reject(new Error('Target not resolvable to a tab: ' + params.targetId));
        return getWindowByTabId(tabId);
      });
    }
    return getCurrentWindowId();
  }

  function targetGetWindowForTarget(context) {
    var params = context.params || {};
    var targetId = params.targetId;
    if (!targetId) return Promise.reject(new Error('targetId is required'));
    return resolveWindowId(context).then(function(windowId) {
      return getChromeWindowById(windowId);
    }).then(function(win) {
      return { windowId: win.id, bounds: normalizeChromeWindow(win) };
    });
  }

  function targetGetWindowBounds(context) {
    return resolveWindowId(context).then(function(windowId) {
      return getChromeWindowById(windowId);
    }).then(function(win) {
      return { bounds: normalizeChromeWindow(win) };
    });
  }

  function targetSetWindowBounds(context) {
    var params = context.params || {};
    var raw = params.bounds || {};
    return resolveWindowId(context).then(function(windowId) {
      return new Promise(function(resolve, reject) {
        var updateInfo = {};
        if (raw.left !== undefined) updateInfo.left = Number(raw.left);
        if (raw.top !== undefined) updateInfo.top = Number(raw.top);
        if (raw.width !== undefined) updateInfo.width = Number(raw.width);
        if (raw.height !== undefined) updateInfo.height = Number(raw.height);
        if (raw.focused !== undefined) updateInfo.focused = !!raw.focused;
        if (raw.windowState !== undefined) {
          var st = String(raw.windowState).toLowerCase();
          if (['normal', 'minimized', 'maximized', 'fullscreen'].indexOf(st) === -1) {
            reject(new Error('Invalid windowState: ' + raw.windowState));
            return;
          }
          updateInfo.state = st;
        }
        var keys = Object.keys(updateInfo);
        if (keys.length === 0) {
          reject(new Error('bounds must specify at least one of left, top, width, height, focused, windowState'));
          return;
        }
        chrome.windows.update(windowId, updateInfo, function(win) {
          if (chrome.runtime.lastError || !win) {
            reject(new Error('Failed to update window ' + windowId + (chrome.runtime.lastError ? ' — ' + chrome.runtime.lastError.message : '')));
            return;
          }
          resolve({ bounds: normalizeChromeWindow(win) });
        });
      });
    });
  }

  function targetSetAutoAttach(context) {
    return {};
  }

  /**
   * Put an automation-created tab in the collapsed "Navigator: <name>" group
   * of ITS OWN window (TabIsolation owns the grouping logic). The old version
   * looked the group up in the first window chrome.tabs.query returned, so
   * chrome.tabs.group dragged agent tabs into another window.
   */
  function addTabToAutomationGroup(tabId) {
    TabIsolation.groupTab(tabId);
  }

  function mapSession(state, sessionId, tabId, targetId) {
    if (!state.sessionIdToTabId) {
      state.sessionIdToTabId = new Map();
      state.sessionIdToTargetId = new Map();
    }
    state.sessionIdToTabId.set(sessionId, tabId);
    state.sessionIdToTargetId.set(sessionId, targetId);
    state.addAttachedTab(tabId);
    state.setCurrentTabId && state.setCurrentTabId(tabId);
  }

  /** Remove one session; returns the tab it was on, or null if unknown. */
  function unmapSession(state, sessionId) {
    if (!sessionId || !state.sessionIdToTabId || !state.sessionIdToTabId.has(sessionId)) {
      return null;
    }
    var tabId = state.sessionIdToTabId.get(sessionId);
    state.sessionIdToTabId.delete(sessionId);
    if (state.sessionIdToTargetId) state.sessionIdToTargetId.delete(sessionId);
    return tabId;
  }

  function resolveTabId(targetId) {
    if (!targetId) return Promise.resolve(null);
    if (/^\d+$/.test(targetId)) {
      return Promise.resolve(parseInt(targetId, 10));
    }
    return promisifyGetTargets().then(function(targets) {
      var match = (targets || []).find(function(t) { return t.id === targetId; });
      return match && match.tabId ? match.tabId : null;
    });
  }

  function getTargetIdByTabId(tabId, state) {
    if (tabId && state && state.sessionIdToTargetId) {
      var found = null;
      state.sessionIdToTargetId.forEach(function(targetId, sessId) {
        if (state.sessionIdToTabId.get(sessId) === tabId) {
          found = targetId;
        }
      });
      if (found) return Promise.resolve(found);
    }
    return promisifyGetTargets().then(function(targets) {
      var match = (targets || []).find(function(t) { return t.tabId === tabId; });
      return match ? match.id : String(tabId);
    });
  }

  // Poll chrome.debugger.getTargets until a target with the given tabId
  // appears. Fresh tabs created via tabs.create take a moment to become
  // debuggable targets; returning early hands the client a fake id.
  function waitForTargetByTabId(tabId, timeoutMs) {
    var deadline = Date.now() + (timeoutMs || 1500);
    return new Promise(function(resolve) {
      (function poll() {
        promisifyGetTargets().then(function(targets) {
          var match = (targets || []).find(function(t) { return t.tabId === tabId; });
          if (match) { resolve(match); return; }
          if (Date.now() >= deadline) { resolve(null); return; }
          setTimeout(poll, 50);
        }).catch(function() { resolve(null); });
      })();
    });
  }

  return {
    targetAttachToTarget: targetAttachToTarget,
    targetDetachFromTarget: targetDetachFromTarget,
    targetCreateTarget: targetCreateTarget,
    targetActivateTarget: targetActivateTarget,
    targetCloseTarget: targetCloseTarget,
    targetGetWindowForTarget: targetGetWindowForTarget,
    targetGetWindowBounds: targetGetWindowBounds,
    targetSetWindowBounds: targetSetWindowBounds,
    targetSetAutoAttach: targetSetAutoAttach,
    addTabToAutomationGroup: addTabToAutomationGroup
  };
})();
