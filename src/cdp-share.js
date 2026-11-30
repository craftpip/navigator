/**
 * CDP URL sharing (plan 55) — expose configured browsers as authenticated
 * CDP WebSocket endpoints, BrowserStack-style:
 *
 *   ws://<host>:<port>/cdp/<browserName>?key=<API_KEY>
 *
 * External clients (puppeteer.connect, chrome-remote-interface, raw CDP)
 * get a browser-level CDP session bound to that browser, gated by the
 * API key's `allowed_browsers` (NULL = all browsers). CDP ALWAYS requires
 * a valid key — MCP_ALLOW_UNAUTHENTICATED never applies here.
 *
 * Transports per backend (plan 55 §2.3):
 * - navigator-cdp (relay) → attach into the existing extension gateway
 *   (relayServer.attachGatewayClient — same code as /browser/<name>).
 * - cdp add-on → dedicated raw WS to the entry's cdpUrl, duplex-piped.
 * - inbuilt chromium → fresh dedicated Chromium per session
 *   (manager.createSharedBrowser), piped to its wsEndpoint, closed on end.
 */

import { timingSafeEqual } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { getMcpApiKey } from "./mcp-api-auth.js";
import { listMcpApiKeys } from "./db.js";
import { recordMcpCall } from "./activity.js";
import { recordCdpConnection } from "./search.js";
import { relayServer } from "./relay-server.js";
import { inspectCdpClientFrame } from "./url-policy.js";

export const CDP_PATH_RE = /^\/cdp\/([^/]+)$/;
const BACKEND_DIAL_TIMEOUT_MS = 10_000;
// Plan 55 §8.3 — cap concurrent fresh-Chromium /cdp sessions.
const SHARED_CHROMIUM_CAP = 3;
// Plan 60 K3 — how often live /cdp pipes are re-authorised against the DB.
const CDP_PIPE_RECHECK_MS = 15_000;

/**
 * Shared-Chromium slot accounting: launched browsers live in
 * manager._sharedBrowsers; launches still in flight are counted here so the
 * cap check and the reservation happen in one synchronous step.
 */
export const sharedChromiumSlots = {
  launching: 0,
  reserve(manager) {
    if ((manager._sharedBrowsers?.size || 0) + this.launching >= SHARED_CHROMIUM_CAP) return null;
    this.launching += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.launching -= 1;
      }
    };
  }
};

/** Mirror of parseAllowedTools (mcp-server.js) for the allowed_browsers column. */
export function parseAllowedBrowsers(value) {
  if (!value) return null;
  try {
    const names = JSON.parse(value);
    return Array.isArray(names) ? names.filter((name) => typeof name === "string") : [];
  } catch {
    return [];
  }
}

/** Same preview shape as maskApiKey (mcp-server.js) — first12...last12. */
function maskCdpKey(key) {
  const secret = String(key || "");
  if (secret.length <= 24) return "********";
  return `${secret.slice(0, 12)}...${secret.slice(-12)}`;
}

/**
 * Advertised CDP base URL. MCP_PUBLIC_URL (plan 55 §7.5) wins when set
 * (reverse-proxy/TLS deployments); otherwise derive ws://host:port from
 * mcpApiHost/mcpApiPort like the relay gateway URL does.
 */
export function cdpBaseUrl(config = {}) {
  const pub = String(config.mcpPublicUrl || "").trim().replace(/\/+$/, "");
  if (pub) return pub.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  let host = "127.0.0.1";
  if (config.mcpApiHost) {
    try {
      host = new URL(config.mcpApiHost).hostname || host;
    } catch {
      // keep default
    }
  }
  return `ws://${host}:${config.mcpApiPort || 1994}`;
}

export function cdpConnectUrl(config, browserName) {
  return `${cdpBaseUrl(config)}/cdp/${encodeURIComponent(browserName)}?key=<your key>`;
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) return forwarded.split(",")[0].trim().slice(0, 100);
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) return realIp.trim().slice(0, 100);
  return (req.socket?.remoteAddress || "").slice(0, 100);
}

function matchKey(presented, keys) {
  if (!presented) return null;
  const actual = Buffer.from(presented);
  return keys.find((key) => {
    const expected = Buffer.from(key);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }) || null;
}

/**
 * Steps 1–3 of the gate (plan 55 §2.2): extract key (query wins over
 * headers), constant-time match against the live secret list, load DB row.
 * Console/internal keys without a DB row get full access (§7.1).
 * @returns {{ key, record } | { status, error }}
 */
