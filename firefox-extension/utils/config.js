var Config = {
  // Reconnect backoff after a drop or a failed connect: doubles from the
  // base up to the cap, resets once navigator accepts the connection.
  RECONNECT_BASE_DELAY: 1000,
  RECONNECT_MAX_DELAY: 30000,
  HEARTBEAT_INTERVAL: 25000,
  // navigator pings every 15s and answers our pings; this much silence on an
  // open socket means it is dead.
  LIVENESS_TIMEOUT: 60000,
  BADGE_COLORS: {
    CONNECTED: '#4CAF50',
    PAIRING: '#FF9800',
    ERROR: '#F44336',
    OFF: '#9E9E9E'
  },
  PIN_EXPIRY_MS: 60000,
  DEBUG: true,

  getServerUrl: function(callback) {
    chrome.storage.local.get(['serverUrl'], function(result) {
      callback(result.serverUrl || '');
    });
  },

  saveServerUrl: function(url, callback) {
    chrome.storage.local.set({ serverUrl: url }, callback || function() {});
  },

  // Random two-word default (e.g. "amber-falcon") instead of a fixed
  // "Chrome"/"Firefox": the name is this browser's identity on the navigator
  // server, so two browsers both left on the default would collide. Generated
  // once, saved, and reused — it only changes when the user types a new name.
  _NAME_ADJECTIVES: ['amber', 'bold', 'brisk', 'calm', 'clever', 'cosmic', 'crimson', 'dapper', 'eager', 'electric',
    'fancy', 'frosty', 'gentle', 'golden', 'happy', 'hidden', 'icy', 'jolly', 'keen', 'lively',
    'lucky', 'lunar', 'mellow', 'misty', 'nimble', 'noble', 'odd', 'olive', 'plucky', 'polar',
    'quick', 'quiet', 'rapid', 'royal', 'rusty', 'shiny', 'silent', 'silver', 'sly', 'snowy',
    'solar', 'spicy', 'steady', 'sunny', 'swift', 'teal', 'tidy', 'tiny', 'vivid', 'wild',
    'witty', 'zesty', 'azure', 'breezy', 'cheery', 'dusty', 'fuzzy', 'grand', 'hazy', 'jade',
    'mighty', 'proud', 'ruby', 'velvet'],
  _NAME_NOUNS: ['badger', 'beacon', 'bison', 'canyon', 'comet', 'condor', 'coral', 'cricket', 'dolphin', 'eagle',
    'falcon', 'ferret', 'fjord', 'fox', 'gecko', 'glacier', 'harbor', 'hawk', 'heron', 'jaguar',
    'koala', 'lagoon', 'lemur', 'lynx', 'maple', 'meadow', 'meteor', 'moose', 'nebula', 'newt',
    'oasis', 'orca', 'otter', 'owl', 'panda', 'pebble', 'pine', 'puffin', 'quokka', 'raven',
    'reef', 'river', 'robin', 'sparrow', 'summit', 'tiger', 'toucan', 'tundra', 'valley', 'walrus',
    'willow', 'wombat', 'yak', 'zebra', 'acorn', 'bramble', 'cedar', 'delta', 'ember', 'grove',
    'island', 'marten', 'pelican', 'thistle'],

  randomBrowserName: function() {
    function pick(list) {
      var n = 0;
      try {
        var buf = new Uint32Array(1);
        crypto.getRandomValues(buf);
        n = buf[0];
      } catch (e) {
        n = Math.floor(Math.random() * 4294967296);
      }
      return list[n % list.length];
    }
    return pick(Config._NAME_ADJECTIVES) + '-' + pick(Config._NAME_NOUNS);
  },

  getBrowserName: function(callback) {
    chrome.storage.local.get(['browserName'], function(result) {
      var name = String(result.browserName || '').trim();
      if (name) {
        callback(name);
        return;
      }
      name = Config.randomBrowserName();
      chrome.storage.local.set({ browserName: name }, function() { callback(name); });
    });
  },

  saveBrowserName: function(name, callback) {
    chrome.storage.local.set({ browserName: name }, callback || function() {});
  },

  // The browser's own words to the AI. Authored here, in the popup that the
  // person who actually uses this browser sees, and read by the model in
  // list_browsers / Target.getTargets. Empty means "no description".
  getBrowserDescription: function(callback) {
    chrome.storage.local.get(['browserDescription'], function(result) {
      callback(result.browserDescription || '');
    });
  },

  saveBrowserDescription: function(description, callback) {
    chrome.storage.local.set({ browserDescription: description || '' }, callback || function() {});
  },

  // ------------------------------------------------------------------
  // Session tokens are bound to the server that issued them (plan 87,
  // mirrors the Chrome extension's plan 86 — keep the two identical).
  //
  // Storage: `sessionTokens` = { <serverKey>: <token> }. A token is only
  // ever presented to the server it came from — switching the URL to a
  // different navigator never leaks the old pairing proof to it.
  //
  // serverKey normalization (shared with the Chrome extension):
  //   lowercase `host:port`, scheme dropped — ws/wss/http/https to the same
  //   host:port are ONE server identity (wss→ws fallback reaches the same
  //   relay). The port is the one that is actually dialed: explicit port
  //   wins; a bare host (no scheme) means navigator's default 1994; a
  //   scheme without a port means the scheme default (ws/http 80,
  //   wss/https 443). Paths, query strings and trailing slashes are ignored.
  //   e.g. "WSS://Relay.Example:1994/relay" -> "relay.example:1994",
  //        "10.69.1.164" -> "10.69.1.164:1994", "ws://relay" -> "relay:80".
  //
  // Migration: the legacy single `sessionToken` key (pre-plan-87 installs)
  // is moved under the key of the currently saved `serverUrl` the first
  // time any token accessor runs (background init calls one on every
  // wake), so an already-paired browser reconnects silently with no new
  // PIN. A legacy token with no saved URL cannot be bound to any server and
  // is dropped.
  serverKey: function(raw) {
    var input = String(raw || '').trim().toLowerCase();
    if (!input) return '';
    var scheme = '';
    var schemeIdx = input.indexOf('://');
    if (schemeIdx !== -1) {
      scheme = input.substring(0, schemeIdx);
      input = input.substring(schemeIdx + 3);
    }
    var hostPort = input.split(/[\/?#]/)[0].replace(/:+$/, '');
    if (!hostPort) return '';
    var host = hostPort;
    var port = '';
    if (hostPort.charAt(0) === '[') {
      // IPv6 literal: [::1]:1994
      var close = hostPort.indexOf(']');
      host = close === -1 ? hostPort : hostPort.substring(0, close + 1);
      var rest = close === -1 ? '' : hostPort.substring(close + 1);
      if (rest.charAt(0) === ':') port = rest.substring(1);
    } else {
      var colon = hostPort.lastIndexOf(':');
      if (colon !== -1) {
        host = hostPort.substring(0, colon);
        port = hostPort.substring(colon + 1);
      }
    }
    if (!port) {
      if (!scheme) port = '1994';
      else if (scheme === 'wss' || scheme === 'https') port = '443';
      else port = '80';
    }
    return host + ':' + port;
  },

  /** Read the token map, migrating the legacy single key first. */
  _loadSessionTokens: function(callback) {
    chrome.storage.local.get(['sessionTokens', 'sessionToken', 'serverUrl'], function(result) {
      var map = (result.sessionTokens && typeof result.sessionTokens === 'object') ? result.sessionTokens : {};
      var copy = {};
      Object.keys(map).forEach(function(k) { if (map[k]) copy[k] = map[k]; });
      if (!result.sessionToken) { callback(copy); return; }
      var key = Config.serverKey(result.serverUrl);
      if (key && !copy[key]) copy[key] = result.sessionToken;
      chrome.storage.local.set({ sessionTokens: copy }, function() {
        chrome.storage.local.remove('sessionToken', function() { callback(copy); });
      });
    });
  },

  getSessionTokenFor: function(serverUrl, callback) {
    var key = Config.serverKey(serverUrl);
    Config._loadSessionTokens(function(map) {
      callback(key && map[key] ? map[key] : null);
    });
  },

  saveSessionTokenFor: function(serverUrl, token, callback) {
    var key = Config.serverKey(serverUrl);
    Config._loadSessionTokens(function(map) {
      if (!key) { (callback || function() {})(); return; }
      if (token) map[key] = token; else delete map[key];
      chrome.storage.local.set({ sessionTokens: map }, callback || function() {});
    });
  },

  clearSessionTokenFor: function(serverUrl, callback) {
    Config.saveSessionTokenFor(serverUrl, null, callback);
  },

  // Convenience forms scoped to the currently saved server URL.
  getSessionToken: function(callback) {
    Config.getServerUrl(function(url) { Config.getSessionTokenFor(url, callback); });
  },

  saveSessionToken: function(token, callback) {
    Config.getServerUrl(function(url) { Config.saveSessionTokenFor(url, token, callback); });
  },

  clearSessionToken: function(callback) {
    Config.getServerUrl(function(url) { Config.clearSessionTokenFor(url, callback); });
  },

  // Hosts (serverKey) this browser has reached over wss://. A bare host
  // entry ("10.0.0.5") normally tries wss then falls back to ws; once a
  // secure connection to that server has succeeded, the plaintext fallback
  // is dropped for it so a network attacker cannot force a downgrade and
  // read the session token off the wire.
  getSecureServers: function(callback) {
    chrome.storage.local.get(['secureServers'], function(result) {
      var map = (result.secureServers && typeof result.secureServers === 'object') ? result.secureServers : {};
      callback(map);
    });
  },

  markSecureServer: function(serverUrl, callback) {
    var key = Config.serverKey(serverUrl);
    Config.getSecureServers(function(map) {
      if (!key || map[key]) { (callback || function() {})(); return; }
      map[key] = true;
      chrome.storage.local.set({ secureServers: map }, callback || function() {});
    });
  },

  getAutoConnect: function(callback) {
    chrome.storage.local.get(['autoConnect'], function(result) {
      callback(result.autoConnect !== false);
    });
  },

  setAutoConnect: function(enabled, callback) {
    chrome.storage.local.set({ autoConnect: enabled }, callback || function() {});
  },

  // A durable "connection intent" flag: survives event-page suspension.
  // Written synchronously-ish in the 'connect' handler BEFORE the async
  // Config.save* chain, so a popup that closes (or a background that
  // suspends) mid-connect still restores to Connecting… / the attempted
  // values on next open, instead of the blank Off state.
  setPendingConnecting: function(serverUrl, browserName, browserDescription, callback) {
    // 3-arg back-compat: older callers pass a callback as the 3rd argument.
    if (typeof browserDescription === 'function') {
      callback = browserDescription;
      browserDescription = '';
    }
    chrome.storage.local.set({
      _pendingServerUrl: serverUrl || '',
      _pendingBrowserName: browserName || '',
      _pendingBrowserDescription: browserDescription || '',
      _pendingConnecting: true
    }, callback || function() {});
  },

  clearPendingConnecting: function(callback) {
    chrome.storage.local.remove(
      ['_pendingConnecting', '_pendingServerUrl', '_pendingBrowserName', '_pendingBrowserDescription'],
      callback || function() {}
    );
  },

  getPendingConnecting: function(callback) {
    chrome.storage.local.get(
      ['_pendingConnecting', '_pendingServerUrl', '_pendingBrowserName', '_pendingBrowserDescription'],
      function(result) {
        callback({
          pending: !!result._pendingConnecting,
          serverUrl: result._pendingServerUrl || '',
          browserName: result._pendingBrowserName || '',
          browserDescription: result._pendingBrowserDescription || ''
        });
      }
    );
  },

  getBidiUrl: function(callback) {
    chrome.storage.local.get(['bidiUrl'], function(result) {
      callback(result.bidiUrl || '');
    });
  },

  saveBidiUrl: function(url, callback) {
    chrome.storage.local.set({ bidiUrl: url }, callback || function() {});
  },

  getOpenInWindow: function(callback) {
    chrome.storage.local.get(['openInWindow'], function(result) {
      callback(result.openInWindow === true);
    });
  },

  setOpenInWindow: function(enabled, callback) {
    chrome.storage.local.set({ openInWindow: !!enabled }, callback || function() {});
  },

  promisifiedGetOpenInWindow: function() {
    return new Promise(function(resolve) {
      Config.getOpenInWindow(resolve);
    });
  },

  defaultWsUrl: 'ws://localhost:1994/relay',
  defaultBidiUrl: 'ws://127.0.0.1:9222/session'
};