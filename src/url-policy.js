/**
 * URL policy for every URL a client can make a browser open.
 *
 * file:// URLs are blocked: browser-initiated navigation (page.goto,
 * Page.navigate, Target.createTarget) can open them, and they read files on
 * the machine running the browser — for the built-in Chromium that is the
 * navigator container itself (/app/.env, the API key database, ...).
 * Pages cannot navigate themselves to file: (Chromium blocks that), so
 * checking the URLs clients pass in is sufficient.
 *
 * Normalization mirrors how Chromium parses a URL string: leading C0
 * controls/spaces are stripped, tab/CR/LF are removed anywhere, the scheme is
 * case-insensitive, and view-source: wraps another URL.
 *
 * Set ALLOW_FILE_URLS=1 to permit them (e.g. local testing).
 */

export function isFileUrl(url) {
  let s = String(url ?? "")
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000- ]+/, "")
    .toLowerCase();
  while (s.startsWith("view-source:")) s = s.slice("view-source:".length).replace(/^[\u0000- ]+/, "");
  return s.startsWith("file:") || s.startsWith("filesystem:file:");
}

export function fileUrlsAllowed(env = process.env) {
  return String(env.ALLOW_FILE_URLS || "").trim() === "1";
}

export function assertAllowedUrl(url, field = "url", env = process.env) {
  if (!fileUrlsAllowed(env) && isFileUrl(url)) {
    throw new Error(`Invalid input: ${field} — file:// URLs are blocked (they would read files on the navigator server). Use an http(s) URL.`);
  }
  if (!selfUrlsAllowed(env) && isNavigatorSelfUrl(url, env)) {
    throw new Error(
      `Invalid input: ${field} — navigator's own address is blocked: a tool call must not read navigator's ` +
      "admin pages (/stats, /console, other keys' activity) through its own browser. Set ALLOW_SELF_URLS=1 to permit it."
    );
  }
  return url;
}

export function selfUrlsAllowed(env = process.env) {
  return String(env.ALLOW_SELF_URLS || "").trim() === "1";
}

/**
 * The URL points at this navigator server (plan 90 S13). Tool calls open URLs
 * in a browser that runs next to navigator — the built-in Chromium is in the
 * same container — so http://localhost:1994/stats/activity/… would hand any
 * web_fetch key other keys' call history and the console's data. Matches
 * navigator's port on loopback, the Docker service name, and MCP_API_HOST.
 */
export function isNavigatorSelfUrl(url, env = process.env) {
  let parsed;
  try {
    parsed = new URL(String(url ?? "").trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const selfPort = Number(env.MCP_API_PORT || env.HEALTH_PORT || 1994);
  if (port !== selfPort) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0" || host === "navigator") return true;
  if (/^127\./.test(host)) return true;
  let apiHost = "";
  try {
    const raw = String(env.MCP_API_HOST || "").trim();
    apiHost = raw ? new URL(raw.includes("://") ? raw : `http://${raw}`).hostname.toLowerCase() : "";
  } catch {}
  return Boolean(apiHost) && host === apiHost;
}

/**
 * The URL a domain-hint flow `navigate` step may open: `rawUrl` resolved
 * against the page it runs on, and it must be http(s). Hint validation (save
 * time) and the flow engine (run time) both call this, so a hint can never pass
 * validation and then navigate to file://, javascript:, data: or chrome: — the
 * flow path used to skip the URL policy entirely and could read /app/.env
 * (plan 90 P1). Returns the absolute URL; throws with a readable reason.
 */
export function resolveFlowNavigateUrl(rawUrl, baseUrl, field = "navigate.url", env = process.env) {
  let resolved;
  try {
    resolved = new URL(String(rawUrl ?? ""), baseUrl);
  } catch {
    throw new Error(`Invalid ${field}: must be an absolute or relative URL`);
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new Error(`Invalid ${field}: a flow may only navigate to http(s) pages, not ${resolved.protocol}`);
  }
  return assertAllowedUrl(resolved.href, field, env);
}

export function assertAllowedUrls(urls, field = "urls[]", env = process.env) {
  for (const url of urls || []) assertAllowedUrl(url, field, env);
  return urls;
}

/**
 * Raw CDP command policy (plan 84 §2). The single gate for every raw CDP
 * command a client can hand to a browser navigator runs on its own host:
 * devtools `Target.sendCommand` and the `/cdp/chromium` pipe both call
 * `assertAllowedCdpCommand()`, so the two paths cannot drift.
 *
 * Two classes of command are refused (unless ALLOW_FILE_URLS=1):
 *  1. any url-ish field (a key ending in `url`/`urls`, at ANY depth) carrying
 *     a file:// URL — Page.navigate, Target.createTarget,
 *     Network.loadNetworkResource, Fetch.continueRequest, ...;
 *  2. methods that read or write files on the browser host by path
 *     (HOST_FILE_METHODS): uploading a host file into a page, choosing a
 *     download directory, loading an unpacked extension, ...
 * `Target.sendMessageToTarget` wraps a whole command as a JSON string; that
 * inner command is parsed and checked by the same rules (an unparsable one is
 * refused — it cannot be inspected).
 */
export class CdpPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = "CdpPolicyError";
    this.code = -32000;
  }
}