export function authorizeCdpKey(req, url, config) {
  const queryKey = String(url.searchParams.get("key") || "").trim();
  const presented = queryKey || getMcpApiKey(req.headers);
  if (!presented) return { status: 401, error: "CDP requires an API key (?key= or Authorization header)" };
  const keys = Array.isArray(config.mcpApiKeys) ? config.mcpApiKeys : [];
  const key = matchKey(presented, keys);
  if (!key) return { status: 401, error: "Invalid API key" };
  let record = null;
  try {
    record = listMcpApiKeys().find((entry) => entry.secret === key) || null;
  } catch {
    record = null;
  }
  if (key && !record) {
    // Known secret with no DB row (in-boot console key, env key pre-import):
    // full access, like allowed_browsers NULL (§7.1, §7.2).
    return { key, record: null };
  }
  if (!record) return { status: 401, error: "Unknown or revoked API key" };
  return { key, record };
}

/** Step 4 of the gate: NULL (or missing row) = all browsers, else exact name match. */
export function checkBrowserAccess(record, browserName) {
  if (!record) return true;
  const allowed = parseAllowedBrowsers(record.allowed_browsers);
  if (allowed === null) return true;
  return allowed.includes(browserName);
}

function presentedKeyOf(req, url) {
  const queryKey = String(url.searchParams.get("key") || "").trim();
  return queryKey || getMcpApiKey(req.headers);
}

function isInternalKey(presented, internalKey) {
  if (!presented || !internalKey) return false;
  return Boolean(matchKey(presented, [String(internalKey)]));
}

/**
 * The raw-CDP access policy (plan 84 §1) — ONE function for every surface
 * that hands a client raw CDP on a browser: /cdp/<name> (cdp-share) and the
 * relay gateway /browser/<name>. Steps, in order:
 *   0. navigator's own internal key (CONSOLE_API_KEY, the key the relay
 *      gateway URL carries for navigator's in-process puppeteer) — full
 *      access, independent of ENABLE_CDP_SHARING and allow-lists;
 *   1. ENABLE_CDP_SHARING must be on for any external client;
 *   2. key extraction + constant-time match + DB row (authorizeCdpKey);
 *   3. browser resolution (unknown name → 404);
 *   4. allowed_browsers grant on the resolved name (→ 403).
 * @returns {{ status, error, key?, record? } | { key, record, internal, backend }}
 */
export function authorizeCdpAccess({ req, url, browserName, manager, internalKey = null }) {
  const config = manager.config;
  const presented = presentedKeyOf(req, url);
  if (isInternalKey(presented, internalKey)) {
    return { key: presented, record: null, internal: true, backend: resolveCdpBrowser(manager, browserName) };
  }
  // loadConfig always sets a boolean (default true); only an explicit false
  // disables sharing, so hand-built configs without the key keep working.
  if (config.enableCdpSharing === false) {
    return { status: 403, error: "CDP sharing is disabled (ENABLE_CDP_SHARING=0)" };
  }
  const auth = authorizeCdpKey(req, url, config);
  if (auth.status) return auth;
  const backend = resolveCdpBrowser(manager, browserName);
  if (!backend) return { status: 404, error: `Unknown browser "${browserName}"`, key: auth.key, record: auth.record };
  if (!checkBrowserAccess(auth.record, backend.name)) {
    return { status: 403, error: `API key has no CDP access to browser "${backend.name}"`, key: auth.key, record: auth.record };
  }
  return { key: auth.key, record: auth.record, internal: false, backend };
}

/**
 * Relay gateway (/browser/<name>) admission — the `gatewayAuth` hook the
 * relay calls on every upgrade. Same policy as /cdp (authorizeCdpAccess);
 * an external client that passes is registered as a live pipe so the
 * periodic recheck closes it when its key is revoked or narrowed.
 * Returns null/undefined to accept silently, `{ status, error }` to refuse,
 * or `{ onAccept(ws) }` to accept and track the socket.
 */
