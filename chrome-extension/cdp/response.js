/**
 * CDP protocol errors this extension originates. Codes follow Chrome's own
 * DevTools protocol so CDP clients (puppeteer) recognise them. Shared
 * contract with the Firefox extension (plan 86).
 */
var CDPError = {
  SERVER_ERROR: -32000,
  SESSION_NOT_FOUND: -32001,
  METHOD_NOT_FOUND: -32601,

  sessionNotFound: function() {
    return { code: CDPError.SESSION_NOT_FOUND, message: 'Session with given id not found' };
  },

  /**
   * Normalize anything a handler rejected with into {code, message[, data]}.
   * Keeps a specific numeric code; unwraps chrome.debugger's
   * Error('{"code":-32602,"message":"..."}') JSON form; defaults to -32000.
   */
  normalize: function(error) {
    if (error == null) return { code: CDPError.SERVER_ERROR, message: 'Unknown error' };
    if (typeof error !== 'object') return { code: CDPError.SERVER_ERROR, message: String(error) };
    var code = typeof error.code === 'number' ? error.code : null;
    var message = error.message != null ? String(error.message) : String(error);
    var data = error.data;
    if (code === null && /^\s*\{/.test(message)) {
      try {
        var parsed = JSON.parse(message);
        if (parsed && typeof parsed.code === 'number') {
          code = parsed.code;
          message = parsed.message != null ? String(parsed.message) : message;
          if (parsed.data !== undefined) data = parsed.data;
        }
      } catch (e) {}
    }
    var out = { code: code === null ? CDPError.SERVER_ERROR : code, message: message };
    if (data !== undefined) out.data = data;
    return out;
  }
};

var ResponseBuilder = {
  /**
   * @param {object|string|null} error a CDP error object ({code, message})
   *   or a plain message (-32000). Mirrors the Firefox ResponseBuilder.
   */
  send: function(id, result, sessionId, error, wsManager) {
    var response = { id: id, sessionId: sessionId || null };
    if (error) {
      response.error = CDPError.normalize(error);
    } else {
      response.result = result || {};
    }
    wsManager.send(response);
  },

  sendEvent: function(method, params, sessionId, wsManager) {
    if (!wsManager) return;
    wsManager.send({
      type: 'cdp_event',
      method: method,
      params: params,
      sessionId: sessionId || null
    });
  }
};