const MAX_PARAM_DEPTH = 32;
const URL_KEY_RE = /urls?$/i;

const nonEmptyArray = (value) => Array.isArray(value) && value.length > 0;

/** method -> (params) => refusal reason | null */
const HOST_FILE_METHODS = new Map([
  ["DOM.setFileInputFiles", (p) => (nonEmptyArray(p.files) ? "it uploads files from the browser host into the page" : null)],
  ["DOM.getFileInfo", () => "it reveals file paths on the browser host"],
  ["Page.handleFileChooser", (p) => (nonEmptyArray(p.files) ? "it uploads files from the browser host into the page" : null)],
  ["Page.setDownloadBehavior", (p) => (p.downloadPath !== undefined ? "it writes downloads to a path on the browser host" : null)],
  ["Browser.setDownloadBehavior", (p) => (p.downloadPath !== undefined ? "it writes downloads to a path on the browser host" : null)],
  ["Input.dispatchDragEvent", (p) => (nonEmptyArray(p.data?.files) ? "it drops files from the browser host into the page" : null)],
  ["Extensions.loadUnpacked", () => "it loads an extension from a path on the browser host"],
  ["Target.exposeDevToolsProtocol", () => "it hands raw CDP to page JavaScript, which bypasses this policy"]
]);

function checkUrlFields(value, path, env, depth) {
  if (depth > MAX_PARAM_DEPTH) throw new CdpPolicyError(`Invalid input: ${path} is nested too deeply to inspect`);
  if (Array.isArray(value)) {
    value.forEach((item, i) => checkUrlFields(item, `${path}[${i}]`, env, depth + 1));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (URL_KEY_RE.test(key)) {
      if (typeof child === "string") assertAllowedUrl(child, childPath, env);
      else if (Array.isArray(child)) child.forEach((u, i) => { if (typeof u === "string") assertAllowedUrl(u, `${childPath}[${i}]`, env); });
    }
    if (child && typeof child === "object") checkUrlFields(child, childPath, env, depth + 1);
  }
}

/** Raw CDP params: every url-ish string, at any depth. Throws on file://. */
export function assertAllowedCdpParams(params, env = process.env) {
  if (!params || typeof params !== "object") return params;
  if (fileUrlsAllowed(env)) return params;
  try {
    checkUrlFields(params, "params", env, 0);
  } catch (error) {
    if (error instanceof CdpPolicyError) throw error;
    throw new CdpPolicyError(error.message);
  }
  return params;
}

/**
 * The whole raw-command gate: url fields, host-file methods, and the command
 * nested in Target.sendMessageToTarget. Throws CdpPolicyError.
 */