export function authorizeRelayGateway({ req, url, browserName, manager, internalKey = null }) {
  const out = authorizeCdpAccess({ req, url, browserName, manager, internalKey });
  if (out.status) {
    auditCdpConnection({ ip: clientIp(req), record: out.record || null, browserName, ok: false, error: `gateway: ${out.error}` });
    return { status: out.status, error: out.error };
  }
  if (out.internal) return null;
  const ip = clientIp(req);
  const name = out.backend?.name || browserName;
  return {
    onAccept: (ws) => {
      auditCdpConnection({ ip, record: out.record, browserName: name, ok: true });
      registerCdpPipe(ws, out.key, name, ip, manager);
    }
  };
}

// K3: active /cdp pipes, keyed by the external ws. The upgrade gate runs
// once; this registry lets recheckCdpPipes() re-run steps 4–5 against the
// live DB/config so a revoked key, a narrowed allowed_browsers, or a removed
// browser tears an established pipe down instead of letting it forward
// forever.
const activeCdpPipes = new Map(); // ws -> { presentedKey, browserName, ip }

/**
 * Track an established /cdp pipe so it can be re-authorised later (plan 60
 * K3). Registers with the externally-facing ws and forgets it on close.
 */
export function registerCdpPipe(ws, presentedKey, browserName, ip = null, manager = null) {
  activeCdpPipes.set(ws, { presentedKey, browserName, ip });
  ws.once("close", () => activeCdpPipes.delete(ws));
  if (manager) ensureCdpPipeRecheck(manager);
}

let recheckTimer = null;

/**
 * Start the periodic re-authorisation sweep once per process (idempotent).
 * Both /cdp pipes and relay-gateway clients are swept by the same timer, so
 * a gateway client is covered even when it is the only raw CDP client.
 */
export function ensureCdpPipeRecheck(manager) {
  if (recheckTimer) return;
  recheckTimer = setInterval(() => {
    try {
      recheckCdpPipes(manager);
    } catch {}
  }, CDP_PIPE_RECHECK_MS);
  recheckTimer.unref?.();
}

/**
 * Re-run the CDP gate on every live pipe (plan 60 K3). A pipe is closed when
 * its key is no longer in the live mirror (revoked), its browser no longer
 * resolves (removed/renamed), or its DB row's allowed_browsers no longer
 * grants the browser. Mirrors authorizeCdpKey's full-access rule: a known
 * secret with no DB row (in-boot console key) keeps its pipe.
 */
export function recheckCdpPipes(manager) {
  const config = manager.config;
  for (const [ws, pipe] of [...activeCdpPipes.entries()]) {
    try {
      if (ws.readyState !== WebSocket.OPEN) {
        activeCdpPipes.delete(ws);
        continue;
      }
      let denied = null;
      let record = null;
      const keys = Array.isArray(config.mcpApiKeys) ? config.mcpApiKeys : [];
      const key = matchKey(pipe.presentedKey, keys);
      if (config.enableCdpSharing === false) {
        denied = "CDP sharing disabled";
      } else if (!key) {
        denied = "API key revoked";
      } else {
        try {
          record = listMcpApiKeys().find((entry) => entry.secret === key) || null;
        } catch {
          record = null;
        }
        const backend = resolveCdpBrowser(manager, pipe.browserName);
        if (!backend) {
          denied = `browser "${pipe.browserName}" no longer exists`;
        } else if (record && !checkBrowserAccess(record, backend.name)) {
          denied = `access to "${backend.name}" revoked`;
        }
      }
      if (denied) {
        auditCdpConnection({ ip: pipe.ip, record, browserName: pipe.browserName, ok: false, error: `pipe closed: ${denied}` });
        try { ws.close(4003, denied); } catch {}
        activeCdpPipes.delete(ws);
      }
    } catch { /* keep the registry sweep alive */ }
  }
  return activeCdpPipes.size;
}

/**
 * Step 5 of the gate: resolve a name to a shareable backend without
 * opening anything. Returns { name, type, cdpUrl?, status?, paired? } or null.
 */
export function resolveCdpBrowser(manager, name) {
  const lower = String(name || "").toLowerCase();
  if (!lower) return null;
  const cfg = (manager.config.browsers || []).find(
    (b) => !b.addOn && String(b.name || "").toLowerCase() === lower
  );
  if (cfg) return { name: cfg.name, type: "inbuilt" };
  const eff = (typeof manager._effectiveAddOns === "function" ? manager._effectiveAddOns() : [])
    .find((b) => String(b.name || "").toLowerCase() === lower);
  if (eff) return { name: eff.name, type: eff.type, cdpUrl: eff.cdpUrl, status: eff.status, paired: Boolean(eff.paired) };
  return null;
}

