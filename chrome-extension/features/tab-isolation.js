/**
 * Tab grouping for automation-created tabs: each window gets its own
 * collapsed "Navigator: <browser name>" group, and a tab is only ever grouped
 * within the window it already lives in (chrome.tabs.group with a group from
 * another window MOVES the tab there — plan 86).
 */
var TabIsolation = (function() {
  var NAVIGATOR_PREFIX = 'Navigator';

  function groupName(browserName) {
    return NAVIGATOR_PREFIX + ': ' + (browserName || 'Chrome');
  }

  /** Existing navigator group in `windowId`, or null. callback(groupId|null, name) */
  function findGroup(windowId, callback) {
    Config.getBrowserName(function(browserName) {
      var expectedName = groupName(browserName);
      chrome.tabGroups.query({ windowId: windowId }, function(groups) {
        if (chrome.runtime.lastError || !groups) { callback(null, expectedName); return; }
        var existing = CDPUtils.findGroupByName(groups, expectedName) ||
          CDPUtils.findGroupByName(groups, NAVIGATOR_PREFIX);
        callback(existing ? existing.id : null, expectedName);
      });
    });
  }

  function collapse(groupId, props) {
    chrome.tabGroups.update(groupId, Object.assign({ collapsed: true }, props || {}), function() {
      if (chrome.runtime.lastError) {
        Logger.warn('[TabIsolation] Failed to update group:', chrome.runtime.lastError.message);
      }
    });
  }

  function groupTab(tabId, callback) {
    var done = function() { if (callback) callback(); };
    if (!chrome.tabGroups) { done(); return; }
    chrome.tabs.get(tabId, function(tab) {
      if (chrome.runtime.lastError || !tab) { done(); return; }
      var windowId = tab.windowId;
      findGroup(windowId, function(groupId, name) {
        // A new group must be created WITH the tab (tabIds is required) and
        // pinned to the tab's window.
        var opts = groupId
          ? { tabIds: tabId, groupId: groupId }
          : { tabIds: tabId, createProperties: { windowId: windowId } };
        chrome.tabs.group(opts, function(resultGroupId) {
          if (chrome.runtime.lastError) {
            Logger.warn('[TabIsolation] Failed to group tab:', tabId, chrome.runtime.lastError.message);
            done();
            return;
          }
          var id = groupId || resultGroupId;
          if (id) collapse(id, groupId ? null : { title: name, color: CDPUtils.getGroupColor() });
          done();
        });
      });
    });
  }

  function isolate(tabId) {
    groupTab(tabId);
  }

  return {
    NAVIGATOR_PREFIX: NAVIGATOR_PREFIX,
    findGroup: findGroup,
    groupTab: groupTab,
    isolate: isolate
  };
})();