export function assertAllowedCdpCommand(method, params, env = process.env, depth = 0) {
  if (fileUrlsAllowed(env)) return params;
  const name = String(method || "");
  const p = params && typeof params === "object" ? params : {};
  assertAllowedCdpParams(p, env);
  const hostFile = HOST_FILE_METHODS.get(name);
  const reason = hostFile ? hostFile(p) : null;
  if (reason) {
    throw new CdpPolicyError(`CDP method ${name} is blocked: ${reason}. Set ALLOW_FILE_URLS=1 to permit host-file access.`);
  }
  if (name === "Target.sendMessageToTarget" && p.message !== undefined) {
    if (depth >= 4) throw new CdpPolicyError("Target.sendMessageToTarget is nested too deeply to inspect");
    let inner;
    try {
      inner = JSON.parse(String(p.message));
    } catch {
      throw new CdpPolicyError("Target.sendMessageToTarget message is not valid JSON and cannot be inspected");
    }
    if (inner && typeof inner === "object") assertAllowedCdpCommand(inner.method, inner.params, env, depth + 1);
  }
  return params;
}

/**
 * Inspect one client→browser frame of a raw CDP pipe. Returns
 * `{ forward: true }` to pass it on, or `{ forward: false, reply }` with the
 * CDP error frame to send back instead (reply is a JSON string).
 */
export function inspectCdpClientFrame(data, env = process.env) {
  if (fileUrlsAllowed(env)) return { forward: true };
  let msg;
  try {
    msg = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
  } catch {
    return { forward: false, reply: JSON.stringify({ id: 0, error: { code: -32700, message: "Message must be a valid JSON CDP command" } }) };
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return { forward: false, reply: JSON.stringify({ id: 0, error: { code: -32600, message: "Message must be a JSON object" } }) };
  }
  try {
    assertAllowedCdpCommand(msg.method, msg.params, env);
    return { forward: true };
  } catch (error) {
    const reply = { id: msg.id ?? 0, error: { code: -32000, message: String(error?.message || error) } };
    if (typeof msg.sessionId === "string") reply.sessionId = msg.sessionId;
    return { forward: false, reply: JSON.stringify(reply) };
  }
}

/**
 * Devtools `Target.sendCommand` is a tab tool: a raw command acts on the tab it
 * was sent to (plan 90 B16). The browsers behind it are shared — the built-in
 * Chromium also runs other keys' tabs and in-flight web_fetch pages — so
 * browser-level commands that list, attach to, create, close or message other
 * targets, or end the browser itself, would reach work that is not the
 * caller's. The dedicated tools (Target.getTargets, Target.createTarget,
 * Browser.*) do those jobs with ownership checks. Allowed Target.* commands are
 * the ones that only touch the caller's own tab.
 *
 * Throws CdpPolicyError; `realTargetId` is the tab's browser-side target id.
 */
const TAB_SCOPED_TARGET_METHODS = new Set(["Target.activateTarget", "Target.getTargetInfo", "Target.closeTarget"]);
const BROWSER_WIDE_METHODS = new Map([
  ["Browser.close", "it closes the whole shared browser"],
  ["Browser.crash", "it crashes the whole shared browser"],
  ["Browser.crashGpuProcess", "it crashes the shared browser's GPU process"],
  ["Browser.resetPermissions", "it resets permissions for every tab in the shared browser"],
  ["Browser.grantPermissions", "it changes permissions for every tab in the shared browser"],
  ["Browser.setPermission", "it changes permissions for every tab in the shared browser"]
]);

export function assertTabScopedCdpCommand(method, params = {}, realTargetId = null) {
  const name = String(method || "");
  if (BROWSER_WIDE_METHODS.has(name)) {
    throw new CdpPolicyError(`Refused ${name}: ${BROWSER_WIDE_METHODS.get(name)}. Raw commands act on one tab.`);
  }
  if (!name.startsWith("Target.")) return;
  if (!TAB_SCOPED_TARGET_METHODS.has(name)) {
    throw new CdpPolicyError(
      `Refused ${name}: raw commands act on one tab and cannot list, attach to, create or message other targets ` +
      "(the browser is shared). Use the Target.getTargets / Target.createTarget / Target.closeTarget tools instead."
    );
  }
  const asked = params && typeof params === "object" ? params.targetId : undefined;
  if (asked !== undefined && asked !== null && realTargetId && String(asked) !== String(realTargetId)) {
    throw new CdpPolicyError(`Refused ${name}: targetId ${String(asked).slice(0, 64)} is not this tab. Raw commands act on the tab they are sent to.`);
  }
}