/**
 * All browser names a key may be granted (configured + dynamic relay).
 * Used to validate create/set_browsers payloads (unknown names dropped).
 */
export function listShareableBrowserNames(manager) {
  const names = new Set();
  for (const b of manager.config.browsers || []) {
    if (b?.name) names.add(String(b.name));
  }
  const effective = typeof manager._effectiveAddOns === "function" ? manager._effectiveAddOns() : [];
  for (const b of effective) {
    if (b?.name) names.add(String(b.name));
  }
  return [...names];
}

/**
 * Authenticated discovery payload (plan 55 §2.5) — the GET /cdp body.
 * URL templates carry a <your key> placeholder (never echo secrets).
 */
export async function getCdpDiscoveryPayload(manager) {
  const health = await manager.getHealth();
  const base = cdpBaseUrl(manager.config);
  return {
    ok: true,
    base,
    browsers: (health.browsers || []).map((b) => ({
      name: b.name,
      type: b.type,
      role: b.role,
      status: b.status,
      connected: Boolean(b.connected),
      cdpUrl: `${base}/cdp/${encodeURIComponent(b.name)}?key=<your key>`
    }))
  };
}

function writeUpgradeError(socket, status, message, headers = {}) {
  const reason = { 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 429: "Too Many Requests", 502: "Bad Gateway" }[status] || "Error";
  const body = JSON.stringify({ ok: false, error: message });
  const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("");
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      extra +
      "Connection: close\r\n\r\n" +
      body
    );
  } catch {}
  try { socket.destroy(); } catch {}
}

/** Open a raw CDP WebSocket to a plain cdp add-on (ws:// direct, http:// via /json/version). */
async function dialAddOnCdp(cdpUrl) {
  const raw = String(cdpUrl || "").trim();
  if (!raw) throw new Error("browser has no cdpUrl");
  let target = raw;
  if (/^https?:\/\//i.test(raw)) {
    const versionUrl = `${raw.replace(/\/+$/, "")}/json/version`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), BACKEND_DIAL_TIMEOUT_MS);
    try {
      const res = await fetch(versionUrl, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`CDP /json/version HTTP ${res.status}`);
      const data = await res.json();
      if (!data?.webSocketDebuggerUrl) throw new Error("CDP /json/version has no webSocketDebuggerUrl");
      target = data.webSocketDebuggerUrl;
    } finally {
      clearTimeout(timer);
    }
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws?.close(); } catch {}
        reject(new Error("CDP dial timed out"));
      }
    }, BACKEND_DIAL_TIMEOUT_MS);
    try {
      ws = new WebSocket(target);
    } catch (err) {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    ws.once("open", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      }
    });
    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

/**
 * Duplex-pipe two raw CDP sockets (plan 55 §2.4). The upstream browser
 * multiplexes multiple clients natively — no command correlation needed.
 * Exactly-once teardown: first close/error wins, both sockets die, then
 * `cleanup` runs (disconnect/close the owned backend handle).
 */
export function pipeSockets(external, backend, label, cleanup, { inspectInbound = null } = {}) {
  let done = false;
  const teardown = (reason) => {
    if (done) return;
    done = true;
    try { external.removeAllListeners("message"); } catch {}
    try { backend.removeAllListeners("message"); } catch {}
    try {
      if (external.readyState === WebSocket.OPEN) external.close();
    } catch {}
    try {
      if (backend.readyState === WebSocket.OPEN) backend.close();
    } catch {}
    if (typeof cleanup === "function") {
      try {
        const out = cleanup(reason);
        if (out && typeof out.catch === "function") out.catch(() => {});
      } catch {}
    }
  };
  external.on("message", (data, isBinary) => {
    try {
      if (inspectInbound) {
        const verdict = inspectInbound(data);
        if (!verdict.forward) {
          if (verdict.reply && external.readyState === WebSocket.OPEN) external.send(verdict.reply);
          return;
        }
      }
      if (backend.readyState === WebSocket.OPEN) backend.send(data, { binary: Boolean(isBinary) });
    } catch {
      teardown("backend send failed");
    }
  });
  backend.on("message", (data, isBinary) => {
    try {
      if (external.readyState === WebSocket.OPEN) external.send(data, { binary: Boolean(isBinary) });
    } catch {
      teardown("external send failed");
    }
  });
  external.once("close", () => teardown(`external closed (${label})`));
  backend.once("close", () => teardown(`backend closed (${label})`));
  external.once("error", () => teardown(`external error (${label})`));
  backend.once("error", () => teardown(`backend error (${label})`));
}

