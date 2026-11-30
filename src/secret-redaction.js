// Single home for "never persist / never return a secret" rules (plan 85).
//
// Three consumers share these helpers so their verdicts can never drift:
//   - logs/tool-errors.log            (logToolError → redactArgs)
//   - the mcp_calls activity table    (recordMcpCall → redactArgs + redactSecretText)
//   - GET /console/config             (maskConsoleConfigPayload)

/** Argument / config keys whose values are always secret. */
export const SENSITIVE_ARG_KEY_RE = /password|passwd|token|secret|api[_-]?key|authorization|bearer|cookie/i;

/** Placeholder returned in place of a configured secret value. */
export const SECRET_MASK = "********";

const MAX_ARG_STRING = 200;
const MAX_DEPTH = 6;

// Keys whose string value is user-typed or user-authored content: logged only
// as a length. `text` covers Input.insertText / dispatchKeyEvent (typing a
// password is exactly what insertText does); `script` covers extraction bodies.
const LENGTH_ONLY_KEYS = new Set(["text", "script"]);
const LENGTH_MARKER_RE = /^<\d+ chars>$/;

/**
 * Redact a tool-call argument object for logs and the activity DB. Sensitive
 * keys become "[REDACTED]", typed text and scripts become "<N chars>", long
 * strings are truncated and `key=`/Bearer/nvg_ secrets inside strings are
 * masked. Applied recursively so raw CDP params (Target.sendCommand
 * `params.text`, nested headers) are covered too.
 */
export function redactArgs(args = {}) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return redactValue(args, 0);
  return redactObject(args, 0);
}

function redactObject(obj, depth) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (SENSITIVE_ARG_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
    } else if (LENGTH_ONLY_KEYS.has(key) && typeof value === "string") {
      // Idempotent: re-redacting a stored row keeps the original length.
      out[key] = LENGTH_MARKER_RE.test(value) ? value : `<${value.length} chars>`;
    } else {
      out[key] = redactValue(value, depth + 1);
    }
  }
  return out;
}

function redactValue(value, depth) {
  if (typeof value === "string") {
    const masked = redactSecretText(value);
    return masked.length > MAX_ARG_STRING ? `${masked.slice(0, MAX_ARG_STRING)}...` : masked;
  }
  if (!value || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[…]";
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  return redactObject(value, depth);
}

const URL_SECRET_PARAM_RE = /([?&#](?:key|api[_-]?key|token|access[_-]?token|auth|password|secret)=)[^&#\s"'<>]+/gi;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const NAVIGATOR_KEY_RE = /\bnvg_(?:console_)?[A-Za-z0-9_-]{16,}/g;

/**
 * Mask obvious secrets embedded in free text: `?key=` style URL params,
 * `Bearer <token>` and navigator API keys (`nvg_…`). Used for logged response
 * previews and error strings, where structure is unknown.
 */
export function redactSecretText(text) {
  if (typeof text !== "string" || !text) return text;
  return text
    .replace(URL_SECRET_PARAM_RE, "$1<redacted>")
    .replace(BEARER_RE, "$1<redacted>")
    .replace(NAVIGATOR_KEY_RE, "nvg_<redacted>");
}

/** CONFIG_SCHEMA keys whose value is a credential (EXA_API_KEY, …). */
export function isSecretConfigKey(key) {
  return /(?:^|_)(?:API_KEY|API_KEYS|PASSWORD|SECRET|TOKEN|LICENSE_KEY)$/i.test(String(key || ""));
}

function maskSecretValue(value) {
  if (Array.isArray(value)) return value.map(() => SECRET_MASK);
  if (value === undefined || value === null || value === "") return value;
  return SECRET_MASK;
}

/** Mask every sensitive-named field of a (runtime config) object, recursively. */
export function maskSensitiveFields(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => maskSensitiveFields(item, depth + 1));
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SENSITIVE_ARG_KEY_RE.test(key) ? maskSecretValue(inner) : maskSensitiveFields(inner, depth + 1);
  }
  return out;
}

/** Mask secret-keyed entries of a flat `{ ENV_KEY: value }` map. */
export function maskSecretEnvValues(map) {
  if (!map || typeof map !== "object") return map;
  const out = {};
  for (const [key, value] of Object.entries(map)) {
    out[key] = isSecretConfigKey(key) ? maskSecretValue(value) : value;
  }
  return out;
}

/**
 * GET /console/config never returns a secret: the runtime config's
 * sensitive-named fields (mcpApiKeys, exaApiKey, …) and the secret env keys
 * in `env` / `configValues` are replaced with SECRET_MASK. The console only
 * needs to know a key *is set* (the search-engine editor shows "key is
 * entered"), and a masked value posted back unchanged is ignored by
 * dropMaskedSecretUpdates().
 */
export function maskConsoleConfigPayload(payload) {
  if (!payload || typeof payload !== "object") return payload;
  return {
    ...payload,
    config: maskSensitiveFields(payload.config),
    env: maskSecretEnvValues(payload.env),
    configValues: maskSecretEnvValues(payload.configValues)
  };
}

/** Drop secret-key updates that only echo the mask back (value unchanged). */
export function dropMaskedSecretUpdates(updates) {
  if (!updates || typeof updates !== "object") return updates;
  const out = {};
  for (const [key, value] of Object.entries(updates)) {
    if (isSecretConfigKey(key) && value === SECRET_MASK) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Pairing PINs in status payloads (/health, /stats). A pending PIN lets whoever
 * reads it pair *as* that browser — take over the user's relay connection and
 * receive every agent command meant for it (plan 90 R1) — so it is an admin
 * secret, shown only to callers that may manage the console. `pinExpiresAt`
 * stays, so a viewer still sees that a pairing is waiting.
 */
export function stripPairingPins(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => stripPairingPins(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = key === "pin" ? (item == null ? item : null) : stripPairingPins(item, depth + 1);
  }
  return out;
}
