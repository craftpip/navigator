// Who may use the console's privileged endpoints (plan 85 fix 1 + 10).
//
// The console login gate (handleConsoleAuthGate) only exists when
// CONSOLE_PASSWORD is set. Without it, every /console/* route was anonymous —
// so /console/mcp-client-key, /console/config and /console/api-keys handed out
// (or minted) full-access MCP keys even when MCP_ALLOW_UNAUTHENTICATED=0 said
// anonymous callers must not reach MCP. This policy closes that gap without
// changing the documented "no password = no login" mode when the operator has
// also left MCP open.
//
//   CONSOLE_PASSWORD set           → a signed-in console (cookie / header) is required
//                                    (the gate already enforces it; checked again here)
//   no password, MCP open          → open, as documented
//   no password, MCP keys required → only a privileged API key (one whose grant is
//                                    not narrower than the whole tool + browser set);
//                                    otherwise 403 telling the operator to set
//                                    CONSOLE_PASSWORD
//
// A restricted key never passes: these endpoints mint keys and rewrite auth
// settings, so letting a web_search-only key in would be privilege escalation.

import { getMcpApiKey, isTrustedApiKey } from "./mcp-api-auth.js";
import { checkConsoleAuth, getConsolePassword, redactUrlKeys } from "./console-auth.js";
import { stripPairingPins } from "./secret-redaction.js";

export const CONSOLE_UNPROTECTED_ERROR =
  "The console is not password-protected and MCP_ALLOW_UNAUTHENTICATED=0 requires API keys — " +
  "set CONSOLE_PASSWORD (and sign in at /console/login) to use API keys, configuration and web tools from the console, " +
  "or send a full-access MCP API key (Authorization: Bearer …).";

export class ConsoleAccessPolicy {
  /**
   * @param {object} deps
   * @param {string} deps.consoleKey internal per-process console key (always trusted)
   * @param {(presentedKey: string) => boolean} deps.isPrivilegedKey true when a trusted
   *   key's grant covers every tool and browser (no narrower restriction)
   * @param {() => string} [deps.getPassword]
   */
  constructor({ consoleKey = "", isPrivilegedKey = () => false, getPassword = getConsolePassword } = {}) {
    this.consoleKey = consoleKey;
    this.isPrivilegedKey = isPrivilegedKey;
    this.getPassword = getPassword;
  }

  /** The request is a signed-in console session (only possible with a password). */
  hasConsoleSession(req) {
    const password = this.getPassword();
    return Boolean(password) && checkConsoleAuth(req, password).ok === true;
  }

  /** The request presents any trusted MCP API key. */
  hasTrustedKey(req, config) {
    return isTrustedApiKey(getMcpApiKey(req.headers || {}), config, this.consoleKey);
  }

  hasPrivilegedKey(req, config) {
    const presented = getMcpApiKey(req.headers || {});
    if (!presented || !isTrustedApiKey(presented, config, this.consoleKey)) return false;
    return presented === this.consoleKey || this.isPrivilegedKey(presented) === true;
  }

  /**
   * Gate for key-management / config / client-key endpoints.
   * @returns {{ ok: true, via: "password"|"key"|"open" } | { ok: false, status: number, error: string }}
   */
  authorizeAdmin(req, config = {}) {
    const password = this.getPassword();
    if (password) {
      if (this.hasConsoleSession(req)) return { ok: true, via: "password" };
      return { ok: false, status: 401, error: "Console login required (sign in at /console/login)" };
    }
    if (this.hasPrivilegedKey(req, config)) return { ok: true, via: "key" };
    if (config.mcpAllowUnauthenticated !== false) return { ok: true, via: "open" };
    return { ok: false, status: 403, error: CONSOLE_UNPROTECTED_ERROR };
  }

  /**
   * /health may show secret-bearing values (relay cdpUrls embed the gateway
   * key) only to a signed-in console or a key-authenticated caller —
   * regardless of whether a console password is configured.
   */
  canSeeSecrets(req, config = {}) {
    return this.hasConsoleSession(req) || this.hasTrustedKey(req, config);
  }

  /** Pairing PINs are admin secrets: whoever may manage the console may pair. */
  canSeePairingPins(req, config = {}) {
    return this.authorizeAdmin(req, config).ok === true;
  }

  /**
   * The one place a status payload (/health, /stats) is shaped for its caller:
   * gateway keys inside relay URLs need any trusted caller, pairing PINs need an
   * admin. Every status route returns `projectStatus(...)`, never the raw object.
   */
  projectStatus(req, config = {}, payload) {
    let out = payload;
    if (!this.canSeeSecrets(req, config)) out = redactUrlKeys(out);
    if (!this.canSeePairingPins(req, config)) out = stripPairingPins(out);
    return out;
  }
}