/**
 * handleUpgrade guarded: if the socket died while we were dialing the
 * backend, upgrading throws — run backend cleanup instead of leaking it.
 */
function safeHandleUpgrade(wss, req, socket, head, onWs, onUpgradeFailed) {
  try {
    wss.handleUpgrade(req, socket, head, onWs);
  } catch {
    try {
      const out = onUpgradeFailed?.();
      if (out && typeof out.catch === "function") out.catch(() => {});
    } catch {}
    try { socket.destroy(); } catch {}
  }
}

function auditCdpConnection({ ip, record, browserName, ok = true, error = "" }) {
  try {
    recordMcpCall({
      tool: `cdp:${browserName}`,
      args: { browser: browserName },
      responsePreview: null,
      ip: ip || null,
      apiKeyId: record?.id ?? null,
      apiKeyName: record?.name ?? null,
      apiKeyPreview: record ? maskCdpKey(record.secret) : null,
      durationMs: 0,
      ok: ok ? 1 : 0,
      error: ok ? "" : String(error || "").slice(0, 500),
      source: "cdp"
    });
  } catch {}
}

// How long a client should wait before retrying a relay browser that is paired
// but offline: the extension's reconnect backoff starts at 1s and caps at 30s.
const RELAY_OFFLINE_RETRY_AFTER_S = 5;

/**
 * 409 wording for a relay browser that cannot take a /cdp client right now.
 * "Pair the extension first" is only true when it is not paired; a paired
 * browser is just offline and will come back on its own, so the client gets
 * a Retry-After instead of an instruction it cannot act on.
 */
function relayUnavailable(backend) {
  if (backend.status === "auth_pending") {
    return {
      message: `Browser "${backend.name}" is waiting for its pairing PIN — enter the PIN in the extension, then retry`,
      headers: { "Retry-After": String(RELAY_OFFLINE_RETRY_AFTER_S) }
    };
  }
  if (backend.paired) {
    return {
      message: `Browser "${backend.name}" is paired but offline — waiting for the extension to reconnect`,
      headers: { "Retry-After": String(RELAY_OFFLINE_RETRY_AFTER_S) }
    };
  }
  return { message: `Browser "${backend.name}" is not paired — pair the extension first`, headers: {} };
}

/**
 * One /cdp upgrade request on its way through the gate. Captures the client
 * IP up front (the socket is destroyed when the request is refused, and its
 * remoteAddress goes with it) and remembers the API key record once the key
 * checks out, so every refusal after authentication is audited against the
 * key that made it.
 */
class CdpUpgradeAttempt {
  constructor({ req, socket, head, wss, browserName, logToolError, manager = null }) {
    this.manager = manager;
    this.req = req;
    this.socket = socket;
    this.head = head;
    this.wss = wss;
    this.browserName = browserName || "?";
    this.ip = clientIp(req);
    this.key = null;
    this.record = null;
    this._logToolError = logToolError;
  }

  authenticated(auth) {
    this.key = auth.key;
    this.record = auth.record;
  }

  reject(status, message, headers = {}) {
    writeUpgradeError(this.socket, status, message, headers);
    auditCdpConnection({ ip: this.ip, record: this.record, browserName: this.browserName, ok: false, error: message });
    if (typeof this._logToolError === "function") {
      try {
        this._logToolError({ tool: `cdp:${this.browserName}`, args: { browser: this.browserName }, error: new Error(message), transport: "cdp" });
      } catch {}
    }
  }

  /** Complete the upgrade; `onWs` wires the socket, `onUpgradeFailed` releases a dialed backend. */
  accept(onWs, onUpgradeFailed) {
    safeHandleUpgrade(this.wss, this.req, this.socket, this.head, (ws) => {
      recordCdpConnection();
      auditCdpConnection({ ip: this.ip, record: this.record, browserName: this.browserName, ok: true });
      registerCdpPipe(ws, this.key, this.browserName, this.ip, this.manager);
      onWs(ws);
    }, onUpgradeFailed);
  }
}

/**
 * Mount the authenticated external CDP surface. Owns /cdp/* upgrade paths
 * only — every other path is ignored so the relay's upgrade handler
 * (which destroys unknown sockets) keeps working. Requires the relay
 * carve-out: relay _handleUpgrade must return early for /cdp paths.
 */
