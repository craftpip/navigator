// JSON-RPC 2.0 envelope handling for navigator's stateless MCP endpoints
// (POST /mcp without a live session, POST /console/mcp) — plan 85 fix 8.
//
// The message handlers only ever see one well-formed request object. This
// module owns the envelope rules the handlers used to get wrong: a body that
// is not JSON is a -32700 parse error (not an HTTP 500), a body that is not a
// request object (null, a number, a string) is -32600, and a batch array is
// processed element by element (the MCP SDK in package.json, 1.32.x, accepts
// batches on its streamable transport, so the stateless path matches it)
// instead of being mistaken for a notification and dropped.

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
/** Same cap the SDK's streamable transport applies to a batch. */
export const MAX_JSONRPC_BATCH = 100;

export function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function isRequestObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse a raw HTTP body into a JSON-RPC payload.
 * @returns {{ ok: true, body: object|object[] } | { ok: false, response: object }}
 */
export function parseJsonRpcText(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    return { ok: false, response: jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: empty body") };
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch (error) {
    return { ok: false, response: jsonRpcError(null, JSONRPC_PARSE_ERROR, `Parse error: ${String(error?.message || error)}`) };
  }
  if (!Array.isArray(body) && !isRequestObject(body)) {
    return { ok: false, response: jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: body must be a JSON-RPC request object or a batch array") };
  }
  return { ok: true, body };
}

/**
 * Run `handleOne(message)` for a single request or each element of a batch.
 * `handleOne` returns a response object, or null for a notification.
 * Resolves to a response object, a response array (batch), or null when
 * nothing needs answering (a notification, or a batch of only notifications).
 */
export async function dispatchJsonRpc(body, handleOne) {
  if (Array.isArray(body)) {
    if (!body.length) return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: empty batch");
    if (body.length > MAX_JSONRPC_BATCH) {
      return jsonRpcError(null, JSONRPC_INVALID_REQUEST, `Invalid Request: batch too large (max ${MAX_JSONRPC_BATCH} messages)`);
    }
    const responses = await Promise.all(body.map(async (message) => {
      if (!isRequestObject(message)) return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: batch element must be a request object");
      return handleOne(message);
    }));
    const answered = responses.filter((response) => response !== null && response !== undefined);
    return answered.length ? answered : null;
  }
  if (!isRequestObject(body)) {
    return jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Invalid Request: body must be a JSON-RPC request object");
  }
  const response = await handleOne(body);
  return response ?? null;
}