export function initCdpSharing({ server, manager, logToolError }) {
  const config = manager.config;
  if (!config.enableCdpSharing) {
    console.error("CDP sharing disabled (ENABLE_CDP_SHARING=0) — /cdp/* upgrades refused");
    return { enabled: false };
  }
  const wss = new WebSocketServer({ noServer: true });

  // Plan 60 K3: re-authorise established pipes periodically so a revoked
  // key / narrowed allowed_browsers / removed browser closes them (a client
  // whose key dies mid-pipe should not keep forwarding forever).
  ensureCdpPipeRecheck(manager);

  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      return; // not ours — relay owns unknown paths
    }
    const match = url.pathname.match(CDP_PATH_RE);
    if (!match) return; // not ours — relay/browser paths untouched
    let browserName;
    try {
      browserName = decodeURIComponent(match[1]);
    } catch {
      try { socket.destroy(); } catch {}
      return;
    }
    const attempt = new CdpUpgradeAttempt({ req, socket, head, wss, browserName, logToolError, manager });

    (async () => {
      // The shared raw-CDP policy (authorizeCdpAccess): key, then resolution
      // before access (plan §7.7) so unknown names 404 even for restricted
      // keys, then the allowed_browsers grant. /cdp takes no internal key —
      // navigator's own key only opens the relay gateway.
      const access = authorizeCdpAccess({ req, url, browserName, manager });
      if (access.key) attempt.authenticated(access);
      if (access.status) {
        attempt.reject(access.status, access.error);
        return;
      }
      const backend = access.backend;
      attempt.browserName = backend.name;

      try {
        if (backend.type === "navigator-cdp") {
          if (backend.status !== "connected") {
            const why = relayUnavailable(backend);
            attempt.reject(409, why.message, why.headers);
            return;
          }
          attempt.accept((ws) => relayServer.attachGatewayClient(backend.name, ws));
          return;
        }

        if (backend.type === "inbuilt") {
          // Reserve the slot synchronously, before the launch await, so
          // concurrent upgrades cannot all pass the check and exceed the cap.
          const slot = sharedChromiumSlots.reserve(manager);
          if (!slot) {
            attempt.reject(429, `Too many concurrent shared Chromium sessions (cap ${SHARED_CHROMIUM_CAP})`);
            return;
          }
          let shared;
          try {
            shared = await manager.createSharedBrowser();
          } catch (err) {
            attempt.reject(502, `Could not launch shared Chromium: ${err?.message || err}`);
            return;
          } finally {
            // Once launched the browser counts in manager._sharedBrowsers.
            slot.release();
          }
          const endpoint = shared.wsEndpoint();
          let upstream;
          try {
            upstream = await dialAddOnCdp(endpoint);
          } catch (err) {
            try { await manager.closeSharedBrowser(shared); } catch {}
            attempt.reject(502, `Could not reach shared Chromium: ${err?.message || err}`);
            return;
          }
          // The shared Chromium runs on navigator's own host: every client
          // frame goes through the raw-CDP command policy (file:// URLs,
          // host-file methods) before it reaches the browser.
          attempt.accept(
            (ws) => pipeSockets(ws, upstream, backend.name, () => manager.closeSharedBrowser(shared), {
              inspectInbound: (data) => inspectCdpClientFrame(data)
            }),
            () => {
              try { upstream.close(); } catch {}
              manager.closeSharedBrowser(shared).catch(() => {});
            }
          );
          return;
        }

        // Plain cdp add-on: dedicated second connection, duplex-piped.
        // Add-on-owned → disconnect our socket only, never close theirs.
        let upstream;
        try {
          upstream = await dialAddOnCdp(backend.cdpUrl);
        } catch (err) {
          attempt.reject(502, `Could not reach browser "${backend.name}": ${err?.message || err}`);
          return;
        }
        attempt.accept(
          (ws) => pipeSockets(ws, upstream, backend.name, null),
          () => {
            try { upstream.close(); } catch {}
          }
        );
      } catch (err) {
        attempt.reject(500, `CDP proxy error: ${err?.message || err}`);
      }
    })().catch(() => {
      try { socket.destroy(); } catch {}
    });
  });

  console.error("CDP sharing enabled — browsers at /cdp/<browser>?key= (key always required)");
  return { enabled: true };
}
