import { randomBytes } from "node:crypto";
import {
  getBrowserManager,
  resolveBrowserParam,
  browserOwnership,
  opTimeoutMsForOwnership,
  RELAY_CLOSE_TIMEOUT_MS,
} from "./browser.js";
import { resolveRefIdToUrl } from "./ref-memory.js";
import { assertAllowedUrl, assertAllowedCdpCommand, assertTabScopedCdpCommand } from "./url-policy.js";
import { PageCapture } from "./page-capture.js";
import { parseViewportArg, ViewportOverride } from "./viewport.js";
import { clearTab, touchTab } from "./tab-timers.js";
import { loadRememberedTabs, saveRememberedTabs } from "./tab-memory.js";
import { relayServer, RELAY_COMMAND_TIMEOUT_MS } from "./relay-server.js";
import { parseCropArgs, expandAndClampRect, isValidCropRect, resolveCropRectInPage } from "./crop.js";

const MAX_TARGETS = 20;
const MAX_CONSOLE_MESSAGES = 200;
const MAX_NETWORK_REQUESTS = 200;
const MAX_QUERY_RESULTS = 25;
const DEFAULT_HTML_LIMIT = 20000;
const INACTIVITY_TIMEOUT_MS = 300_000;
const INACTIVITY_CHECK_INTERVAL_MS = 30_000;
const CLOSED_TARGET_RETENTION_MS = 600_000;
const MAX_FORMAT_OUTPUT_CHARS = 120000;

/**
 * Why a targetId stopped being drivable. Each reason renders its own message so
 * an agent is never told "inactivity" for a tab it closed itself.
 */
const CLOSE_REASONS = {
  closed: "was closed with Target.closeTarget",
  inactivity: `was closed due to inactivity (no interaction for ${INACTIVITY_TIMEOUT_MS / 60000} minutes)`,
  evicted: "was closed to make room for a new lightpanda target (lightpanda holds one tab at a time)",
  "backend-removed": "was closed because its browser was removed or reconfigured",
  "page-closed": "was closed by the browser (the tab or its debugger session went away)",
  "connection-lost": "was lost: the connection to its browser dropped and the tab was not there when it came back"
};

/**
 * Serializes mutating operations per target: two writes on one tab (e.g. two
 * parallel Input.insertText calls) must never interleave keystrokes. Each
 * acquire waits for the previous holder; a waiter whose call already timed out
 * (signal aborted) gives up without ever running, and a holder's slot is freed
 * when its call times out, so one hung operation cannot wedge the target.
 *
 * Each acquire chains a `tail` onto the previous one: the tail settles only
 * after every earlier holder released AND this caller released. An aborted
 * waiter releases its own slot early, but its tail still waits for the
 * holders before it, so the next acquirer queues behind them too. The map
 * entry is removed only when the newest tail has actually settled — i.e. the
 * target is truly idle — never merely because the newest waiter gave up.
 */
export class TargetLocks {
  #tails = new Map();

  /** True while some holder or waiter is queued on `targetId` (tests/diagnostics). */
  isBusy(targetId) {
    return this.#tails.has(targetId);
  }

  async acquire(targetId, signal = null) {
    const prev = this.#tails.get(targetId) || Promise.resolve();
    let releaseSlot;
    const slot = new Promise((resolve) => { releaseSlot = resolve; });
    const tail = prev.then(() => slot);
    this.#tails.set(targetId, tail);
    tail.then(() => {
      if (this.#tails.get(targetId) === tail) this.#tails.delete(targetId);
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener?.("abort", release);
      releaseSlot();
    };
    if (signal?.aborted) { release(); throw abortReason(signal); }
    signal?.addEventListener?.("abort", release, { once: true });
    if (signal) {
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => reject(abortReason(signal));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      aborted.catch(() => {});
      try {
        await Promise.race([prev, aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    } else {
      await prev;
    }
    return release;
  }
}

function abortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : new Error("devtools operation was cancelled");
}

/**
 * Every devtools target navigator knows about: the live handles, the
 * tombstones of closed agent targets (with the reason they closed), and the
 * per-target write locks. The live map always wins over a tombstone, and
 * re-creating a closed id clears its tombstone, so an id is reusable at once.
 */
class TargetRegistry {
  #live = new Map();
  #tombstones = new Map();
  locks = new TargetLocks();

  get size() { return this.#live.size; }
  get(targetId) { return this.#live.get(targetId); }
  has(targetId) { return this.#live.has(targetId); }
  values() { return this.#live.values(); }
  entries() { return this.#live.entries(); }

  /** The live handle for `targetId`, or null when it is gone or its page closed. */
  live(targetId) {
    const state = this.#live.get(targetId);
    return state && state.page && !state.page.isClosed() ? state : null;
  }

  add(state) {
    this.#tombstones.delete(state.targetId);
    this.#live.set(state.targetId, state);
    schedulePersistTabs();
  }

  /** Drop our handle without tombstoning (adopted user tabs, page close events). */
  forget(targetId) {
    const state = this.#live.get(targetId);
    this.#live.delete(targetId);
    if (state) clearTab(state.backend, targetId);
    if (state) schedulePersistTabs();
    return state || null;
  }

  /**
   * Retire a handle for `reason` (a CLOSE_REASONS key). Agent targets are
   * tombstoned and, unless `closePage` is false, their page is closed. Adopted
   * handles point at a user's real tab: they are only released, never closed.
   */
  retire(targetId, reason, { closePage = true } = {}) {
    const state = this.forget(targetId);
    if (state?.adopted) return state;
    this.#tombstones.set(targetId, { closedAt: new Date().toISOString(), reason });
    if (state && closePage) state.page.close?.()?.catch(() => {});
    return state;
  }

  /** The tombstone of a closed id that is not live again, or null. */
  tombstone(targetId) {
    if (this.#live.has(targetId)) return null;
    return this.#tombstones.get(targetId) || null;
  }

  sweepTombstones(now = Date.now()) {
    for (const [targetId, entry] of [...this.#tombstones.entries()]) {
      if (now - new Date(entry.closedAt).getTime() >= CLOSED_TARGET_RETENTION_MS) this.#tombstones.delete(targetId);
    }
  }

  /** Mark a live handle as used now: resets its inactivity clock. */
  touch(state) {
    state.lastActiveAt = new Date().toISOString();
    touchTab(state.backend, state.targetId);
    schedulePersistTabs();
  }
}

const registry = new TargetRegistry();

/**
 * A targetId no browser knows: nothing live, nothing tombstoned, and every
 * searched browser answered "no such target". Only this error means the id is
 * free to bind to a new tab (Page.navigate's create-on-miss).
 */
export class TargetNotFoundError extends Error {
  constructor(targetId, message) {
    super(message);
    this.name = "TargetNotFoundError";
    this.code = "TARGET_NOT_FOUND";
    this.targetId = targetId;
  }
}

/**
 * The target may exist (a real tab in a user's browser) but adopting it
 * failed — connect error, attach timeout, page did not materialize. The id
 * must never be re-bound to a new tab on this error.
 */
export class TargetAdoptionError extends Error {
  constructor(targetId, backend, cause) {
    super(`Could not attach to targetId ${targetId}${backend ? ` on "${backend}"` : ""}: ${cause}. The tab may still exist — retry, or run Target.getTargets to check it.`);
    this.name = "TargetAdoptionError";
    this.code = "TARGET_ADOPTION_FAILED";
    this.targetId = targetId;
    this.backend = backend || null;
    this.retrySafe = true;
  }
}

function closedTargetError(targetId, entry) {
  const why = CLOSE_REASONS[entry?.reason] || "was closed";
  const err = new Error(`Target ${targetId} ${why}. Create it again with Target.createTarget (the same targetId may be reused), or navigate it with Page.navigate, which re-creates it.`);
  err.code = "TARGET_CLOSED";
  return err;
}

/**
 * Per-key MCP browser allow-list for devtools targets (plan 57). `allowed` is a
 * Set of lower-case browser names, or null = unrestricted. Same wording as
 * resolveBrowserParam so both enforcement points read alike.
 */
function assertBackendAllowed(backend, allowed) {
  if (!(allowed instanceof Set)) return;
  if (allowed.has(String(backend || "").toLowerCase())) return;
  throw new Error(
    `browser "${backend}" is not permitted for this API key (allowed MCP browsers: ${[...allowed].join(", ") || "none"})`
  );
}

const devtoolsCounters = { targetsCreated: 0, targetsClosed: 0, targetsInactivityClosed: 0 };

export function getDevtoolsCounters() {
  return { ...devtoolsCounters };
}

/**
 * How a browser backend is reached for raw CDP commands:
 *   "relay"    — navigator-cdp add-on (Chrome extension / Firefox extension via
 *                /relay). In-process `relayServer.sendCdpCommand` reaches the
 *                extension's LOCAL/SPECIAL handlers.
 *   "chromium" — the built-in headless browser (puppeteer CDP sessions).
 *   "cdp"      — any other CDP add-on (cloakbrowser, lightpanda): puppeteer
 *                CDP sessions on the connected browser.
 * Single source of truth for window/focus/raw-command dispatch AND ownership.
 */
function backendKind(manager, backend) {
  if (backend === "chromium") return "chromium";
  try {
    if (typeof manager?._effectiveAddOns === "function") {
      const eff = manager._effectiveAddOns().find((b) => b.name === backend);
      if (eff) return eff.type === "navigator-cdp" ? "relay" : "cdp";
    }
  } catch {}
  try {
    if (relayServer.isPaired(backend) || relayServer.getEntry(backend)) return "relay";
  } catch {}
  return "cdp";
}

/**
 * Ownership of a target, derived from the browser window that backs it.
 * Single source: `browserOwnership(type)` (src/browser.js). Unknown browsers
 * default to "agent" so nothing is ever mislabeled as user-visible.
 */
function targetOwnership(manager, backend) {
  const kind = backendKind(manager, backend);
  if (kind === "chromium") return "agent";
  if (kind === "relay") return "user";
  try {
    if (typeof manager?._effectiveAddOns === "function") {
      const eff = manager._effectiveAddOns().find((b) => b.name === backend);
      if (eff) return browserOwnership(eff.type);
    }
  } catch {}
  return "agent";
}

/** The REAL extension/browser target id behind a devtools state handle. */
function realTargetId(state) {
  try {
    return String(state?.page?.target?.()._targetId ?? state?.page?._targetInfo?.targetId ?? "") || null;
  } catch {
    return String(state?.targetId ?? "") || null;
  }
}

// CDP commands that must run on the BROWSER-level session (not a page session):
// Browser.* and the browser-level Target.* commands like activateTarget.
const BROWSER_LEVEL_DOMAINS = new Set(["Browser", "Target", "SystemInfo", "Schema", "Tethering", "Tab"]);

// Every CDP surface navigator's tools can reach. Used to name the supported
// surface in readable errors when a passthrough method is unknown to the backend.
const KNOWN_CDP_DOMAINS = ["Browser", "Target", "Page", "Runtime", "Network", "DOM", "Input", "SystemInfo", "Schema", "Tethering", "IO", "Tab"];

const WINDOW_STATES = ["normal", "minimized", "maximized", "fullscreen"];

function clampTimeout(value, fallback = 15000) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(30000, Math.floor(v));
}

/**
 * Settle `promise`, or reject with `makeError()` after `timeoutMs`. A falsy
 * timeout means no deadline. The timer is always cleared.
 */
function withDeadline(promise, timeoutMs, makeError) {
  if (!timeoutMs) return promise;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(typeof makeError === "function" ? makeError() : new Error(String(makeError))), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * Budget for one in-page step (evaluate, element resolution, click, typing) on
 * a target. It scales with the target's ownership exactly like the whole-call
 * timeout in handleDevtoolsToolCall, and stays a margin below it, so a hung
 * step surfaces its own specific error instead of the generic call timeout.
 */
function stepTimeoutMs(state, manager) {
  const outer = opTimeoutMsForOwnership(state?.ownership || "agent", manager.config);
  const step = Math.max(1000, outer - Math.min(5000, Math.floor(outer * 0.1)));
  // The relay answers any command the extension leaves unanswered with its
  // own generic "timed out on the browser" error after RELAY_COMMAND_TIMEOUT_MS.
  // Our step deadline must fire first, so the step is named in the error and
  // its cancellation (stop the load, terminate the script) runs (plan 88:
  // with 3× user budgets the step was 70 s and the relay's 60 s won).
  if (backendKind(manager, state?.backend) === "relay") return Math.min(step, RELAY_COMMAND_TIMEOUT_MS - RELAY_STEP_MARGIN_MS);
  return step;
}

const RELAY_STEP_MARGIN_MS = 2000;

function domainOf(method) {
  const m = String(method || "").split(".");
  return m.length > 1 ? m[0] : m[0] || "";
}

/**
 * The CDP session a non-relay command should run on. Browser-level domains use
 * a BROWSER session (fresh per command — the Browser and Target domains fail
 * with "Method not found" on a page session with modern Chromium); everything
 * else uses a cached PAGE session on the state's puppet Page.
 */
async function getCdpSession(state, method) {
  if (BROWSER_LEVEL_DOMAINS.has(domainOf(method))) {
    const browser = state.page.browser();
    if (!browser) throw new Error(`Backend ${state.backend} has no browser-level CDP session`);
    if (!state._browserSession) {
      state._browserSession = await browser.target().createCDPSession();
    }
    return state._browserSession;
  }
  if (!state._pageSession) {
    state._pageSession = await state.page.createCDPSession();
  }
  return state._pageSession;
}

/**
 * Send a CDP command for a target, dispatching by backend:
 * relay → `relayServer.sendCdpCommand` (in-process, exercises the extension's
 *         LOCAL/SPECIAL handlers exactly like an attached puppeteer client),
 * chromium/cdp → a puppeteer CDP session (browser-level session for the
 *         Browser and Target domains, page session otherwise).
 * Rejects with the backend's error message, augmented with the supported
 * surface name when the method/domain is unknown.
 */
async function sendWindowCommand(state, method, params, { realTargetId: rid = null, timeoutMs = null } = {}) {
  const manager = await getBrowserManager();
  const kind = backendKind(manager, state.backend);

  let result;
  if (kind === "relay") {
    const resp = await relayServer.sendCdpCommand(state.backend, {
      method,
      params: params || {},
      targetId: rid || state.targetId,
      timeoutMs
    });
    if (resp.error) {
      const message = String(resp.error.message || `CDP error ${resp.error.code || ""}`).trim();
      throw new Error(augmentCdpError(method, message));
    }
    result = resp.result || {};
  } else {
    const browserLevel = BROWSER_LEVEL_DOMAINS.has(domainOf(method));
    const session = await getCdpSession(state, method);
    try {
      // Relay commands carry timeoutMs to the relay; a puppeteer session has
      // no per-command deadline, so enforce the caller's here.
      result = await withDeadline(session.send(method, params || {}), timeoutMs, () => new DevtoolsOperationTimeoutError({
        operation: method,
        targetId: state.targetId,
        backend: state.backend,
        timeoutMs,
        retrySafe: rawCommandIsReadOnly(method)
      }));
    } finally {
      if (browserLevel && state._browserSession) {
        await state._browserSession.detach().catch(() => {});
        state._browserSession = null;
      }
    }
  }
  return result;
}

function augmentCdpError(method, message) {
  const unknownSignal = /method not found|unknown domain|unsupported|not supported|no such method|not implemented|unrecognized/i.test(String(message || ""));
  if (!unknownSignal) return message;
  return `${message} (method/domain not part of navigator's devtools surface — supported CDP domains: ${KNOWN_CDP_DOMAINS.join(", ")})`;
}

function parseBounds(bounds) {
  if (!bounds || typeof bounds !== "object" || Array.isArray(bounds)) {
    throw new Error("Invalid input: bounds must be an object with at least one of left, top, width, height, windowState, or focused");
  }
  const out = {};
  for (const key of ["left", "top", "width", "height"]) {
    if (bounds[key] === undefined) continue;
    const v = Math.floor(Number(bounds[key]));
    if (!Number.isFinite(v)) throw new Error(`Invalid input: bounds.${key} must be a number`);
    if (key === "width" || key === "height") {
      if (v <= 0) throw new Error(`Invalid input: bounds.${key} must be a positive number`);
    }
    out[key] = v;
  }
  if (bounds.windowState !== undefined) {
    const s = String(bounds.windowState).toLowerCase();
    if (!WINDOW_STATES.includes(s)) {
      throw new Error(`Invalid input: bounds.windowState must be one of ${WINDOW_STATES.join(", ")}`);
    }
    out.windowState = s;
  }
  if (bounds.focused !== undefined) {
    if (typeof bounds.focused !== "boolean") throw new Error("Invalid input: bounds.focused must be a boolean");
    out.focused = bounds.focused;
  }
  if (Object.keys(out).length === 0) {
    throw new Error("Invalid input: bounds must specify at least one of left, top, width, height, windowState, or focused");
  }
  return out;
}

function cleanWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function cleanCssSelector(selector) {
  return String(selector || "")
    .replace(/:has-text\(((?:[^()]|\([^()]*\))*)\)/gi, "")
    .replace(/:text(?:-is|-matches)?\(((?:[^()]|\([^()]*\))*)\)/gi, "")
    .replace(/:visible\b|:hidden\b/gi, "")
    .replace(/,\s*,/g, ",")
    .replace(/^[\s,]+|[\s,]+$/g, "");
}

function truncate(value, maxChars = 300) {
  const text = String(value || "");
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
}

// Largest HTML maxChars: the formatted reply (HTML + a small metadata block)
// must fit MAX_FORMAT_OUTPUT_CHARS, so the HTML is cut exactly once, in-page.
const MAX_HTML_CHARS = MAX_FORMAT_OUTPUT_CHARS - 4000;

function parseMaxChars(value, fallback = DEFAULT_HTML_LIMIT) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(MAX_HTML_CHARS, Math.floor(parsed));
}

function assertString(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Invalid input: ${field} must be a non-empty string`);
  }
}

/** Target.createTarget's viewport: width and height both required, same caps as the page tools. */
function parseViewport(value) {
  if (value === undefined) return null;
  return parseViewportArg(value, false);
}

function assertEnabled(manager) {
  if (!manager?.config?.enableDevtoolsMcp) {
    throw new Error("Developer browser tools are disabled. Set ENABLE_DEVTOOLS_MCP=1 to enable them.");
  }
}

/**
 * Release every tracked devtools target whose backend matches `backendName`.
 * Used by the browser config lifecycle boundary when a browser is removed or
 * its identity changes: Navigator-created agent targets are closed, adopted
 * user tabs are only released (their real tab is never closed), and no stale
 * handle for the old backend remains drivable.
 */
export function releaseTargetsByBackend(backendName) {
  if (!backendName) return [];
  const released = [];
  for (const [targetId, state] of [...registry.entries()]) {
    if (String(state.backend || "").toLowerCase() !== String(backendName).toLowerCase()) continue;
    registry.retire(targetId, "backend-removed");
    released.push(state.adopted ? `${targetId}: released adopted handle` : `${targetId}: closed navigator target`);
  }
  return released;
}

/**
 * Resolve a targetId to its live devtools handle. This is the single point
 * where every devtools tool reaches a target, so it is also where the per-key
 * browser allow-list (`access.allowedMcpBrowsers`) is enforced: a restricted
 * key can neither drive nor adopt a tab on a browser it is not allowed.
 *
 * @param {string} targetId
 * @param {{ allowedMcpBrowsers?: Set<string>|null }} [access]
 */
export async function getTargetState(targetId, access = {}) {
  const tid = String(targetId || "").trim();
  if (!tid) throw new Error(`targetId is required`);
  const allowed = access?.allowedMcpBrowsers instanceof Set ? access.allowedMcpBrowsers : null;
  const bound = registry.get(tid);
  if (bound && connectionLost(bound)) {
    assertBackendAllowed(bound.backend, allowed);
    return rebindAfterReconnect(bound, allowed);
  }
  const existing = registry.live(tid);
  if (existing) {
    assertBackendAllowed(existing.backend, allowed);
    registry.touch(existing);
    return existing;
  }
  ensureRememberedTabsLoaded();
  if (restorableTabs.has(tid)) {
    const restored = await restoreRememberedTab(tid, allowed);
    if (restored) return restored;
  }
  const tombstone = registry.tombstone(tid);
  if (tombstone) throw closedTargetError(tid, tombstone);

  // Not yet adopted — try to adopt the existing browser-origin tab by its
  // exact targetId so the user can drive any of their open tabs directly.
  // Only browsers this key may use are searched, so a denied key never even
  // attaches the debugger to a tab it cannot drive.
  const manager = await getBrowserManager();
  let adopted;
  try {
    adopted = await manager.attachToExistingTarget(tid, { allowedBackends: allowed });
  } catch (error) {
    if (/is not permitted for this API key/.test(String(error?.message || ""))) throw error;
    // The search itself failed — we cannot say the id does not exist.
    throw new TargetAdoptionError(tid, null, error?.message || String(error || "adoption failed"));
  }
  if (adopted && adopted.page && !adopted.page.isClosed()) {
    assertBackendAllowed(adopted.backend, allowed);
    const state = registerAdoptedTarget(manager, adopted.page, adopted.backend, tid);
    registry.touch(state);
    return state;
  }
  // A failure is "not found" only when the browser layer says so explicitly
  // (notFound: true — every searched browser answered "no such target").
  if (adopted && adopted.failure && adopted.notFound !== true) {
    throw new TargetAdoptionError(tid, adopted.backend, adopted.failure);
  }
  throw new TargetNotFoundError(tid, `Unknown targetId: ${targetId}. Pass a targetId from Target.getTargets (origin:"browser") to drive your open tab directly, or create one with Target.createTarget.`);
}

/**
 * True when the puppeteer connection behind a handle is gone. A relay
 * browser's link can drop (extension reconnect, laptop sleep): navigator then
 * opens a NEW connection, but handles made on the old one keep pointing at it,
 * and every call on them hung or failed with "detached Frame" / "Connection
 * closed" even though the tab was still open (plan 88 case 9).
 */
function connectionLost(state) {
  try {
    const browser = state?.page?.browser?.();
    if (!browser) return false;
    const connected = typeof browser.connected === "boolean" ? browser.connected : browser.isConnected?.();
    return connected === false;
  } catch {
    return false;
  }
}

/**
 * Re-bind a handle whose connection dropped to the same real tab on the
 * current connection, keeping the id the caller uses (an agent-created alias
 * or the browser's own id). The tab is found by its real browser target id;
 * if it is gone, the handle is retired with a reason that says so.
 */
async function rebindAfterReconnect(state, allowed) {
  const manager = await getBrowserManager();
  const rid = realTargetId(state);
  let found = null;
  // A navigation of ours that the drop cut off is still pending in the tab,
  // and a pending navigation blocks puppeteer from setting the page up again.
  // Stop it over the relay's own channel (no puppeteer page needed).
  if (rid && state.navigationInterrupted && backendKind(manager, state.backend) === "relay") {
    await relayServer.sendCdpCommand(state.backend, { method: "Page.stopLoading", targetId: rid, timeoutMs: CANCEL_COMMAND_TIMEOUT_MS }).catch(() => {});
    state.navigationInterrupted = false;
  }
  if (rid) {
    try {
      found = await manager.attachToExistingTarget(rid, { allowedBackends: allowed });
    } catch (error) {
      throw new TargetAdoptionError(state.targetId, state.backend, `its browser reconnected and re-attaching failed: ${error?.message || error}`);
    }
  }
  if (!found?.page || found.page.isClosed()) {
    console.error(`⚠️  devtools target ${state.targetId}: re-attach of tab ${rid} on ${state.backend} after a reconnect found nothing (${found?.failure || "no page"})`);
    registry.retire(state.targetId, "connection-lost", { closePage: false });
    throw closedTargetError(state.targetId, { reason: "connection-lost" });
  }
  state.page = found.page;
  state._pageSession = null;
  state._browserSession = null;
  state.navigationPending = false;
  installPageObservers(state);
  registry.touch(state);
  void refreshTitle(state);
  console.error(`🔁  devtools target ${state.targetId} re-bound to tab ${rid} on a new ${state.backend} connection`);
  return state;
}

/** True when `error` says the target does not exist anywhere (safe to create it). */
export function isTargetNotFound(error) {
  return error instanceof TargetNotFoundError || error?.code === "TARGET_NOT_FOUND";
}

/**
 * Build + register the devtools state for an ADOPTED browser-origin tab and
 * return it. Shared by `createTarget` (the explicit adopt path) and the
 * on-demand `getTargetState` resolution so both register identically.
 */
function registerAdoptedTarget(manager, page, backend, targetId) {
  const isRelay = backendKind(manager, backend) === "relay";
  const viewport = isRelay ? { width: "auto", height: "auto" } : null;
  const state = {
    targetId,
    backend,
    page,
    consoleMessages: [],
    networkRequests: [],
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    lastTitle: "",
    viewport,
    ownership: targetOwnership(manager, backend),
    sourceUrl: page.url && typeof page.url === "function" ? (() => { try { return page.url(); } catch { return ""; } })() : "",
    adopted: true
  };
  installPageObservers(state);
  registry.add(state);
  devtoolsCounters.targetsCreated += 1;
  touchTab(backend, state.targetId);
  void refreshTitle(state);
  return state;
}

const STALE_ERROR_RE = /Tab not attached|Cannot find context|Execution context was destroyed|Inspected target navigated or closed|Target closed|Session closed|Session with given id not found/i;

function isStaleError(err) {
  return STALE_ERROR_RE.test(String(err?.message || err || ""));
}

// A navigation inside a live tab (form submit, link click, Enter) destroys the
// page's JS execution context, but the CDP session and the tab are still fine.
// Purging the handle for these errors is wrong: an agent-created target has a
// navigator-only targetId that attachToExistingTarget can never re-acquire, so
// the purge orphaned the tab (every later call "Unknown targetId", page never
// closed by the inactivity reaper). Keep the handle; retry on the same page.
const NAVIGATION_CONTEXT_ERROR_RE = /Execution context was destroyed|Cannot find context|Inspected target navigated or closed/i;

function isNavigationContextError(err) {
  return NAVIGATION_CONTEXT_ERROR_RE.test(String(err?.message || err || ""));
}

/**
 * Run `action(state)` with a live devtools handle, auto-recovering from a
 * stale detached handle. The user can close the "started debugging this
 * browser" banner at any time — that fires `chrome.debugger.onDetach`
 * (canceled_by_user) and every subsequent CDP command fails with
 * "Tab not attached: <tabId>" until the handle is purged and re-adopted.
 * The extension now notifies the server via `tab_detached` and the server
 * clears its stale `sessionForTarget` maps, so a single retry after a short
 * settle restores control and the banner reappears.
 */
// Backend actually used for the most recent devtools call against each target,
// captured at use time by withStaleRetry (the real backend driving the action,
// never args.browser / never a hardcoded default). Read via getLastUsedBackend().
const lastUsedBackendByTarget = new Map();

function rememberUsedBackend(targetId, backend) {
  if (!targetId || !backend) return;
  lastUsedBackendByTarget.set(String(targetId), backend);
}

export function getLastUsedBackend(targetId) {
  if (!targetId) return null;
  return lastUsedBackendByTarget.get(String(targetId)) || null;
}

/**
 * Drop last-used-backend records for ids that are neither live nor
 * tombstoned. Kept past close on purpose (a closeTarget call reads its own
 * backend after the handle is retired) and pruned with the tombstones, so
 * the map is bounded by live + recently closed targets.
 */
export function pruneLastUsedBackends() {
  for (const targetId of [...lastUsedBackendByTarget.keys()]) {
    if (!registry.has(targetId) && !registry.tombstone(targetId)) lastUsedBackendByTarget.delete(targetId);
  }
  return lastUsedBackendByTarget.size;
}

function unknownAfterDispatch(targetId, operation, cause) {
  // A navigation (the page reloaded or followed a link while the command ran)
  // and a lost debugger session are different stories for the caller: tell
  // them which one happened. Either way the command is never re-run.
  const navigated = isNavigationContextError(cause);
  const what = navigated
    ? `the page navigated while the command was running, which destroyed its JavaScript context (${cause.message}). ` +
      `The command was NOT re-run; anything it did before the navigation (and the navigation itself) has already happened. ` +
      `Split the work into separate calls instead: trigger the action, then Page.navigate/Page.reload or a wait, then a fresh read.`
    : `the browser debugger session was lost while the command may have been in flight (${cause.message}). ` +
      `The action MAY have been applied — outcome unknown. ` +
      `Verify the page/target state first (e.g. DOM.getDocument) before retrying; a blind retry can double-dispatch a write.`;
  const err = new Error(`${operation} for target ${targetId}: ${what}`);
  err.name = "UnknownDispatchError";
  err.targetId = targetId;
  err.operation = operation;
  err.retrySafe = false;
  err.stage = "dispatch";
  if (navigated) err.navigated = true;
  return err;
}

/**
 * Drop a handle whose debugger session went stale so the next resolution
 * re-acquires it. Only handles that CAN be re-acquired are dropped:
 *  - a navigation inside a live tab keeps every handle (the session is fine);
 *  - adopted handles are re-adopted by their real browser targetId;
 *  - an agent target's id exists only in navigator, so its handle is kept
 *    while its page is alive (dropping it would orphan a live tab no later
 *    call or the inactivity reaper could reach) and tombstoned once the page
 *    is really gone.
 */
function purgeStaleHandle(targetId, err) {
  const stale = registry.get(targetId);
  if (!stale) return;
  const pageAlive = stale.page && !stale.page.isClosed();
  if (isNavigationContextError(err) && pageAlive) return;
  if (stale.adopted) {
    registry.forget(targetId);
  } else if (!pageAlive) {
    registry.retire(targetId, "page-closed", { closePage: false });
  }
}

/**
 * Run `action(state)` against a target's live handle.
 *
 * - `ctx` is the per-call context from handleDevtoolsToolCall:
 *   `{ allowedMcpBrowsers, signal }` (allow-list + the call's timeout signal).
 * - `mutating: true` marks a write (click, type, navigate, user JS, raw
 *   non-read CDP). Writes run one at a time per target and are never
 *   re-dispatched after they were sent; reads run freely and are retried once
 *   when the handle went stale mid-call.
 */
async function withStaleRetry(targetId, action, { mutating = false, operation = "devtools command", ctx = {} } = {}) {
  const tid = String(targetId || "").trim();
  if (!tid) throw new Error("targetId is required");
  if (mutating) enterStep(ctx, "waiting for an earlier command on this tab to finish");
  const release = mutating ? await registry.locks.acquire(tid, ctx.signal) : null;
  let busyState = null;
  try {
    let state;
    enterStep(ctx, "attaching to the tab");
    try {
      state = await getTargetState(tid, ctx);
    } catch (err) {
      // Handle was stale before any work was dispatched — safe to purge and
      // re-acquire for every caller, read or mutation. Nothing has been sent yet.
      if (!isStaleError(err) || registry.tombstone(tid)) throw err;
      purgeStaleHandle(tid, err);
      await new Promise((r) => setTimeout(r, 450));
      try {
        state = await getTargetState(tid, ctx);
      } catch {
        throw err;
      }
    }
    rememberUsedBackend(tid, state.backend);
    enterStep(ctx, "running the command in the tab");
    // Visible as `busy` in Target.getTargets until the action really ends —
    // which may be after the call itself timed out. A set, not one slot: an
    // unlocked read running beside a write must not hide or clear it (plan 90 B2).
    if (ctx.progress) {
      busyState = state;
      inFlightCalls(state).add(ctx.progress);
    }
    try {
      return await action(state);
    } catch (err) {
      if (!isStaleError(err) || registry.tombstone(tid)) throw err;
      // The tab itself is gone (closed by the user mid-call): say that, not
      // "navigated" or "session lost" (plan 88 B4).
      if (isNavigationContextError(err) || isStaleError(err)) {
        const manager = await getBrowserManager();
        if (targetIsGone(state, manager)) {
          purgeStaleHandle(tid, err);
          throw targetClosedDuringError(state, operation);
        }
      }
      purgeStaleHandle(tid, err);
      // The command was dispatched. A write may already have landed — report
      // the outcome instead of silently double-dispatching it.
      if (mutating) throw unknownAfterDispatch(tid, operation, err);
      await new Promise((r) => setTimeout(r, 450));
      try {
        state = await getTargetState(tid, ctx);
      } catch {
        throw err;
      }
      rememberUsedBackend(tid, state.backend);
      return await action(state);
    }
  } finally {
    if (busyState && ctx.progress) inFlightCalls(busyState).delete(ctx.progress);
    release?.();
  }
}

// Raw CDP reads. Runtime.evaluate / callFunctionOn run arbitrary page code, so
// they are writes: never re-dispatched, and serialized per target.
function rawCommandIsReadOnly(method) {
  return /^(Page|DOM|Runtime|Network|CSS|Accessibility|Browser|Target|IO|SystemInfo|Memory|Performance)\.(get|query|describe|resolve|search)/i.test(method);
}

const READ_ONLY_OPERATIONS = new Set([
  "Target.getTargets",
  "Runtime.getConsoleMessages",
  "Network.getRequests",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.getOuterHTML",
  "DOM.getCompactHTML",
  "DOM.scrollIntoViewIfNeeded",
  "Browser.getWindowForTarget"
]);

function operationIsReadOnly(name, args) {
  if (name === "Target.sendCommand") return rawCommandIsReadOnly(String(args.method || ""));
  return READ_ONLY_OPERATIONS.has(name);
}

const DEVTOOLS_TIMEOUT_CODE = "DEVTOOLS_OPERATION_TIMEOUT";

// Max targets rendered in the Target.getTargets markdown reply. The underlying
// payload is uncapped (a real browser can hold hundreds of tabs); this only
// bounds the text the model pays context for.
const MAX_GETTARGETS_RENDERED = 50;

/**
 * A devtools call or one of its steps ran out of time. The message names the
 * step that hung (`step`, e.g. "waiting for the page to load") and how long it
 * had been waiting on that step, so a stuck tab can be told apart from a slow
 * page or a dead extension link (plan 88 B5). `detail` replaces the default
 * outcome sentence when the caller knows more (e.g. it stopped the step).
 */
export class DevtoolsOperationTimeoutError extends Error {
  constructor({ operation, targetId, backend, timeoutMs, retrySafe, step = null, stepWaitedMs = null, detail = null }) {
    const outcome = detail || (retrySafe
      ? `The command may still be in flight, but this operation is read-only — re-running it is safe.`
      : `The write may already have been applied — outcome unknown. Verify the page/target state first (e.g. DOM.getDocument or Runtime.evaluate) before considering a retry; a blind retry can double-dispatch the write.`);
    const where = step
      ? ` while ${step}${Number.isFinite(stepWaitedMs) && stepWaitedMs !== timeoutMs ? ` (this step waited ${stepWaitedMs}ms)` : ""}`
      : "";
    super(
      `${operation} timed out after ${timeoutMs}ms${where} (target ${targetId || "unknown"}, backend ${backend || "unknown"}). ${outcome}`
    );
    this.name = "DevtoolsOperationTimeoutError";
    this.code = DEVTOOLS_TIMEOUT_CODE;
    this.operation = operation;
    this.targetId = targetId || null;
    this.backend = backend || null;
    this.timeoutMs = timeoutMs;
    this.stage = "operation";
    this.step = step;
    this.retrySafe = retrySafe === true;
  }
}

/**
 * What a devtools call is doing right now, for its timeout message and for the
 * target's `busy` status in Target.getTargets. Each call owns one tracker (in
 * its ctx); `withStaleRetry` and the handlers advance it step by step.
 */
/** Internal marker: the evaluate step itself ran out of time (not the call). */
class EvaluationStepTimeout extends Error {
  /**
   * @param {{ stopped?: boolean, unsettled?: boolean }} [opts]
   *   stopped: the browser already ended a running script (V8 timeout);
   *   unsettled: no script is running — only the returned promise never settled.
   */
  constructor({ stopped = false, unsettled = false } = {}) {
    super("evaluation step timed out");
    this.name = "EvaluationStepTimeout";
    this.stopped = stopped;
    this.unsettled = unsettled;
  }
}

class CallProgress {
  /**
   * @param {string} operation
   * @param {number} [budgetMs] the whole call's budget; steps size their own
   *   deadline from what is left of it (see stepBudgetMs).
   */
  constructor(operation, budgetMs = 0) {
    this.operation = operation;
    this.startedAt = Date.now();
    this.deadlineAt = budgetMs ? this.startedAt + budgetMs : 0;
    this.step = "starting";
    this.stepSince = this.startedAt;
    this.cancel = null;
  }

  /**
   * Enter `step`. `cancel` = `{ run, detail }` says how to stop the step's
   * in-page work if the whole call times out while it runs (the call's
   * timeout cannot interrupt the step itself), and what to tell the caller.
   */
  enter(step, cancel = null) {
    this.step = step;
    this.stepSince = Date.now();
    this.cancel = cancel;
  }

  remainingMs(now = Date.now()) {
    return this.deadlineAt ? this.deadlineAt - now : Infinity;
  }

  stepWaitedMs(now = Date.now()) {
    return now - this.stepSince;
  }

  /** The `busy` row for Target.getTargets. */
  toBusy() {
    return {
      operation: this.operation,
      step: this.step,
      since: new Date(this.startedAt).toISOString(),
      stepSince: new Date(this.stepSince).toISOString()
    };
  }
}

function enterStep(ctx, step, cancel = null) {
  ctx?.progress?.enter(step, cancel);
}

// Time kept back from a step's deadline so its own cancellation (stop the
// load, terminate the script, absorb the terminate flag) still fits inside
// the call's budget.
const CANCEL_RESERVE_MS = 3500;
const MIN_STEP_MS = 500;

/**
 * Deadline for a cancellable step: the usual step budget, but never more than
 * what is left of the call minus the cancel reserve. A call that waited in the
 * tab's queue must not start a step that outlives the call (plan 88: the
 * second of two quick navigates got the lock with 2.5 s left, ran its load
 * wait for 22.5 s in the background, and the next call waited for it).
 */
function stepBudgetMs(state, manager, ctx) {
  const base = stepTimeoutMs(state, manager);
  const remaining = ctx?.progress ? ctx.progress.remainingMs() - CANCEL_RESERVE_MS : Infinity;
  return Math.max(MIN_STEP_MS, Math.min(base, remaining));
}

async function devtoolsOperationTimeoutMs(targetId = "") {
  const manager = await getBrowserManager();
  // Ownership-aware: a CDP round-trip to a relay browser crosses two network
  // hops plus the extension message bus, so a headless-sized budget cuts the
  // call off while it is still progressing (plan 51). A user tab that is not
  // adopted yet (first call on an id from Target.getTargets, or a handle that
  // was dropped) is still a user tab: the relay's tab list says so (plan 88
  // B5 — those calls used to get the 1× headless budget). Anything else falls
  // back to the headless baseline.
  const tid = String(targetId || "");
  const state = tid ? registry.get(tid) : null;
  if (state?.ownership) return opTimeoutMsForOwnership(state.ownership, manager.config);
  if (tid && relayServer.findTab(tid)) return opTimeoutMsForOwnership("user", manager.config);
  return Math.max(1000, Number(manager.config.browserOpTimeoutMs) || 60000);
}

/**
 * Best-effort, bounded CDP command on a target's page, for cancelling a step
 * that ran out of time. Never throws; returns true when the browser accepted it.
 */
async function sendCancelCommand(state, method, params = {}) {
  try {
    await sendWindowCommand(state, method, params, { realTargetId: realTargetId(state), timeoutMs: CANCEL_COMMAND_TIMEOUT_MS });
    return true;
  } catch (error) {
    console.error(`⚠️  ${method} on ${state.backend} ${state.targetId} failed: ${error?.message || error}`);
    return false;
  }
}

const CANCEL_COMMAND_TIMEOUT_MS = 1500;

/**
 * Stop a script that outlived its step (a busy loop, or a promise that never
 * settles). Without this the page keeps running it, and every later call on
 * the tab waits behind it (plan 88 B2). `Runtime.terminateExecution` stops the
 * current OR NEXT script, so a no-op evaluate follows to absorb the flag when
 * nothing was running — otherwise it would kill the caller's next expression.
 */
async function stopRunningScript(state) {
  // A navigation navigator started and that is still pending blocks page
  // evaluation too (the absorb below would hang on it): stop it first.
  if (state.navigationPending) await stopPendingNavigation(state);
  const stopped = await sendCancelCommand(state, "Runtime.terminateExecution");
  if (!stopped) return false;
  await withDeadline(state.page.evaluate("0"), CANCEL_COMMAND_TIMEOUT_MS, () => new Error("absorb timed out")).catch(() => {});
  return true;
}

/**
 * Stop a load navigator started that is still pending. While a navigation is
 * provisional (request sent, no response yet) puppeteer evaluation on the tab
 * waits for it, so a hung server made every later call time out (plan 88 case
 * 2). Best-effort; returns true when the browser accepted Page.stopLoading.
 */
async function stopPendingNavigation(state) {
  const stopped = await sendCancelCommand(state, "Page.stopLoading");
  if (stopped) state.navigationPending = false;
  return stopped;
}

/**
 * Run a puppeteer navigation, marking the target as having a pending load
 * until it settles (stopRunningScript and the timeout paths read the flag).
 */
async function trackNavigation(state, promise) {
  state.navigationPending = true;
  try {
    return await promise;
  } catch (error) {
    // The link to the browser dropped mid-navigation: the load may still be
    // pending in the tab. Remember it, so a re-bind stops it first.
    if (connectionLost(state) || /browser disconnected|Connection closed|Target closed/i.test(String(error?.message || ""))) {
      state.navigationInterrupted = true;
    }
    throw error;
  } finally {
    state.navigationPending = false;
  }
}

// The relay's own reply deadline for a command the extension never answered.
const RELAY_BROWSER_TIMEOUT_RE = /timed out on the browser \(no reply within/i;

function isNavigationTimeout(error) {
  const message = String(error?.message || "");
  return error?.name === "TimeoutError" || /Navigation timeout of \d+ ?ms exceeded/i.test(message) || RELAY_BROWSER_TIMEOUT_RE.test(message);
}

/**
 * A real browser (relay) does not paint a tab that is not showing in its
 * window, so a capture of a background tab never returns: it waited out the
 * whole step and then timed out (plan 88 case 8). Answer at once instead. We
 * do not bring the tab forward ourselves — on a user browser that changes
 * what is on the user's screen; the caller decides with Target.activateTarget.
 */
/**
 * True when `state` is a background tab of a user's real (relay) browser.
 * Such a tab is neither painted nor, often, run: Chrome freezes background
 * tabs, so their timers, fetches and promise callbacks wait until the tab is
 * brought to the front (seen on the relay test browser: a 300 ms setTimeout
 * never fired while hidden and fired in 300 ms once activated). Synchronous
 * script still runs, which is what this check uses. Best-effort: false when
 * the check itself fails.
 */
async function relayTabIsHidden(state, manager) {
  if (backendKind(manager, state.backend) !== "relay") return false;
  const visibility = await withDeadline(state.page.evaluate(() => document.visibilityState), CANCEL_COMMAND_TIMEOUT_MS, () => new Error("visibility check timed out"))
    .catch(() => null);
  return visibility === "hidden";
}

async function assertCapturable(state, manager) {
  if (!await relayTabIsHidden(state, manager)) return;
  const err = new Error(
    `Target ${state.targetId} is a background tab in ${state.backend} (the user's real browser), which does not paint background tabs, so it cannot be captured. ` +
    `Run Target.activateTarget on it first — that brings it to the front of the user's window — then take the screenshot.`
  );
  err.code = "TARGET_NOT_VISIBLE";
  throw err;
}

/** True when the tab behind `state` no longer exists (closed by the user or the browser). */
function targetIsGone(state, manager) {
  if (!state?.page || state.page.isClosed()) return true;
  if (backendKind(manager, state.backend) !== "relay") return false;
  if (!relayServer.isConnected(state.backend)) return false; // offline: unknown, not gone
  const rid = realTargetId(state);
  return Boolean(rid) && !relayServer.findTab(rid);
}

function targetClosedDuringError(state, operation) {
  const err = new Error(
    `Target ${state.targetId} was closed while ${operation} ran (the tab no longer exists in ${state.backend}). ` +
    `Its result is lost. Run Target.getTargets to see the open tabs, or Target.createTarget to open a new one.`
  );
  err.code = "TARGET_CLOSED";
  return err;
}

/**
 * Navigate with a step deadline a margin below the call's budget, so a page
 * that never finishes loading gets its own error instead of the generic call
 * timeout — and loading is STOPPED, so the next call on the tab does not wait
 * for a response that may take minutes (plan 88 B2). `run(timeoutMs)` performs
 * the puppeteer navigation (goto / reload / goBack / goForward).
 */
async function navigateWithDeadline(state, manager, ctx, operation, run) {
  const timeoutMs = stepBudgetMs(state, manager, ctx);
  const waitUntil = manager.config.navWaitUntil || "load";
  const step = `waiting for the page to load (waitUntil: ${waitUntil})`;
  enterStep(ctx, step, {
    run: () => stopPendingNavigation(state),
    detail: "Loading is being stopped (Page.stopLoading) so the tab stays usable; the page may be partly loaded — read it before acting on it."
  });
  try {
    return await trackNavigation(state, run(timeoutMs));
  } catch (error) {
    if (!isNavigationTimeout(error)) {
      const message = String(error?.message || error);
      // "No history entry" is an answer, not a failed navigation.
      if (/History entry to navigate to not found/i.test(message)) throw error;
      if (/net::ERR_ABORTED/.test(message)) {
        // Another navigation won the race: the user or the page navigated the
        // tab, or a newer navigate call did. Say so, and where the tab is.
        await new Promise((resolve) => setTimeout(resolve, 300));
        await refreshTitle(state).catch(() => {});
        const where = (() => { try { return state.page.url(); } catch { return "unknown"; } })();
        recordNavigation(state, "error", `replaced by another navigation (now at ${where})`);
        const replaced = new Error(`${message} — this navigation was replaced by another one (the user or the page navigated the tab, or a newer navigate call did). The tab is usable; it is at ${where}.`);
        replaced.code = "NAVIGATION_REPLACED";
        throw replaced;
      }
      if (state.navigationInterrupted) {
        // The link to the browser dropped mid-navigation (trackNavigation set
        // the flag). The load may still finish or be pending in the tab; the
        // next call on this target re-attaches and stops it first.
        recordNavigation(state, "error", "connection to the browser dropped during the navigation");
        const lost = new Error(
          `${operation} on ${state.targetId} was cut off: the connection to ${state.backend} dropped while it ran (${message}). ` +
          "Whether the page loaded is unknown. The next call on this target re-attaches to the same tab once the browser is back (a pending load is stopped first) — run Runtime.evaluate or Target.getTargets to see where it is before navigating again."
        );
        lost.code = "CONNECTION_LOST";
        throw lost;
      }
      recordNavigation(state, "error", message);
      throw error;
    }
    enterStep(ctx, "stopping the page load");
    const stopped = await stopPendingNavigation(state);
    await refreshTitle(state).catch(() => {});
    const where = (() => { try { return state.page.url(); } catch { return "unknown"; } })();
    recordNavigation(state, "error", `load wait timed out after ${timeoutMs}ms`);
    throw new DevtoolsOperationTimeoutError({
      operation,
      targetId: state.targetId,
      backend: state.backend,
      timeoutMs,
      step,
      detail: stopped
        ? `Loading was stopped (Page.stopLoading), so the tab is usable now; it is at ${where}. The page may be partly loaded — read it before acting on it.`
        : `Stopping the load failed, so the page may still be loading; it is at ${where}.`
    });
  }
}

function recordConsoleMessage(state, entry) {
  state.consoleMessages.push(entry);
  while (state.consoleMessages.length > MAX_CONSOLE_MESSAGES) {
    state.consoleMessages.shift();
  }
}

function recordNetworkRequest(state, entry) {
  state.networkRequests.push(entry);
  while (state.networkRequests.length > MAX_NETWORK_REQUESTS) {
    state.networkRequests.shift();
  }
}

/** Calls currently running on a target (CallProgress objects). */
function inFlightCalls(state) {
  if (!state.inFlight) state.inFlight = new Set();
  return state.inFlight;
}

/** The longest-running call on a target, for Target.getTargets — or null. */
function longestBusy(state) {
  let oldest = null;
  for (const progress of inFlightCalls(state)) {
    if (!oldest || progress.startedAt < oldest.startedAt) oldest = progress;
  }
  return oldest ? oldest.toBusy() : null;
}

/**
 * A target as a tool result describes it. It carries no `busy`: a result is
 * returned by the very call that is in flight, so busy would only ever name
 * itself (plan 90 B2). Target.getTargets adds busy to its rows instead.
 */
function buildTargetSummary(state) {
  return {
    targetId: state.targetId,
    backend: state.backend,
    ownership: state.ownership || "agent",
    url: state.page.url(),
    title: state.lastTitle || "",
    viewport: state.viewport,
    createdAt: state.createdAt,
    lastActiveAt: state.lastActiveAt,
    consoleMessageCount: state.consoleMessages.length,
    ...(state.navigation ? { navigation: state.navigation } : {})
  };
}

/**
 * Record the outcome of a detached navigation so it is visible in target
 * summaries without a separate console call. `navigation` carries the last
 * settled state: `{ status: "ok" }` on success or `{ status: "error",
 * error }` when goto failed after the tool already returned.
 */
function recordNavigation(state, status, errorText) {
  state.navigation = errorText
    ? { status, error: truncate(errorText) }
    : { status };
  state.navigatedAt = Date.now();
}

async function refreshTitle(state) {
  try {
    state.lastTitle = await state.page.title();
  } catch {
    state.lastTitle = state.lastTitle || "";
  }
}

/**
 * Title of the document a click navigated to. Right after the URL commits,
 * page.title() can still answer from the old document (plan 90 E4: a link click
 * reported the new URL with the old page's title), so re-read briefly until the
 * title changes; a page whose title really is the same costs at most ~750 ms.
 */
async function refreshTitleAfterNavigation(state, previousTitle, budgetMs = 750) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    await refreshTitle(state);
    if (state.lastTitle !== previousTitle || Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Clicked elements that can start a navigation, and how long to wait for one. */
const NAVIGATING_TAGS = new Set(["a", "button", "input", "area", "summary"]);
const CLICK_NAVIGATION_GRACE_MS = 400;

/**
 * Click (or double/triple-click) at a point as an ordered press/release
 * sequence: move, then down/up with clickCount 1..count. The browser fires
 * dblclick from the clickCount on the second pair. Each event is awaited before
 * the next, so a relay browser — whose extension forwards commands as they
 * arrive — cannot receive them out of order. (plan 90 B1: page.mouse.click()
 * reads `count`, so passing `clickCount` sent a single click on every backend.)
 */
async function clickAt(page, x, y, { button = "left", count = 1 } = {}) {
  await page.mouse.move(x, y);
  for (let i = 1; i <= count; i++) {
    await page.mouse.down({ button, clickCount: i });
    await page.mouse.up({ button, clickCount: i });
  }
}

let inactivityInterval = null;

/**
 * Agent tabs navigator can no longer reach through a live handle, still open
 * in their browser: the puppeteer connection dropped before the reaper closed
 * them (page.close() on the dead handle does nothing), or navigator restarted
 * while they were open. Each is closed by its real target id on a fresh
 * connection. Keyed by real target id; retried on later ticks while the
 * browser is unreachable, and remembered across restarts until closed.
 */
const orphanedTabs = new Map();
const ORPHAN_CLOSE_ATTEMPTS = 20; // 20 ticks x 30 s = 10 min of retries

function queueOrphanClose({ targetId, backend, realId, lastActiveAt }) {
  if (!realId || orphanedTabs.has(realId)) return;
  orphanedTabs.set(realId, { targetId, backend, lastActiveAt, attempts: 0, busy: false });
  schedulePersistTabs();
}

/**
 * attachToExistingTarget only searches browsers navigator is connected to, and
 * a CDP add-on (cloakbrowser, lightpanda) is dialled lazily: right after a
 * restart there is no connection yet, so the search would find nothing and the
 * tab would wrongly look gone. Dial it first. Relay browsers connect on their
 * own (the extension dials in), so they are left alone.
 */
async function connectBackendForSearch(manager, backend) {
  try {
    const entry = typeof manager?._findAddOnByName === "function"
      ? manager._findAddOnByName(backend)
      : manager?._effectiveAddOns?.().find((b) => b.name === backend);
    if (!entry || entry.type === "navigator-cdp" || !entry.cdpUrl) return;
    if (typeof manager._ensureAddOnConnection === "function") await manager._ensureAddOnConnection(entry);
  } catch {
    // unreachable right now; the search below reports it
  }
}

async function closeOrphanedTab(rid, entry) {
  entry.busy = true;
  entry.attempts += 1;
  let done = false;
  try {
    const manager = await getBrowserManager();
    await connectBackendForSearch(manager, entry.backend);
    const found = await manager.attachToExistingTarget(rid, {
      allowedBackends: new Set([String(entry.backend || "").toLowerCase()])
    });
    if (found?.page && !found.page.isClosed()) {
      await found.page.close();
      done = true;
      console.error(`🧹  devtools target ${entry.targetId}: closed idle tab ${rid} on ${entry.backend} that navigator had lost its handle to`);
    } else if (found && found.notFound === true) {
      // Every searched browser said the tab does not exist: nothing to close.
      done = true;
    }
  } catch {
    // browser unreachable right now; retried on a later tick
  } finally {
    entry.busy = false;
  }
  if (!done && entry.attempts >= ORPHAN_CLOSE_ATTEMPTS) {
    done = true;
    console.error(`⚠️  devtools target ${entry.targetId}: gave up closing tab ${rid} on ${entry.backend}`);
  }
  if (done) {
    orphanedTabs.delete(rid);
    schedulePersistTabs();
  }
}

/**
 * Tabs remembered from before a restart that no handle owns yet. An agent
 * using the id re-binds it (restoreRememberedTab); otherwise the reaper
 * closes it once idle, counting the downtime as idle time.
 */
const restorableTabs = new Map();
let rememberedTabsLoaded = false;
let persistTimer = null;
const PERSIST_DEBOUNCE_MS = 1000;

/** Agent tabs on a browser that outlives navigator; the builtin Chromium dies with it. */
function rememberable(state) {
  return state && !state.adopted && state.backend && state.backend !== "chromium";
}

function rememberedRecords() {
  const records = new Map();
  for (const [targetId, rec] of restorableTabs) records.set(targetId, rec);
  for (const [realId, entry] of orphanedTabs) {
    records.set(entry.targetId, { targetId: entry.targetId, backend: entry.backend, realId, lastActiveAt: entry.lastActiveAt });
  }
  for (const state of registry.values()) {
    if (!rememberable(state)) continue;
    const realId = realTargetId(state);
    if (!realId) continue;
    records.set(state.targetId, {
      targetId: state.targetId,
      backend: state.backend,
      realId,
      lastActiveAt: state.lastActiveAt,
      createdAt: state.createdAt,
      sourceUrl: state.sourceUrl || ""
    });
  }
  return [...records.values()];
}

function ensureRememberedTabsLoaded() {
  if (rememberedTabsLoaded) return true;
  const records = loadRememberedTabs();
  if (records === null) return false; // database not ready yet
  rememberedTabsLoaded = true;
  for (const rec of records) {
    if (registry.has(rec.targetId)) continue;
    restorableTabs.set(rec.targetId, rec);
  }
  if (restorableTabs.size) {
    console.error(`💾  devtools: ${restorableTabs.size} tab(s) remembered from before the restart: ${[...restorableTabs.keys()].join(", ")}`);
  }
  return true;
}

export function persistRememberedTabs() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (!ensureRememberedTabsLoaded()) return false; // never overwrite records not read yet
  return saveRememberedTabs(rememberedRecords());
}

function schedulePersistTabs() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => { persistTimer = null; persistRememberedTabs(); }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

/** Re-bind a tab remembered from before a restart to a handle under its old id. */
async function restoreRememberedTab(tid, allowed) {
  const rec = restorableTabs.get(tid);
  assertBackendAllowed(rec.backend, allowed);
  const manager = await getBrowserManager();
  await connectBackendForSearch(manager, rec.backend);
  let found = null;
  try {
    found = await manager.attachToExistingTarget(rec.realId, {
      allowedBackends: new Set([String(rec.backend).toLowerCase()])
    });
  } catch (error) {
    throw new TargetAdoptionError(tid, rec.backend, `navigator restarted and re-attaching its tab failed: ${error?.message || error}`);
  }
  if (!found?.page || found.page.isClosed()) {
    if (!found) {
      throw new TargetAdoptionError(tid, rec.backend, "navigator restarted and its browser is not reachable yet");
    }
    if (found.failure && found.notFound !== true) {
      throw new TargetAdoptionError(tid, rec.backend, `navigator restarted and re-attaching its tab failed: ${found.failure}`);
    }
    restorableTabs.delete(tid);
    schedulePersistTabs();
    return null; // the tab is gone: fall through to "unknown target"
  }
  restorableTabs.delete(tid);
  const state = {
    targetId: tid,
    backend: rec.backend,
    page: found.page,
    consoleMessages: [],
    networkRequests: [],
    createdAt: rec.createdAt || new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    lastTitle: "",
    viewport: null,
    ownership: targetOwnership(manager, rec.backend),
    sourceUrl: rec.sourceUrl || ""
  };
  installPageObservers(state);
  registry.add(state);
  touchTab(rec.backend, tid);
  void refreshTitle(state);
  console.error(`🔁  devtools target ${tid} re-bound to tab ${rec.realId} on ${rec.backend} after a restart`);
  return state;
}

export function runInactivityTick(now = Date.now()) {
  ensureRememberedTabsLoaded();
  for (const [targetId, state] of [...registry.entries()]) {
    // A dropped connection makes puppeteer report the page closed although the
    // tab is still open in the browser. Keep such agent handles (a later call
    // re-binds them, see rebindAfterReconnect) and let the idle timeout close
    // the real tab; forgetting them here orphaned the tab for good.
    const lost = !state.adopted && connectionLost(state);
    if (state.page.isClosed() && !lost) {
      registry.forget(targetId);
      continue;
    }
    const lastActive = new Date(state.lastActiveAt).getTime();
    if (now - lastActive >= INACTIVITY_TIMEOUT_MS) {
      devtoolsCounters.targetsInactivityClosed += 1;
      if (lost) {
        const realId = realTargetId(state);
        registry.retire(targetId, "inactivity", { closePage: false });
        queueOrphanClose({ targetId, backend: state.backend, realId, lastActiveAt: state.lastActiveAt });
      } else {
        // Adopted handles are only released (never closes the user's real tab).
        registry.retire(targetId, "inactivity");
      }
    }
  }
  for (const [targetId, rec] of [...restorableTabs]) {
    const lastActive = new Date(rec.lastActiveAt).getTime() || 0;
    if (now - lastActive >= INACTIVITY_TIMEOUT_MS) {
      restorableTabs.delete(targetId);
      devtoolsCounters.targetsInactivityClosed += 1;
      queueOrphanClose(rec);
    }
  }
  for (const [rid, entry] of orphanedTabs) {
    if (!entry.busy) void closeOrphanedTab(rid, entry);
  }
  registry.sweepTombstones(now);
  pruneLastUsedBackends();
}

function startInactivityCleanup() {
  if (inactivityInterval) return;
  inactivityInterval = setInterval(() => {
    runInactivityTick();
  }, INACTIVITY_CHECK_INTERVAL_MS);
  inactivityInterval.unref();
}

startInactivityCleanup();

function safePageListener(label, handler) {
  return (...args) => {
    try {
      const result = handler(...args);
      if (result && typeof result.catch === "function") {
        result.catch((error) => {
          console.error(`⚠️  devtools ${label} listener error: ${String(error?.message || error)}`);
        });
      }
    } catch (error) {
      console.error(`⚠️  devtools ${label} listener error: ${String(error?.message || error)}`);
    }
  };
}

// ---- Console capture fallback for browsers that suppress CDP console events --
// Stealth CDP browsers (CloakBrowser) accept Runtime.enable / Log.enable but
// never emit Runtime.consoleAPICalled, Log.entryAdded, exceptionThrown or
// bindingCalled — so page.on("console") is silent and Runtime.getConsoleMessages
// always returned 0. For agent-owned targets on CDP add-on backends we install a
// tiny in-page recorder (wrapped console.* + error/unhandledrejection) on every
// new document, and drain it with page.evaluate when the buffer is read. It is
// only drained when a one-time per-backend probe shows native events are
// missing, so backends with working console events never see duplicates.
const CONSOLE_BUFFER_HOOK = `(() => {
  const K = Symbol.for("navigator.console.buffer");
  if (window[K]) return;
  const buf = [];
  Object.defineProperty(window, K, { value: buf, enumerable: false });
  const fmt = (a) => { try { return typeof a === "string" ? a : (a instanceof Error ? (a.stack || a.message) : JSON.stringify(a)); } catch (e) { return String(a); } };
  const push = (type, args) => { try { buf.push({ type, text: args.map(fmt).join(" ").slice(0, 2000), ts: Date.now() }); if (buf.length > 500) buf.shift(); } catch (e) {} };
  for (const type of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[type];
    if (typeof orig !== "function") continue;
    const wrapped = function (...args) { push(type === "warn" ? "warning" : type, args); return orig.apply(this, args); };
    try { Object.defineProperty(wrapped, "toString", { value: () => orig.toString(), enumerable: false }); } catch (e) {}
    console[type] = wrapped;
  }
  addEventListener("error", (e) => push("pageerror", [(e.error && e.error.stack) || e.message]));
  addEventListener("unhandledrejection", (e) => push("pageerror", ["Unhandled rejection: " + ((e.reason && e.reason.stack) || e.reason)]));
})();`;
const CONSOLE_BUFFER_DRAIN = `(() => { const b = window[Symbol.for("navigator.console.buffer")]; return b ? b.splice(0) : null; })()`;
const CONSOLE_PROBE_TEXT = "navigator-console-probe";
const CONSOLE_DRAIN_TIMEOUT_MS = 1500;
// backend name -> Promise<boolean> (true = native console events are delivered)
const nativeConsoleSupport = new Map();

function probeNativeConsole(page, backend) {
  if (nativeConsoleSupport.has(backend)) return nativeConsoleSupport.get(backend);
  const probe = (async () => {
    let probePage = null;
    try {
      const browser = typeof page.browser === "function" ? page.browser() : null;
      if (!browser || typeof browser.newPage !== "function") return true;
      // Its own window, like every agent page on a CDP add-on: a tab opened
      // in a target's window would push that target into the background.
      probePage = await browser.newPage({ type: "window" });
      let seen = false;
      probePage.on("console", (msg) => { try { if (msg.text() === CONSOLE_PROBE_TEXT) seen = true; } catch {} });
      await probePage.evaluate((text) => console.debug(text), CONSOLE_PROBE_TEXT);
      const deadline = Date.now() + 1000;
      while (!seen && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      console.log(`[devtools] console events on "${backend}": ${seen ? "native" : "suppressed — using in-page capture"}`);
      return seen;
    } catch (error) {
      // Probe failure is not proof of suppression; keep native behavior.
      console.error(`⚠️  devtools console probe failed on "${backend}": ${String(error?.message || error)}`);
      nativeConsoleSupport.delete(backend);
      return true;
    } finally {
      try { await probePage?.close(); } catch {}
    }
  })();
  nativeConsoleSupport.set(backend, probe);
  return probe;
}

async function installConsoleBufferFallback(manager, state) {
  if (state.adopted || backendKind(manager, state.backend) !== "cdp") return;
  try {
    await state.page.evaluateOnNewDocument(CONSOLE_BUFFER_HOOK);
    state.page.evaluate(CONSOLE_BUFFER_HOOK).catch(() => {});
    state.consoleBufferFallback = true;
    void probeNativeConsole(state.page, state.backend);
  } catch (error) {
    console.error(`⚠️  devtools console fallback install failed on "${state.backend}": ${String(error?.message || error)}`);
  }
}

async function drainConsoleBuffer(state) {
  if (!state?.consoleBufferFallback || !state.page || state.page.isClosed()) return;
  try {
    if (await probeNativeConsole(state.page, state.backend)) return;
    const entries = await Promise.race([
      state.page.evaluate(CONSOLE_BUFFER_DRAIN),
      new Promise((resolve) => setTimeout(() => resolve(null), CONSOLE_DRAIN_TIMEOUT_MS))
    ]);
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      recordConsoleMessage(state, {
        type: String(entry?.type || "log"),
        text: cleanWhitespace(String(entry?.text || "")),
        args: [],
        location: { url: (() => { try { return state.page.url(); } catch { return ""; } })() },
        timestamp: new Date(Number(entry?.ts) || Date.now()).toISOString(),
        capturedBy: "page-hook"
      });
    }
  } catch {
    // Navigation in flight / context gone — the next read drains the new page.
  }
}

function installPageObservers(state) {
  const { page } = state;
  const pendingRequests = new Map();

  page.on("console", safePageListener("console", async (message) => {
    let args = [];
    try {
      const handles = await Promise.all(
        message.args().slice(0, 5).map(async (handle) => {
          try {
            return await handle.jsonValue();
          } catch {
            return handle.toString();
          }
        })
      );
      args = handles;
    } catch {
      args = [];
    }

    recordConsoleMessage(state, {
      type: message.type(),
      text: cleanWhitespace(message.text()),
      args,
      location: message.location(),
      timestamp: new Date().toISOString()
    });
  }));

  page.on("pageerror", safePageListener("pageerror", (error) => {
    recordConsoleMessage(state, {
      type: "pageerror",
      text: truncate(error?.stack || error?.message || String(error), 1000),
      timestamp: new Date().toISOString()
    });
  }));

  page.on("requestfailed", safePageListener("requestfailed", (request) => {
    const failure = request.failure();
    recordConsoleMessage(state, {
      type: "requestfailed",
      text: `${request.method()} ${request.url()}${failure?.errorText ? ` - ${failure.errorText}` : ""}`,
      timestamp: new Date().toISOString()
    });
  }));

  page.on("request", safePageListener("request", (request) => {
    pendingRequests.set(request, {
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType() || "other",
      startedAt: Date.now()
    });
  }));

  page.on("response", safePageListener("response", (response) => {
    const request = response.request();
    const pending = request ? pendingRequests.get(request) : null;
    recordNetworkRequest(state, {
      method: request ? request.method() : "?",
      url: response.url(),
      resourceType: request ? request.resourceType() || "other" : "other",
      status: response.status(),
      ok: response.ok(),
      fromCache: response.fromCache(),
      durationMs: pending ? Date.now() - pending.startedAt : null,
      failed: false,
      startedAt: pending?.startedAt || null
    });
    if (request) pendingRequests.delete(request);
  }));

  page.on("requestfailed", safePageListener("requestfailed", (request) => {
    const pending = pendingRequests.get(request);
    recordNetworkRequest(state, {
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType() || "other",
      status: null,
      ok: false,
      fromCache: false,
      durationMs: pending ? Date.now() - pending.startedAt : null,
      failed: true,
      error: request.failure()?.errorText || "request failed",
      startedAt: pending?.startedAt || null
    });
    pendingRequests.delete(request);
  }));

  page.on("framenavigated", safePageListener("framenavigated", async (frame) => {
    if (frame !== page.mainFrame()) return;
    state.lastActiveAt = new Date().toISOString();
    await refreshTitle(state);
  }));

  page.on("close", safePageListener("close", () => {
    // Only drop the handle if it is still ours: a re-created target with the
    // same id must not be removed by the old page's late close event.
    // Agent targets are tombstoned so later calls say the tab is gone.
    if (registry.get(state.targetId) === state) registry.retire(state.targetId, "page-closed", { closePage: false });
  }));
}

/**
 * @param {object} args  Target.createTarget input.
 * @param {{ allowedMcpBrowsers?: Set<string>|null }} [access]  per-key allow-list.
 */
/** Is `targetId` one of the tabs a connected relay browser currently reports? */
function isKnownBrowserTabId(manager, targetId) {
  try {
    const relays = (typeof manager?._effectiveAddOns === "function" ? manager._effectiveAddOns() : [])
      .filter((b) => b.type === "navigator-cdp");
    return relays.some((b) => (relayServer.getEntry(b.name)?.tabs || []).some((t) => t.targetId === targetId));
  } catch {
    return false;
  }
}

async function createTarget(args = {}, access = {}) {
  const manager = await getBrowserManager();
  assertEnabled(manager);
  const allowedMcpBrowsers = access?.allowedMcpBrowsers instanceof Set ? access.allowedMcpBrowsers : null;

  if (registry.size >= MAX_TARGETS) {
    throw new Error(`Too many open targets. Close a target before creating a new one (max ${MAX_TARGETS}).`);
  }

  const customTargetId = typeof args.targetId === "string" && args.targetId.trim()
    ? args.targetId.trim()
    : null;
  if (customTargetId && registry.live(customTargetId)) {
    throw new Error(`Target ${customTargetId} already exists. Use a different targetId or close the existing one.`);
  }
  if (customTargetId && isKnownBrowserTabId(manager, customTargetId)) {
    // Binding a new agent tab under a real browser tab's id would make every
    // later call on that id drive the wrong tab.
    throw new Error(`Target ${customTargetId} is the id of an open tab in a user browser. Drive it directly (no createTarget needed), or pick a different targetId.`);
  }

  let url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : "about:blank";
  if (url === "about:blank" && args.ref_id !== undefined && args.ref_id !== null && Number(args.ref_id) > 0) {
    const ref = Number(args.ref_id);
    if (!Number.isInteger(ref)) {
      throw new Error(`Invalid input: ref_id must be a positive integer, got ${args.ref_id}`);
    }
    url = resolveRefIdToUrl(ref);
  }
  assertAllowedUrl(url, "url");

  // Lightpanda is single-tab (+ pinned about:blank): only one usable page at a
  // time. If the user explicitly asks for another lightpanda target, proactively
  // close the oldest existing lightpanda target so the next browser.newPage()
  // doesn't hit `TargetAlreadyLoaded`. This keeps the UX sequential without
  // requiring manual close. The BrowserManager fallback (src/browser.js) also
  // handles the error generically by evicting a page at the puppeteer layer.
  const explicitBrowser = typeof args.browser === "string" && args.browser.trim()
    ? String(args.browser).trim().toLowerCase()
    : "";
  // The key must be allowed on the browser BEFORE anything is evicted for it:
  // a key without lightpanda access must not close another caller's target.
  if (explicitBrowser) assertBackendAllowed(explicitBrowser, allowedMcpBrowsers);
  if (explicitBrowser === "lightpanda") {
    // Never evict an adopted target: those are real tabs in a user's browser, and
    // releasing a devtools handle must never close one. Only agent-owned pages
    // this server created are fair game for the single-tab eviction.
    const existing = [...registry.values()]
      .filter((s) => String(s.backend).toLowerCase() === "lightpanda" && !s.adopted && s.page && !s.page.isClosed());
    if (existing.length >= 1) {
      const oldest = existing[0];
      try { await oldest.page.close(); } catch {}
      registry.retire(oldest.targetId, "evicted", { closePage: false });
      console.error(`🔄  lightpanda single-tab eviction: closed previous target ${oldest.targetId} to make room`);
    }
  }

  const viewport = parseViewport(args.viewport);
  const { page, browser: backend, rollbackNotes } = await resolveBrowserParam(
    { browser: typeof args.browser === "string" && args.browser.trim() ? args.browser.trim() : "" },
    manager.config,
    manager,
    { roles: ["devtools", "default"], allowedMcpBrowsers }
  );

  if (viewport) await page.setViewport(viewport);

  const state = {
    targetId: customTargetId || randomBytes(6).toString("hex"),
    backend,
    page,
    consoleMessages: [],
    networkRequests: [],
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    lastTitle: "",
    viewport,
    ownership: targetOwnership(manager, backend),
    sourceUrl: url
  };

  await installConsoleBufferFallback(manager, state);
  installPageObservers(state);
  // Clears any tombstone: a closed targetId is reusable immediately.
  registry.add(state);
  devtoolsCounters.targetsCreated += 1;
  touchTab(backend, state.targetId);

  if (url !== "about:blank") {
    trackNavigation(state, page.goto(url, {
      waitUntil: manager.config.navWaitUntil,
      timeout: opTimeoutMsForOwnership(state.ownership, manager.config)
    })).then(
      () => {
        refreshTitle(state);
        recordNavigation(state, "ok");
      },
      (error) => {
        // A load that never finished stays pending in the browser and blocks
        // every later evaluate on the tab: stop it (plan 88 case 2/8).
        if (isNavigationTimeout(error)) void stopPendingNavigation(state);
        recordConsoleMessage(state, {
          type: "navigationerror",
          text: truncate(error?.message || String(error)),
          timestamp: new Date().toISOString()
        });
        recordNavigation(state, "error", error?.message || String(error));
      }
    );
  }
  return { ...buildTargetSummary(state), url, navigating: url !== "about:blank", ...(rollbackNotes?.length ? { rollbackNotes } : {}) };
}

/**
 * @param {{ browser?: string }} [args]  optional browser-name filter.
 * @param {{ allowedMcpBrowsers?: Set<string>|null }} [access]  a restricted
 *   key only sees targets on browsers it may drive.
 */
async function listTargets(args = {}, access = {}) {
  const manager = await getBrowserManager();
  assertEnabled(manager);
  const results = [];
  const seen = new Set();
  const allowed = access?.allowedMcpBrowsers instanceof Set ? access.allowedMcpBrowsers : null;
  const only = typeof args?.browser === "string" && args.browser.trim() ? args.browser.trim().toLowerCase() : "";
  const visible = (backend) => {
    const name = String(backend || "").toLowerCase();
    return (!allowed || allowed.has(name)) && (!only || name === only);
  };

  // Target.getTargets is a snapshot for an LLM to choose a target. Never make it
  // wait on a page; relay tabs get at most one short, bounded refresh below.
  for (const state of registry.values()) {
    if (!state.page || state.page.isClosed()) continue;
    if (!visible(state.backend)) continue;
    seen.add(state.targetId);
    const busy = longestBusy(state);
    const row = { ...buildTargetSummary(state), origin: state.adopted ? "browser" : "agent", ...(busy ? { busy } : {}) };
    // A relay tab navigator opened under its own id (Target.createTarget
    // targetId) is the same real tab the extension lists under its browser
    // id: list it once, under the id the caller uses (plan 88 B3). The
    // extension's url/title are what the user's browser shows; puppeteer's
    // view lags or freezes when the page's events are lost, so prefer them.
    const rid = realTargetId(state);
    if (rid && backendKind(manager, state.backend) === "relay") {
      seen.add(rid);
      if (rid !== state.targetId) row.realTargetId = rid;
      const found = relayServer.findTab(rid);
      const shown = found?.tab;
      // The extension's list is the truth about what the browser shows, but it
      // is pushed a moment after a change: right after our own navigation,
      // puppeteer's view is the newer one.
      const listAt = relayServer.getEntry(found?.name)?.tabsAt || 0;
      if (shown && listAt >= (state.navigatedAt || 0)) {
        if (shown.url) row.url = shown.url;
        if (typeof shown.title === "string") row.title = shown.title;
      }
    }
    results.push(row);
  }

  // Relay extensions push their tab list on connect and on every tab
  // create/close/navigate, so the cache is normally current. A stale cache
  // (older extension, missed push) gets one bounded refresh, all browsers in
  // parallel and capped well under the tool timeout, so newly opened user tabs
  // are never invisible, yet a slow browser cannot stall the snapshot.
  const relayEntries = manager
    ._effectiveAddOns()
    .filter((b) => b.type === "navigator-cdp" && (b.status === "connected" || relayServer.isPaired(b.name)))
    .filter((b) => visible(b.name));
  const relayTabs = await Promise.all(relayEntries.map((entry) =>
    relayServer.freshTabList(entry.name).catch(() => relayServer.getEntry(entry.name)?.tabs || [])
  ));
  for (const [i, entry] of relayEntries.entries()) {
    const tabs = relayTabs[i] || [];
    // The server keeps the last tab list for a paired-but-disconnected relay
    // so the dashboard can show it. Discovery must not sell those cached rows
    // as drivable: driving them will hang on the extension round-trip. Mark
    // every row one way or the other — the tab's presence alone is not proof
    // the browser is reachable right now.
    const connected = relayServer.isConnected(entry.name);
    // One description per browser, repeated on each of its tabs: it tells the
    // model which of the user's browsers a target belongs to, without a
    // second list_browsers call. Omitted entirely when the browser wrote none.
    const description = (relayServer.getEntry(entry.name)?.description || entry.description || "").trim();
    for (const t of tabs) {
      if (!t || !t.targetId || seen.has(t.targetId)) continue;
      if (t.type && t.type !== "page") continue;
      seen.add(t.targetId);
      results.push({
        targetId: t.targetId,
        backend: entry.name,
        ownership: targetOwnership(manager, entry.name),
        ...(description ? { description } : {}),
        url: t.url || "",
        title: t.title || "",
        viewport: { width: "auto", height: "auto" },
        origin: "browser",
        connected,
        stale: connected ? undefined : "relay browser is offline — this tab is a cached listing and cannot be driven until it reconnects",
        lastActiveAt: null,
        closesInMs: null,
        autoClose: false
      });
    }
  }

  return {
    count: results.length,
    targets: results
  };
}

export { listTargets };

async function closeTarget(args = {}, access = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  const tid = args.targetId.trim();
  const tombstone = registry.tombstone(tid);
  if (tombstone) {
    // Closing an already-closed target is a no-op, not an error.
    return { targetId: tid, closed: true, alreadyClosed: true, reason: tombstone.reason };
  }
  const state = await getTargetState(tid, access);
  if (state.adopted) {
    // Adopted states are handles to a user's existing tab. Releasing ours must
    // never send Target.closeTarget or close the real browser tab.
    registry.forget(state.targetId);
    devtoolsCounters.targetsClosed += 1;
    return { targetId: state.targetId, closed: false, released: true };
  }
  // page.close() on a relay browser waits for the extension round-trip, which
  // can be dropped silently when the extension's socket flaps or a response
  // arrives after the pending command was evicted. Bound the wait so the tool
  // never hangs forever, then release our handle either way.
  //
  // A relay tab gets a *short* grace period, not the op timeout: the whole
  // point is to answer well inside the MCP request ceiling. The extension
  // closes the real tab regardless — we are only waiting for confirmation that
  // page.close() resolves, and the relay's own proactive eviction plus
  // re-attach on next use clean up any residual mapping. Using
  // browserOpTimeoutMs here (25s in Compose) meant the bound equalled the
  // ceiling, so it never actually bounded anything (-32001 first).
  const isUserOwned = targetOwnership(manager, state.backend) === "user";
  const timeoutMs = isUserOwned
    ? RELAY_CLOSE_TIMEOUT_MS
    : Math.max(1000, Number(manager.config.browserOpTimeoutMs) || 60000);
  let timedOut = false;
  let closeError = null;
  let timer = null;
  try {
    await Promise.race([
      state.page.close(),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs);
      })
    ]);
  } catch (error) {
    closeError = String(error?.message || error);
    console.error(`⚠️  closeTarget page.close failed (${state.backend} ${state.targetId}): ${String(error?.message || error)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (timedOut || closeError) {
    return {
      targetId: state.targetId,
      closed: false,
      outcome: "unknown_after_dispatch",
      ...(timedOut ? { timedOut: true } : { error: closeError }),
      retrySafe: false
    };
  }
  registry.retire(state.targetId, "closed", { closePage: false });
  devtoolsCounters.targetsClosed += 1;
  return {
    targetId: state.targetId,
    closed: true,
    ...(timedOut ? { timedOut: true } : {})
  };
}

export async function captureTargetScreenshot(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const cropArgsPresent =
    args.selector !== undefined || args.xpath !== undefined ||
    args.region !== undefined || args.padding !== undefined;
  const crop = cropArgsPresent
    ? parseCropArgs({ selector: args.selector, xpath: args.xpath, region: args.region, padding: args.padding })
    : null;
  const normalizedFormat = "jpeg";
  const normalizedQuality =
    normalizedFormat === "jpeg"
      ? Math.max(1, Math.min(100, Math.floor(Number.isFinite(args.quality) ? args.quality : 75)))
      : undefined;
  const fullPage = crop ? false : args.fullPage === undefined ? true : Boolean(args.fullPage);
  const timeoutMs = stepTimeoutMs(state, manager);

  // The one viewport parser (and size cap) every page tool uses (plan 90 B12).
  const normalizedViewport = parseViewportArg(args.viewport, fullPage);

  const vpLog = normalizedViewport ? `${normalizedViewport.width}x${normalizedViewport.height}` : "default";
  console.error(`📸  target screenshot: targetId=${args.targetId} format=${normalizedFormat} quality=${normalizedQuality ?? "default"} fullPage=${fullPage} viewport=${vpLog} crop=${crop ? crop.form : "no"} timeout=${timeoutMs}ms`);

  let viewportOverride = null;
  if (normalizedViewport) {
    console.error(`📸  target viewport override → ${normalizedViewport.width}x${normalizedViewport.height}`);
    viewportOverride = await ViewportOverride.apply(state.page, normalizedViewport);
  }

  // ---- crop: resolve the element rect / region in the page and clamp to page bounds ----
  let cropState = null;
  if (crop) {
    const dimensions = await state.page.evaluate(() => {
      const docEl = document.documentElement;
      const body = document.body;
      const viewportWidth = window.innerWidth || docEl?.clientWidth || 0;
      const viewportHeight = window.innerHeight || docEl?.clientHeight || 0;
      const fullWidth = Math.max(docEl?.scrollWidth || 0, body?.scrollWidth || 0, viewportWidth);
      const fullHeight = Math.max(docEl?.scrollHeight || 0, body?.scrollHeight || 0, viewportHeight);
      return { viewportWidth, viewportHeight, fullWidth, fullHeight };
    });

    let rect;
    let matched = 1;
    let total = 1;
    if (crop.form === "region") {
      rect = { x: crop.region.x, y: crop.region.y, width: crop.region.width, height: crop.region.height };
    } else {
      const resolved = await state.page.evaluate(resolveCropRectInPage, {
        selector: crop.selector,
        xpath: crop.xpath
      });
      if (!resolved.found) {
        const attempt = crop.form === "selector" ? `selector "${crop.selector}"` : `xpath "${crop.xpath}"`;
        const candidates = resolved.candidates?.length
          ? ` Matches nothing; interactive elements present: ${JSON.stringify(resolved.candidates)}`
          : "";
        throw new Error(
          `Crop target not found: ${attempt} matched nothing on ${await state.page.url()} (${await state.page.title()}).${candidates} Use DOM querySelector/getDocument to discover a selector that exists on the page.`
        );
      }
      rect = resolved.rect;
      matched = resolved.matched;
      total = resolved.total;
    }

    if (!isValidCropRect(rect)) {
      const label = crop.form === "selector" ? `selector "${crop.selector}"` :
        crop.form === "xpath" ? `xpath "${crop.xpath}"` :
        `region ${crop.region.x},${crop.region.y} ${crop.region.width}x${crop.region.height}`;
      throw new Error(`Crop target has zero area: ${label} measured ${rect.width}x${rect.height} — element is collapsed, hidden, or outside the page`);
    }

    const { rect: cropRect, clamped } = expandAndClampRect(rect, crop.padding, dimensions.fullWidth, dimensions.fullHeight);
    const cropLog = crop.form === "region"
      ? `region ${crop.region.x},${crop.region.y} ${crop.region.width}x${crop.region.height}`
      : `${crop.form}=${crop.selector || crop.xpath}`;
    console.error(`📸  target crop: targetId=${args.targetId} form=${crop.form} target=${cropLog} matched=${matched}/${total} rect=${rect.x},${rect.y} ${rect.width}x${rect.height} pad=${crop.padding} final=${cropRect.x},${cropRect.y} ${cropRect.width}x${cropRect.height} clamp=[${clamped.join("; ")}]`);
    cropState = { rect, matched, total, cropRect, clamped };
  }

  await assertCapturable(state, manager);

  let screenshot;
  try {
    // The tab is visible here (assertCapturable refuses a user's background
    // tab rather than pulling it forward); PageCapture primes the raster for
    // beyond-viewport captures on a visible browser (plan 90 E2).
    const capture = new PageCapture(state.page, { headed: targetOwnership(manager, state.backend) === "user", timeoutMs });
    screenshot = await capture.screenshot({
      type: normalizedFormat,
      encoding: "base64",
      fullPage,
      ...(cropState ? {
        clip: cropState.cropRect,
        captureBeyondViewport: true
      } : {}),
      ...(normalizedFormat === "jpeg" && normalizedQuality ? { quality: normalizedQuality } : {})
    });
  } catch (error) {
    console.error(`📸  target screenshot failed: targetId=${args.targetId} error=${String(error?.message || error)}`);
    if (error?.stack) console.error(`📸  stack: ${String(error.stack).slice(0, 500)}`);
    throw error;
  } finally {
    if (viewportOverride) {
      try {
        await viewportOverride.restore();
      } catch (e) {
        console.error(`📸  restore viewport failed: ${String(e?.message || e)}`);
      }
    }
  }

  const [resolvedUrl, pageTitle] = await Promise.all([
    Promise.resolve(state.page.url()),
    state.page.title()
  ]);

  await refreshTitle(state);

  return {
    targetId: state.targetId,
    url: resolvedUrl,
    title: pageTitle,
    format: normalizedFormat,
    contentType: normalizedFormat === "jpeg" ? "image/jpeg" : "image/png",
    sizeBytes: Buffer.byteLength(screenshot, "base64"),
    captureTimestamp: new Date().toISOString(),
    ...(cropState ? {
      crop: {
        form: crop.form,
        target: crop.form === "region"
          ? `region ${crop.region.x},${crop.region.y} ${crop.region.width}x${crop.region.height}`
          : (crop.form === "selector" ? crop.selector : crop.xpath),
        matched: cropState.matched,
        total: cropState.total,
        requestedRect: { x: cropState.rect.x, y: cropState.rect.y, width: cropState.rect.width, height: cropState.rect.height },
        padding: crop.padding,
        rect: cropState.cropRect,
        clamped: cropState.clamped
      }
    } : {}),
    screenshotBase64: screenshot,
    ...(crop ? { quality: normalizedQuality } : {})
  };
  }, { mutating: args.viewport !== undefined && args.viewport !== null, operation: "Target screenshot", ctx });
}

async function navigatePage(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  assertString(args.url, "url");
  assertAllowedUrl(args.url, "url");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  const tid = args.targetId.trim();
  if (!registry.live(tid)) {
    // Not a live handle. A closed (tombstoned) id is simply re-created. Any
    // other id may still be one of the user's open tabs, so try to adopt it
    // first and create a new target only when no browser has that tab.
    let exists = !registry.tombstone(tid);
    if (exists) {
      try {
        await getTargetState(tid, ctx);
      } catch (error) {
        // Only a typed "does not exist anywhere" may create a new tab under
        // this id. An adoption failure (TargetAdoptionError) means the id may
        // be a real tab in the user's browser — re-binding it to a new tab
        // would hijack every later call on that id.
        if (!isTargetNotFound(error)) throw error;
        exists = false;
      }
    }
    if (!exists) {
      const created = await createTarget({ targetId: tid, url: args.url.trim() }, ctx);
      return { ...created, created: true };
    }
  }
  return withStaleRetry(args.targetId, async (liveState) => {
    await drainConsoleBuffer(liveState);
    await navigateWithDeadline(liveState, manager, ctx, "Page.navigate", (timeout) => liveState.page.goto(args.url.trim(), {
      waitUntil: manager.config.navWaitUntil,
      timeout
    }));
    await refreshTitle(liveState);
    recordNavigation(liveState, "ok");
    return { ...buildTargetSummary(liveState), created: false };
  }, { mutating: true, operation: "Page.navigate", ctx });
}

async function reloadPage(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  await drainConsoleBuffer(state);
  const ignoreCache = Boolean(args.ignoreCache);
  let cacheToggled = false;

  if (ignoreCache) {
    try {
      await state.page.setCacheEnabled(false);
      cacheToggled = true;
    } catch {
      // Some browser backends do not implement Network.setCacheDisabled.
    }
  }

  try {
    await navigateWithDeadline(state, manager, ctx, "Page.reload", (timeout) => state.page.reload({
      waitUntil: manager.config.navWaitUntil,
      timeout
    }));
  } finally {
    if (cacheToggled) {
      try {
        await state.page.setCacheEnabled(true);
      } catch {
        // Best-effort cache restoration after a supported hard refresh.
      }
    }
  }

  await refreshTitle(state);
  recordNavigation(state, "ok");
  return { ...buildTargetSummary(state), reloaded: true, ignoreCache: cacheToggled };

  }, { mutating: true, operation: "Page.reload", ctx });}

async function goHistory(args = {}, direction, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const before = state.page.url();
  let response;
  try {
    response = await navigateWithDeadline(state, manager, ctx, direction === "forward" ? "Page.goForward" : "Page.goBack", (timeout) => {
      const options = { waitUntil: manager.config.navWaitUntil, timeout };
      return direction === "forward" ? state.page.goForward(options) : state.page.goBack(options);
    });
  } catch (error) {
    // Puppeteer throws before sending anything when the history has no entry
    // in that direction — the documented answer is navigated: false.
    if (!/History entry to navigate to not found/i.test(String(error?.message || error))) throw error;
    return { ...buildTargetSummary(state), direction, navigated: false, note: `No ${direction} history entry; the page did not change.` };
  }
  await refreshTitle(state);
  recordNavigation(state, "ok");
  const navigated = Boolean(response) || state.page.url() !== before;
  return { ...buildTargetSummary(state), direction, navigated };

  }, { mutating: true, operation: "Page.goHistory", ctx });}

const MODIFIER_ALIASES = {
  shift: "Shift",
  control: "Control", ctrl: "Control",
  alt: "Alt", option: "Alt", opt: "Alt",
  meta: "Meta", cmd: "Meta", command: "Meta", super: "Meta", win: "Meta"
};
const VALID_MODIFIERS_TEXT = "Shift, Control (alias Ctrl), Alt (alias Option), Meta (alias Cmd, Command)";

/** Canonical puppeteer modifier names for `list`, or a readable error. */
function normalizeModifiers(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error(`Invalid input: modifiers must be an array of names. Valid modifiers: ${VALID_MODIFIERS_TEXT}.`);
  const out = [];
  for (const raw of list) {
    const name = MODIFIER_ALIASES[String(raw ?? "").trim().toLowerCase()];
    if (!name) throw new Error(`Invalid input: unknown modifier "${raw}". Valid modifiers: ${VALID_MODIFIERS_TEXT}.`);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

async function dispatchKeyEvent(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  assertString(args.key, "key");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  // Validate every modifier before any key goes down, so a bad name can never
  // leave an earlier modifier held for the rest of the session.
  const modifiers = normalizeModifiers(args.modifiers);
  return withStaleRetry(args.targetId, async (state) => {
  const held = [];
  try {
    for (const modifier of modifiers) {
      await state.page.keyboard.down(modifier);
      held.push(modifier);
    }
    await state.page.keyboard.press(args.key, args.text ? { text: String(args.text) } : {});
  } finally {
    // Release exactly what went down, in reverse order.
    for (const modifier of held.reverse()) await state.page.keyboard.up(modifier).catch(() => {});
  }

  await new Promise((resolve) => setTimeout(resolve, manager.config.humanTypingDelay || 0));
  return { ...buildTargetSummary(state), pressed: args.key, modifiers };

  }, { mutating: true, operation: "Input.dispatchKeyEvent", ctx });}

/**
 * The live handle behind a buffer read (console, network), without adopting
 * or touching the page. Reading a buffer is interaction, so it resets the
 * inactivity clock. A closed id reports why it closed; an unobserved id
 * returns null (nothing buffered yet).
 */
function observedTarget(targetId, ctx = {}) {
  const state = registry.live(targetId);
  if (state) {
    assertBackendAllowed(state.backend, ctx?.allowedMcpBrowsers instanceof Set ? ctx.allowedMcpBrowsers : null);
    registry.touch(state);
    return state;
  }
  const tombstone = registry.tombstone(targetId);
  if (tombstone) throw closedTargetError(targetId, tombstone);
  return null;
}

async function getNetworkRequests(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  const tid = String(args.targetId || "").trim();

  // Pure in-memory buffer read — never block on the target or the relay. The
  // buffer is only populated while a devtools handle is attached, so an
  // un-observed target has nothing to show yet (the same "0 buffered" answer)
  // without paying for an adoption round-trip that can hang.
  const state = observedTarget(tid, ctx);
  if (!state) {
    return {
      targetId: tid,
      url: "",
      total: 0,
      shown: 0,
      failed: 0,
      observed: false,
      requests: [],
      note: `No request buffer for target ${tid}. The buffer fills while the tab is observed — run a devtools call that drives this target first, or create one with Target.createTarget.`
    };
  }
  const limit = Math.min(Math.max(1, Math.floor(Number(args.limit)) || 25), MAX_NETWORK_REQUESTS);
  const filter = typeof args.filter === "string" && args.filter.trim()
    ? args.filter.trim().toLowerCase()
    : null;
  const failedOnly = Boolean(args.failedOnly);
  const statusFilter = Number.isFinite(Number(args.status)) ? Number(args.status) : null;

  let entries = state.networkRequests;
  if (failedOnly) entries = entries.filter((entry) => entry.failed);
  if (filter) entries = entries.filter((entry) => entry.url.toLowerCase().includes(filter));
  if (statusFilter !== null) entries = entries.filter((entry) => entry.status === statusFilter);

  return {
    targetId: state.targetId,
    url: state.page.url(),
    total: state.networkRequests.length,
    shown: Math.min(entries.length, limit),
    failed: entries.filter((entry) => entry.failed).length,
    observed: true,
    requests: entries.slice(-limit).reverse().map((entry) => ({ ...entry, url: truncateLongUrl(entry.url) }))
  };
}

export function truncateLongUrl(url, max = 300) {
  if (typeof url !== "string" || url.length <= max) return url;
  const headLen = url.startsWith("data:") ? 60 : 120;
  return `${url.slice(0, headLen)}…<${url.length} chars>`;
}

/**
 * Run `fn(arg)` in the page's main world and return its (serializable) value,
 * rejecting with EvaluationStepTimeout when it runs longer than `timeoutMs`.
 *
 * Every backend sends the script as one raw Runtime.evaluate carrying V8's
 * own `timeout`, so V8 stops a synchronous run (a busy loop) at the deadline
 * and the tab is free at once. This matters most on relay browsers, where the
 * extension refuses Runtime.terminateExecution ("not allowed for untrusted
 * clients", plan 88 case 6), but one path everywhere also lets every backend
 * tell the two timeouts apart: V8 stopped the script (`stopped`), or only the
 * returned promise never settled (`unsettled`, nothing is running). A thrown
 * error comes back as the expression's own message, without evaluator frames.
 */
async function runInPage(state, manager, fn, arg, timeoutMs) {
  const relay = backendKind(manager, state.backend) === "relay";
  const startedAt = Date.now();
  const resp = await withDeadline(sendWindowCommand(state, "Runtime.evaluate", {
    expression: `(${fn.toString()})(${JSON.stringify(arg)})`,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
    timeout: timeoutMs
  // The relay carries its own per-command deadline; a puppeteer session gets
  // only the one below, so an overdue reply always reads as `unsettled`.
  }, relay ? { realTargetId: realTargetId(state), timeoutMs: timeoutMs + CANCEL_COMMAND_TIMEOUT_MS } : {}), timeoutMs + CANCEL_COMMAND_TIMEOUT_MS,
  // V8 stops any synchronous run at `timeout`, so still waiting past it means
  // only the returned promise has not settled: nothing is blocking the page.
  () => new EvaluationStepTimeout({ unsettled: true })).catch((error) => {
    // Chrome reports V8's `timeout` either as an exception ("Execution was
    // terminated", handled below) or as a protocol "Internal error" that
    // arrives at the deadline (bare through chrome.debugger, prefixed with
    // "Protocol error (Runtime.evaluate): " by puppeteer). Both mean the
    // script was stopped and the tab is free.
    const message = String(error?.message || "");
    if (/Execution was terminated/i.test(message) || (/(^|: )Internal error$/i.test(message.trim()) && Date.now() - startedAt >= timeoutMs * 0.9)) {
      throw new EvaluationStepTimeout({ stopped: true });
    }
    throw error;
  });
  const details = resp?.exceptionDetails;
  if (details) {
    const description = String(details.exception?.description || details.exception?.value || details.text || "evaluation failed");
    // V8's own deadline (the `timeout` above) reports as a terminated execution.
    if (/Execution was terminated/i.test(description) || /Execution was terminated/i.test(String(details.text || ""))) {
      throw new EvaluationStepTimeout({ stopped: true });
    }
    const message = description.split(/\n\s+at /)[0].replace(/^[A-Za-z]*Error: /, "");
    const err = new Error(message);
    err.name = "EvalError";
    throw err;
  }
  return resp?.result?.value;
}

/**
 * The in-page half of Runtime.evaluate: evaluate the caller's expression
 * (falling back to an async wrapper for statements with `await`), await a
 * returned promise, and serialize the value (DOM nodes described, Maps/Sets,
 * depth/entry caps). Runs in the page, so it must stay self-contained.
 */
const EVALUATE_IN_PAGE = async (expression) => {
    function cleanWhitespaceInner(value) {
      return String(value || "").replace(/\s+/g, " ").trim();
    }

    function cssPath(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE && parts.length < 8) {
        let segment = node.tagName.toLowerCase();
        if (node.id) {
          segment += `#${CSS.escape(node.id)}`;
          parts.unshift(segment);
          break;
        }
        const siblings = node.parentElement
          ? Array.from(node.parentElement.children).filter((child) => child.tagName === node.tagName)
          : [];
        if (siblings.length > 1) {
          const index = siblings.indexOf(node);
          segment += `:nth-of-type(${index + 1})`;
        }
        parts.unshift(segment);
        node = node.parentElement;
      }
      return parts.join(" > ");
    }

    function xpathFor(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        let index = 1;
        let sibling = node.previousElementSibling;
        while (sibling) {
          if (sibling.tagName === node.tagName) index += 1;
          sibling = sibling.previousElementSibling;
        }
        parts.unshift(`${node.tagName.toLowerCase()}[${index}]`);
        node = node.parentElement;
      }
      return `/${parts.join("/")}`;
    }

    function truncateText(value, maxChars) {
      const text = String(value || "");
      if (text.length <= maxChars) return text;
      return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
    }

    function elementAttributes(element) {
      const attrs = {};
      for (const attr of Array.from(element.attributes)) attrs[attr.name] = attr.value;
      return attrs;
    }

    function describeElement(element) {
      const rect = element.getBoundingClientRect();
      return {
        tagName: element.tagName.toLowerCase(),
        text: truncateText(cleanWhitespaceInner(element.innerText || element.textContent || ""), 500),
        value: "value" in element ? String(element.value || "") : "",
        selector: cssPath(element),
        xpath: xpathFor(element),
        attributes: elementAttributes(element),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      };
    }

    // JSON-safe snapshot of an arbitrary page value. Cycles are detected with
    // an ANCESTOR stack (a value repeated on the current path is "[Circular]";
    // the same object shared by two siblings is serialized both times), and
    // every container — arrays, Maps, Sets, objects — honors the same depth
    // and entry caps.
    const MAX_ENTRIES = 25;
    const MAX_DEPTH = 4;
    function serialize(value, depth = 0, ancestors = new Set()) {
      if (value === null || value === undefined) return value;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "symbol") return value.toString();
      if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`;
      if (value instanceof Date) return value.toISOString();
      if (value instanceof Error) {
        return {
          name: value.name,
          message: value.message,
          stack: String(value.stack || "").slice(0, 2000)
        };
      }
      if (value instanceof Element) return describeElement(value);
      if (typeof Node !== "undefined" && value instanceof Node) {
        return `[${value.nodeName}${value.nodeType === Node.TEXT_NODE ? ` ${JSON.stringify(truncateText(value.nodeValue, 200))}` : ""}]`;
      }
      if (typeof value !== "object") return String(value);
      if (ancestors.has(value)) return "[Circular]";
      if (depth >= MAX_DEPTH) return "[MaxDepth]";
      ancestors.add(value);
      try {
        const list = (items, total) => {
          const out = [];
          let count = 0;
          for (const item of items) {
            if (count >= MAX_ENTRIES) break;
            out.push(serialize(item, depth + 1, ancestors));
            count += 1;
          }
          if (total > MAX_ENTRIES) out.push(`[+${total - MAX_ENTRIES} more]`);
          return out;
        };
        if (value instanceof Map) {
          return { "[Map]": list(value.entries(), value.size), size: value.size };
        }
        if (value instanceof Set) {
          return { "[Set]": list(value.values(), value.size), size: value.size };
        }
        if (Array.isArray(value) || value instanceof NodeList || value instanceof HTMLCollection) {
          return list(Array.from(value), value.length);
        }
        const out = {};
        const keys = Object.keys(value);
        for (const key of keys.slice(0, MAX_ENTRIES)) {
          out[key] = serialize(value[key], depth + 1, ancestors);
        }
        if (keys.length > MAX_ENTRIES) out["[+more keys]"] = keys.length - MAX_ENTRIES;
        return out;
      } finally {
        ancestors.delete(value);
      }
    }

    function withEvalContext(error, expression) {
      const preview = expression.length > 160 ? `${expression.slice(0, 157)}...` : expression;
      if (error instanceof Error) {
        error.message = `${error.message}  [evaluated: ${preview}]`;
        return error;
      }
      const wrapped = new Error(`${String(error)}  [evaluated: ${preview}]`);
      wrapped.name = "EvalError";
      return wrapped;
    }

    let raw;
    try {
      raw = globalThis.eval(expression);
    } catch (evalError) {
      if (evalError instanceof SyntaxError) {
        try {
          raw = await new Function('return (async () => (' + expression + '))()')();
        } catch (asyncError) {
          throw withEvalContext(asyncError, expression);
        }
      } else {
        throw withEvalContext(evalError, expression);
      }
    }
    let awaited;
    try {
      awaited = raw && typeof raw.then === "function" ? await raw : raw;
    } catch (promiseError) {
      throw withEvalContext(promiseError, expression);
    }
    try {
      return serialize(awaited);
    } catch (serializeError) {
      throw withEvalContext(serializeError, expression);
    }
};

async function evaluateRuntime(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  assertString(args.expression, "expression");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  // User JS is a write: it can click, store, submit or navigate. It runs once
  // per call (never re-dispatched) and one at a time per target.
  return withStaleRetry(args.targetId, async (state) => {
  const timeoutMs = stepBudgetMs(state, manager, ctx);
  const evalStep = "running the expression in the page";
  enterStep(ctx, evalStep, {
    run: () => stopRunningScript(state),
    detail: "The expression is being stopped (Runtime.terminateExecution) so the tab stays usable; anything it did before that has already happened, and its return value is lost."
  });
  let result;
  try {
    result = await runInPage(state, manager, EVALUATE_IN_PAGE, args.expression, timeoutMs);
  } catch (error) {
    if (error instanceof EvaluationStepTimeout || RELAY_BROWSER_TIMEOUT_RE.test(String(error?.message || ""))) {
      // Stop the script: a busy loop or a never-settling promise would
      // otherwise keep the tab busy for every later call (plan 88 B2).
      const preview = args.expression.length > 160 ? `${args.expression.slice(0, 157)}...` : args.expression;
      let outcome;
      if (error.unsettled && connectionLost(state)) {
        outcome = `The connection to ${state.backend} dropped while waiting, so the result is lost; the next call on this tab re-attaches to it.`;
      } else if (error.unsettled && await relayTabIsHidden(state, manager)) {
        outcome = `The promise it returned never settled, and ${state.targetId} is a background tab in ${state.backend} (the user's real browser): the browser freezes background tabs, so timers, fetches and other async work in it do not run. ` +
          "Nothing is left running that blocks the tab; its return value is lost. Run Target.activateTarget on it first, then evaluate again. Synchronous expressions work without that.";
      } else if (error.unsettled) {
        outcome = "The promise it returned never settled, so the call stopped waiting. Nothing is left running that blocks the tab; its return value is lost.";
      } else {
        enterStep(ctx, "stopping the expression");
        const stopped = error.stopped || await stopRunningScript(state);
        outcome = stopped
          ? "The expression was stopped at its deadline, so the tab is usable now. Anything it did before it was stopped has already happened; its return value is lost."
          : "Stopping the expression failed, so it may still be running in the page and later calls on this tab may wait for it.";
      }
      const timeout = new DevtoolsOperationTimeoutError({
        operation: "Runtime.evaluate",
        targetId: state.targetId,
        backend: state.backend,
        timeoutMs,
        step: evalStep,
        detail: `${outcome}  [evaluated: ${preview}]`
      });
      throw timeout;
    }
    if (!isNavigationContextError(error)) throw error;
    // The expression (or something it started) navigated the page, which
    // destroyed the context it ran in. Its effects up to that point stand and
    // its return value is gone. Report where the page went; never re-run it.
    // "Inspected target navigated or closed" also covers a closed tab — say
    // so instead of reporting a navigation to the stale URL (plan 88 B4).
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (targetIsGone(state, manager)) throw targetClosedDuringError(state, "Runtime.evaluate");
    await refreshTitle(state).catch(() => {});
    return {
      targetId: state.targetId,
      navigated: true,
      url: state.page.url(),
      title: state.lastTitle,
      result: null,
      note: "The page navigated while the expression ran (or just before it started), so its JavaScript context was destroyed and its return value is lost. " +
        "It was NOT re-run. Split such work into separate calls: run the action, then navigate/reload or wait, then evaluate again to read the new page."
    };
  }

  return {
    targetId: state.targetId,
    result
  };

  }, { mutating: true, operation: "Runtime.evaluate", ctx });}

async function getConsoleMessages(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  const tid = String(args.targetId || "").trim();

  // Pure in-memory buffer read — never block on the target or the relay.
  const state = observedTarget(tid, ctx);
  if (!state) {
    return {
      targetId: tid,
      count: 0,
      observed: false,
      messages: [],
      note: `No console buffer for target ${tid}. The buffer fills while the tab is observed — run a devtools call that drives this target first, or create one with Target.createTarget.`
    };
  }
  await drainConsoleBuffer(state);
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 30));
  return {
    targetId: state.targetId,
    count: state.consoleMessages.length,
    observed: true,
    messages: state.consoleMessages.slice(-limit)
  };
}

async function getDocument(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const limit = Math.max(1, Math.min(MAX_QUERY_RESULTS, Number(args.limit) || 15));
  const timeoutMs = stepTimeoutMs(state, manager);
  const result = await Promise.race([
    state.page.evaluate((limitValue) => {
    function cleanWhitespaceInner(value) {
      return String(value || "").replace(/\s+/g, " ").trim();
    }

    function cssPath(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE && parts.length < 8) {
        let segment = node.tagName.toLowerCase();
        if (node.id) {
          segment += `#${CSS.escape(node.id)}`;
          parts.unshift(segment);
          break;
        }
        const siblings = node.parentElement
          ? Array.from(node.parentElement.children).filter((child) => child.tagName === node.tagName)
          : [];
        if (siblings.length > 1) {
          const index = siblings.indexOf(node);
          segment += `:nth-of-type(${index + 1})`;
        }
        parts.unshift(segment);
        node = node.parentElement;
      }
      return parts.join(" > ");
    }

    function xpathFor(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        let index = 1;
        let sibling = node.previousElementSibling;
        while (sibling) {
          if (sibling.tagName === node.tagName) index += 1;
          sibling = sibling.previousElementSibling;
        }
        parts.unshift(`${node.tagName.toLowerCase()}[${index}]`);
        node = node.parentElement;
      }
      return `/${parts.join("/")}`;
    }

    function visible(element) {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    }

    function truncateText(value, maxChars) {
      const text = String(value || "");
      if (text.length <= maxChars) return text;
      return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
    }

    function elementAttributes(element) {
      const attrs = {};
      for (const attr of Array.from(element.attributes)) attrs[attr.name] = attr.value;
      return attrs;
    }

    function describe(element) {
      const rect = element.getBoundingClientRect();
      return {
        tagName: element.tagName.toLowerCase(),
        role: element.getAttribute("role") || "",
        text: truncateText(cleanWhitespaceInner(element.innerText || element.textContent || ""), 300),
        selector: cssPath(element),
        xpath: xpathFor(element),
        attributes: elementAttributes(element),
        value: "value" in element ? String(element.value || "") : "",
        visible: visible(element),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      };
    }

    const selectors = [
      "main",
      "article",
      "h1",
      "h2",
      "button",
      "a[href]",
      "input",
      "textarea",
      "select",
      // Rich-text editors are fields too: Input.insertText types into them
      // (plan 90 E5 — they were missing from the snapshot).
      "[contenteditable]:not([contenteditable='false'])",
      "[role='textbox']",
      "[role='button']",
      "[role='link']",
      "[data-testid]"
    ];

    const nodes = [];
    const seen = new Set();
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        const key = cssPath(element);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        nodes.push(describe(element));
        if (nodes.length >= limitValue) break;
      }
      if (nodes.length >= limitValue) break;
    }

    return {
      title: document.title || "",
      url: location.href,
      readyState: document.readyState,
      elements: nodes
    };
  }, limit),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`getDocument timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);

  return {
    targetId: state.targetId,
    ...result
  };

  }, { operation: "DOM.getDocument", ctx });}

/**
 * The one "selector matched nothing" error every element tool throws: names
 * the tool, the locator, the page it looked at, and (when the in-page probe
 * collected them) candidate elements that do exist.
 */
function elementNotFoundError(tool, args, result, state, candidateLabel = "interactive elements") {
  const attempted = result?.attempted || (args.selector ? `selector=${args.selector}` : `xpath=${args.xpath}`);
  const hint = result?.candidates?.length
    ? ` Matches nothing; ${candidateLabel} present: ${JSON.stringify(result.candidates)}`
    : "";
  return new Error(
    `Could not resolve element for ${tool} — ${attempted} matched nothing on ${result?.url || state.page.url()} (${result?.title || "no title"}).${hint} ` +
    `Use DOM.getDocument first to find a selector that exists on the current page.`
  );
}

async function querySelector(args = {}, multiple = false, ctx = {}) {
  assertString(args.targetId, "targetId");
  if (!args.selector && !args.xpath) {
    throw new Error("Invalid input: provide selector or xpath");
  }

  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const limit = Math.max(1, Math.min(MAX_QUERY_RESULTS, Number(args.limit) || 10));
  const timeoutMs = stepTimeoutMs(state, manager);
  const rawSelector = typeof args.selector === "string" ? args.selector : "";
  const selector = rawSelector ? cleanCssSelector(rawSelector) : "";
  if (rawSelector && !selector) {
    throw new Error(
      `Invalid selector "${rawSelector}": only Playwright pseudo-classes (:has-text, :text, :visible, :hidden) were found, which the browser does not understand. ` +
      `Use a standard CSS selector (tag, .class, #id, [attribute]) or Runtime.evaluate for complex matching.`
    );
  }
  const result = await Promise.race([
    state.page.evaluate(({ selector, xpath, multiple: wantsMany, limit: limitValue }) => {
    function cleanWhitespaceInner(value) {
      return String(value || "").replace(/\s+/g, " ").trim();
    }

    function cssPath(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE && parts.length < 8) {
        let segment = node.tagName.toLowerCase();
        if (node.id) {
          segment += `#${CSS.escape(node.id)}`;
          parts.unshift(segment);
          break;
        }
        const siblings = node.parentElement
          ? Array.from(node.parentElement.children).filter((child) => child.tagName === node.tagName)
          : [];
        if (siblings.length > 1) {
          const index = siblings.indexOf(node);
          segment += `:nth-of-type(${index + 1})`;
        }
        parts.unshift(segment);
        node = node.parentElement;
      }
      return parts.join(" > ");
    }

    function xpathFor(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        let index = 1;
        let sibling = node.previousElementSibling;
        while (sibling) {
          if (sibling.tagName === node.tagName) index += 1;
          sibling = sibling.previousElementSibling;
        }
        parts.unshift(`${node.tagName.toLowerCase()}[${index}]`);
        node = node.parentElement;
      }
      return `/${parts.join("/")}`;
    }

    function visible(element) {
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    }

    function truncateText(value, maxChars) {
      const text = String(value || "");
      if (text.length <= maxChars) return text;
      return `${text.slice(0, Math.max(0, maxChars - 3))}...`;
    }

    function elementAttributes(element) {
      const attrs = {};
      for (const attr of Array.from(element.attributes)) attrs[attr.name] = attr.value;
      return attrs;
    }

    function describe(element) {
      const rect = element.getBoundingClientRect();
      return {
        tagName: element.tagName.toLowerCase(),
        text: truncateText(cleanWhitespaceInner(element.innerText || element.textContent || ""), 300),
        selector: cssPath(element),
        xpath: xpathFor(element),
        visible: visible(element),
        attributes: elementAttributes(element),
        value: "value" in element ? String(element.value || "") : "",
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      };
    }

    function nodesFromXpath(expression) {
      const results = [];
      const snapshot = document.evaluate(expression, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let index = 0; index < snapshot.snapshotLength; index += 1) {
        const node = snapshot.snapshotItem(index);
        if (node instanceof Element) results.push(node);
      }
      return results;
    }

    const nodes = selector
      ? Array.from(document.querySelectorAll(selector))
      : nodesFromXpath(xpath);
    const described = nodes.slice(0, limitValue).map((node) => describe(node));
    if (wantsMany || described.length) return { found: true, elements: described };
    return {
      found: false,
      url: location.href,
      title: document.title,
      attempted: selector ? `selector=${selector}` : `xpath=${xpath}`,
      candidates: Array.from(document.querySelectorAll("input, textarea, select, button, a[href], [role='button'], [role='link']"))
        .slice(0, 10)
        .map((el) => ({ tag: el.tagName.toLowerCase(), attrs: elementAttributes(el) }))
    };
  }, {
    selector,
    xpath: args.xpath || "",
    multiple,
    limit
  }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`querySelector timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);

  // querySelectorAll answers "how many?" — zero is a valid answer. A single
  // querySelector promises an element, so no match is an error with candidates.
  if (!result?.found) throw elementNotFoundError("DOM.querySelector", args, result, state);
  return {
    targetId: state.targetId,
    ...(multiple ? { count: result.elements.length, elements: result.elements } : { element: result.elements[0] })
  };

  }, { operation: multiple ? "DOM.querySelectorAll" : "DOM.querySelector", ctx });}

async function getOuterHtml(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const maxChars = parseMaxChars(args.maxChars, DEFAULT_HTML_LIMIT);
  const timeoutMs = stepTimeoutMs(state, manager);
  const result = await Promise.race([
    state.page.evaluate(({ selector, xpath, maxChars: limit }) => {
    function cssPath(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE && parts.length < 8) {
        let segment = node.tagName.toLowerCase();
        if (node.id) {
          segment += `#${CSS.escape(node.id)}`;
          parts.unshift(segment);
          break;
        }
        const siblings = node.parentElement
          ? Array.from(node.parentElement.children).filter((child) => child.tagName === node.tagName)
          : [];
        if (siblings.length > 1) {
          const index = siblings.indexOf(node);
          segment += `:nth-of-type(${index + 1})`;
        }
        parts.unshift(segment);
        node = node.parentElement;
      }
      return parts.join(" > ");
    }

    function xpathFor(element) {
      if (!(element instanceof Element)) return null;
      const parts = [];
      let node = element;
      while (node && node.nodeType === Node.ELEMENT_NODE) {
        let index = 1;
        let sibling = node.previousElementSibling;
        while (sibling) {
          if (sibling.tagName === node.tagName) index += 1;
          sibling = sibling.previousElementSibling;
        }
        parts.unshift(`${node.tagName.toLowerCase()}[${index}]`);
        node = node.parentElement;
      }
      return `/${parts.join("/")}`;
    }

    function firstXpath(expression) {
      const node = document.evaluate(expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      return node instanceof Element ? node : null;
    }

    const smartRoot = document.querySelector("main, article, [role='main'], #content, .content") || document.documentElement;
    const element = selector
      ? document.querySelector(selector)
      : xpath
        ? firstXpath(xpath)
        : smartRoot;

    if (!(element instanceof Element)) {
      return {
        found: false,
        url: location.href,
        title: document.title,
        attempted: selector ? `selector=${selector}` : xpath ? `xpath=${xpath}` : "auto"
      };
    }

    const html = element.outerHTML || "";
    return {
      found: true,
      selector: cssPath(element),
      xpath: xpathFor(element),
      tagName: element.tagName.toLowerCase(),
      truncated: html.length > limit,
      html: html.length > limit ? `${html.slice(0, Math.max(0, limit - 3))}...` : html
    };
  }, {
    selector: args.selector || "",
    xpath: args.xpath || "",
    maxChars
  }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`getOuterHTML timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);

  if (!result || result.found === false) throw elementNotFoundError("DOM.getOuterHTML", args, result, state);

  return {
    targetId: state.targetId,
    ...result
  };

  }, { operation: "DOM.getOuterHTML", ctx });}

async function getCompactHtml(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const maxChars = parseMaxChars(args.maxChars, DEFAULT_HTML_LIMIT);
  const timeoutMs = stepTimeoutMs(state, manager);
  const result = await Promise.race([
    state.page.evaluate(({ selector, xpath, maxChars: limit }) => {
      const KEEP_ATTRS = new Set([
        "href", "src", "alt", "title", "name", "type", "value", "role", "placeholder",
        "for", "target", "rel", "checked", "selected", "disabled", "readonly",
        "contenteditable", "width", "height", "colspan", "rowspan", "headers", "scope"
      ]);
      const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
      const NOISE_TAGS = new Set(["script", "style", "noscript", "template", "link", "meta", "iframe", "object", "embed", "canvas", "svg", "video", "audio"]);
      const PRESERVE_WS = new Set(["pre", "code", "textarea"]);

      function cssPath(element) {
        if (!(element instanceof Element)) return null;
        const parts = [];
        let node = element;
        while (node && node.nodeType === Node.ELEMENT_NODE && parts.length < 8) {
          let segment = node.tagName.toLowerCase();
          if (node.id) {
            segment += `#${CSS.escape(node.id)}`;
            parts.unshift(segment);
            break;
          }
          const siblings = node.parentElement
            ? Array.from(node.parentElement.children).filter((child) => child.tagName === node.tagName)
            : [];
          if (siblings.length > 1) {
            const index = siblings.indexOf(node);
            segment += `:nth-of-type(${index + 1})`;
          }
          parts.unshift(segment);
          node = node.parentElement;
        }
        return parts.join(" > ");
      }

      function xpathFor(element) {
        if (!(element instanceof Element)) return null;
        const parts = [];
        let node = element;
        while (node && node.nodeType === Node.ELEMENT_NODE) {
          let index = 1;
          let sibling = node.previousElementSibling;
          while (sibling) {
            if (sibling.tagName === node.tagName) index += 1;
            sibling = sibling.previousElementSibling;
          }
          parts.unshift(`${node.tagName.toLowerCase()}[${index}]`);
          node = node.parentElement;
        }
        return `/${parts.join("/")}`;
      }

      function firstXpath(expression) {
        const node = document.evaluate(expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        return node instanceof Element ? node : null;
      }

      function isNoiseAttr(name) {
        const low = name.toLowerCase();
        if (low === "id" || low === "class") return false;
        if (low === "style" || low.startsWith("on")) return true;
        if (low.startsWith("data-") || low.startsWith("aria-")) return false;
        return !KEEP_ATTRS.has(low);
      }

      function compact(node) {
        const root = node.cloneNode(true);
        const doomed = Array.from(root.querySelectorAll(Array.from(NOISE_TAGS).join(",")));
        const head = root.querySelector("head");
        if (head) doomed.push(head);
        doomed.forEach((el) => el.remove());

        const comments = [];
        const commentWalker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
        while (commentWalker.nextNode()) comments.push(commentWalker.currentNode);
        comments.forEach((c) => c.remove());

        const textNodes = [];
        const textWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (textWalker.nextNode()) textNodes.push(textWalker.currentNode);
        for (const textNode of textNodes) {
          const parentTag = textNode.parentElement ? textNode.parentElement.tagName.toLowerCase() : "";
          if (PRESERVE_WS.has(parentTag)) continue;
          if (!textNode.nodeValue.trim()) {
            textNode.remove();
            continue;
          }
          textNode.nodeValue = textNode.nodeValue.replace(/\s+/g, " ").trim();
        }

        let pass = 0;
        while (pass++ < 10) {
          let removed = false;
          for (const el of Array.from(root.querySelectorAll("*"))) {
            if (VOID_TAGS.has(el.tagName.toLowerCase())) continue;
            if (el.id) continue;
            if (el.children.length === 0 && !el.textContent.trim()) {
              el.remove();
              removed = true;
            }
          }
          if (!removed) break;
        }

        const all = [root, ...root.querySelectorAll("*")];
        for (const el of all) {
          for (const attr of Array.from(el.attributes)) {
            if (isNoiseAttr(attr.name)) el.removeAttribute(attr.name);
          }
          const cls = el.getAttribute("class");
          if (cls && cls.length > 120) el.setAttribute("class", cls.slice(0, 120));
        }

        return root;
      }

      const smartRoot = document.querySelector("main, article, [role='main'], #content, .content") || document.documentElement;
      const element = selector
        ? document.querySelector(selector)
        : xpath
          ? firstXpath(xpath)
          : smartRoot;

      if (!(element instanceof Element)) {
        return {
          found: false,
          url: location.href,
          title: document.title,
          attempted: selector ? `selector=${selector}` : xpath ? `xpath=${xpath}` : "auto"
        };
      }

      const charsBefore = element.outerHTML.length;
      const clean = compact(element);
      const html = clean.outerHTML || "";
      return {
        found: true,
        title: document.title || "",
        selector: cssPath(element),
        xpath: xpathFor(element),
        tagName: element.tagName.toLowerCase(),
        charsBefore,
        charsAfter: html.length,
        truncated: html.length > limit,
        html: html.length > limit ? `${html.slice(0, Math.max(0, limit - 3))}...` : html
      };
    }, {
      selector: args.selector || "",
      xpath: args.xpath || "",
      maxChars
    }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`getCompactHTML timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);

  if (!result || result.found === false) throw elementNotFoundError("DOM.getCompactHTML", args, result, state);

  return {
    targetId: state.targetId,
    ...result
  };

  }, { operation: "DOM.getCompactHTML", ctx });}

async function scrollIntoViewIfNeeded(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  if (!args.selector && !args.xpath) {
    throw new Error("Invalid input: provide selector or xpath");
  }

  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const timeoutMs = stepTimeoutMs(state, manager);
  const result = await Promise.race([
    state.page.evaluate(({ selector, xpath }) => {
    function firstXpath(expression) {
      const node = document.evaluate(expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      return node instanceof Element ? node : null;
    }

    function elementAttributes(element) {
      const attrs = {};
      for (const attr of Array.from(element.attributes)) attrs[attr.name] = attr.value;
      return attrs;
    }

    const element = selector
      ? document.querySelector(selector)
      : firstXpath(xpath);
    if (!(element instanceof Element)) {
      return {
        found: false,
        url: location.href,
        title: document.title,
        attempted: selector ? `selector=${selector}` : `xpath=${xpath}`,
        candidates: Array.from(document.querySelectorAll("input, textarea, select, button, a[href], [role='button'], [role='link']"))
          .slice(0, 10)
          .map((el) => ({ tag: el.tagName.toLowerCase(), attrs: elementAttributes(el) }))
      };
    }
    element.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
    const rect = element.getBoundingClientRect();
    return {
      found: true,
      tagName: element.tagName.toLowerCase(),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }
    };
  }, {
    selector: args.selector || "",
    xpath: args.xpath || ""
  }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`scrollIntoViewIfNeeded timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);

  if (!result || result.found === false) throw elementNotFoundError("DOM.scrollIntoViewIfNeeded", args, result, state);

  return {
    targetId: state.targetId,
    ...result
  };
  }, { operation: "DOM.scrollIntoViewIfNeeded", ctx });
}

function isNavigationError(error) {
  return /execution context was destroyed|cannot find context with specified id|target closed/i.test(String((error && error.message) || error));
}

async function dispatchMouseEvent(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  if (!args.selector && !args.xpath) {
    throw new Error("Invalid input: provide selector or xpath");
  }

  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const button = ["left", "right", "middle"].includes(String(args.button || "").toLowerCase())
    ? String(args.button).toLowerCase()
    : "left";
  const clickCount = Math.max(1, Math.min(3, Number(args.clickCount) || 1));
  const timeoutMs = stepTimeoutMs(state, manager);
  const attempted = args.selector ? `selector=${args.selector}` : `xpath=${args.xpath}`;

  const withTimeout = (task, label) =>
    Promise.race([
      task(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      )
    ]);

  const resolvePoint = () =>
    withTimeout(
      () =>
        state.page.evaluate(
          ({ selector, xpath }) => {
            function firstXpath(expression) {
              const node = document.evaluate(expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
              return node instanceof Element ? node : null;
            }

            function elementAttributes(element) {
              const attrs = {};
              for (const attr of Array.from(element.attributes)) attrs[attr.name] = attr.value;
              return attrs;
            }

            const element = selector
              ? document.querySelector(selector)
              : firstXpath(xpath);
            if (!(element instanceof Element)) {
              return {
                found: false,
                url: location.href,
                title: document.title,
                attempted: selector ? `selector=${selector}` : `xpath=${xpath}`,
                candidates: Array.from(document.querySelectorAll("button, a[href], [role='button'], [role='link'], input[type='button'], input[type='submit']"))
                  .slice(0, 10)
                  .map((el) => ({ tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || "").trim().slice(0, 60), attrs: elementAttributes(el) }))
              };
            }
            element.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
            const rect = element.getBoundingClientRect();
            return {
              found: true,
              x: rect.left + Math.max(1, rect.width / 2),
              y: rect.top + Math.max(1, rect.height / 2),
              tagName: element.tagName.toLowerCase()
            };
          },
          { selector: args.selector || "", xpath: args.xpath || "" }
        ),
      "Element resolution"
    );

  const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

  // Resolving the click point can itself race a navigation (e.g. the tab was
  // just created and is still committing). Retry once against the settled page
  // so the caller can act on the page that actually finished loading.
  let point;
  try {
    point = await resolvePoint();
  } catch (error) {
    if (!isNavigationError(error)) throw error;
    await settle();
    try {
      point = await resolvePoint();
    } catch (error2) {
      if (!isNavigationError(error2)) throw error2;
      throw new Error(`Input.dispatchMouseEvent — page kept navigating; could not resolve ${attempted}.`);
    }
  }

  if (!point || point.found === false) throw elementNotFoundError("Input.dispatchMouseEvent", args, point, state, "clickable elements");

  // A click on a navigation link (or an element that triggers a SPA route) can
  // destroy the execution context before the mouse event finishes — Puppeteer
  // then reports e.g. "Execution context was destroyed, most likely because the
  // page navigated". The click itself succeeded. Track main-frame navigations
  // across the click, downgrade that specific failure to a success result, and
  // tell the caller where the page went so the LLM stays in the loop.
  const beforeUrl = state.page.url();
  // The live title, not state.lastTitle (which may be empty or stale): the
  // baseline a navigation's new title is told apart from.
  const beforeTitle = await state.page.title().catch(() => state.lastTitle);
  let mainFrameNavigated = false;
  const onFrameNavigated = (frame) => {
    if (frame === state.page.mainFrame()) mainFrameNavigated = true;
  };
  state.page.on("framenavigated", onFrameNavigated);

  try {
    await withTimeout(() => clickAt(state.page, point.x, point.y, { button, count: clickCount }), "Mouse click");
  } catch (error) {
    if (!isNavigationError(error)) throw error;
    // Give the new document a beat to commit before judging navigation state.
    await settle();
    const navigated = mainFrameNavigated || state.page.url() !== beforeUrl;
    if (!navigated) throw error;
    await refreshTitleAfterNavigation(state, beforeTitle).catch(() => {});
    return {
      targetId: state.targetId,
      clicked: true,
      button,
      clickCount,
      point,
      navigated: true,
      url: state.page.url(),
      title: state.lastTitle,
      note: "Click triggered a navigation; the execution context was destroyed mid-click (expected)."
    };
  } finally {
    state.page.off("framenavigated", onFrameNavigated);
  }

  // A link or form control starts its navigation a beat after the mouse-up;
  // judging at once reported navigated:false with the new URL (plan 90 E4).
  // Wait briefly for it — only for elements that can navigate, ending early.
  if (NAVIGATING_TAGS.has(String(point.tagName || "").toLowerCase())) {
    const settleUntil = Date.now() + CLICK_NAVIGATION_GRACE_MS;
    while (!mainFrameNavigated && state.page.url() === beforeUrl && Date.now() < settleUntil) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const navigated = mainFrameNavigated || state.page.url() !== beforeUrl;
  if (navigated) await refreshTitleAfterNavigation(state, beforeTitle);
  else await refreshTitle(state);
  return {
    targetId: state.targetId,
    clicked: true,
    button,
    clickCount,
    point,
    navigated,
    url: state.page.url(),
    title: state.lastTitle
  };

  }, { mutating: true, operation: "Input.dispatchMouseEvent", ctx });}

async function insertText(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  assertString(args.text, "text");
  if (!args.selector && !args.xpath) {
    throw new Error("Invalid input: provide selector or xpath");
  }

  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
  const timeoutMs = stepTimeoutMs(state, manager);
  const point = await Promise.race([
    state.page.evaluate(({ selector, xpath }) => {
    function firstXpath(expression) {
      const node = document.evaluate(expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      return node instanceof Element ? node : null;
    }

    function elementAttributes(element) {
      const attrs = {};
      for (const attr of Array.from(element.attributes)) attrs[attr.name] = attr.value;
      return attrs;
    }

    const element = selector
      ? document.querySelector(selector)
      : firstXpath(xpath);
    if (!(element instanceof HTMLElement)) {
      return {
        found: false,
        url: location.href,
        title: document.title,
        attempted: selector ? `selector=${selector}` : `xpath=${xpath}`,
        candidates: Array.from(document.querySelectorAll("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']"))
          .slice(0, 10)
          .map((el) => ({ tag: el.tagName.toLowerCase(), attrs: elementAttributes(el) }))
      };
    }
    // Refuse read-only and disabled fields BEFORE touching them: clearing the
    // value first would silently wipe a field the user cannot edit.
    const disabled = typeof element.matches === "function" && element.matches(":disabled");
    if (element.readOnly === true || disabled) {
      return { found: true, tagName: element.tagName.toLowerCase(), notEditable: disabled ? "disabled" : "readonly" };
    }
    element.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
    const rect = element.getBoundingClientRect();
    element.focus();
    const focused = document.activeElement === element || (document.activeElement || {}).contains?.(element) === true;
    const isContentEditable = element.isContentEditable === true;
    const hadValue = "value" in element ? Boolean(element.value) : isContentEditable ? Boolean(element.textContent) : false;
    if ("value" in element) {
      element.value = "";
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (isContentEditable) {
      element.textContent = "";
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return {
      found: true,
      x: rect.left + Math.max(1, rect.width / 2),
      y: rect.top + Math.max(1, rect.height / 2),
      tagName: element.tagName.toLowerCase(),
      focused,
      clearedExistingValue: hadValue
    };
  }, {
    selector: args.selector || "",
    xpath: args.xpath || ""
  }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Element resolution timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);

  if (!point || point.found === false) throw elementNotFoundError("Input.insertText", args, point, state, "editable elements");
  if (point.notEditable) {
    const attempted = args.selector ? `selector=${args.selector}` : `xpath=${args.xpath}`;
    throw new Error(
      `Input.insertText refused: ${attempted} (<${point.tagName}>) is ${point.notEditable}, so it cannot be typed into. Nothing was changed (its value was not cleared). ` +
      `Pick an editable field (DOM.getDocument lists form fields with their attributes).`
    );
  }

  await Promise.race([
    clickAt(state.page, point.x, point.y, { button: "left", count: 1 }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Mouse click timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);
  await Promise.race([
    state.page.keyboard.type(args.text, { delay: manager.config.humanTypingDelay }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Keyboard type timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);

  let finalValue = null;
  try {
    finalValue = await Promise.race([
      state.page.evaluate(({ selector, xpath }) => {
        function firstXpath(expression) {
          const node = document.evaluate(expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
          return node instanceof Element ? node : null;
        }
        const element = selector
          ? document.querySelector(selector)
          : firstXpath(xpath);
        if (!(element instanceof Element)) return null;
        return {
          value: "value" in element ? String(element.value || "") : (element.textContent || ""),
          tagName: element.tagName.toLowerCase()
        };
      }, { selector: args.selector || "", xpath: args.xpath || "" }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Value readback timed out after ${timeoutMs}ms`)), timeoutMs)
      )
    ]);
  } catch (error) {
    console.error(`⌨️  insertText value readback failed: ${String(error?.message || error)}`);
  }

  return {
    targetId: state.targetId,
    insertedText: true,
    length: args.text.length,
    point,
    focused: Boolean(point.focused),
    clearedExistingValue: Boolean(point.clearedExistingValue),
    finalValue: finalValue?.value ?? null,
    valueReadback: finalValue?.value !== undefined
  };

  }, { mutating: true, operation: "Input.insertText", ctx });}

// --------------------------------------------------------- window & focus CDP

/**
 * Target.activateTarget — bring a tab forward in its window.
 * Relay/dispatch per backend via sendWindowCommand (see above).
 */
async function activateTarget(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
    const rid = realTargetId(state);
    const result = await sendWindowCommand(state, "Target.activateTarget", { targetId: rid || state.targetId }, { realTargetId: rid || null });
    return {
      targetId: args.targetId,
      realTargetId: rid,
      backend: state.backend,
      ownership: state.ownership || "agent",
      activated: true,
      result
    };
  }, { mutating: true, operation: "Target.activateTarget", ctx });
}

async function getWindowForTarget(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
    const rid = realTargetId(state);
    const result = await sendWindowCommand(state, "Browser.getWindowForTarget", { targetId: rid || state.targetId }, { realTargetId: rid || null });
    return {
      targetId: args.targetId,
      realTargetId: rid,
      backend: state.backend,
      ownership: state.ownership || "agent",
      windowId: result.windowId ?? null,
      bounds: result.bounds ?? null
    };
  }, { operation: "Browser.getWindowForTarget", ctx });
}

async function setWindowBounds(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const bounds = parseBounds(args.bounds);
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
    const rid = realTargetId(state);
    const windowId = await resolveWindowId(state, rid);
    await sendWindowCommand(state, "Browser.setWindowBounds", { windowId, bounds }, { realTargetId: rid || null });
    // CDP's setWindowBounds returns nothing, and the window manager may clamp
    // or ignore the request (e.g. a size beyond the screen, a headless shell).
    // Report the bounds the window really has now, next to what was asked.
    let actual = null;
    let readbackError = null;
    try {
      const win = await sendWindowCommand(state, "Browser.getWindowForTarget", { targetId: rid || state.targetId }, { realTargetId: rid || null });
      actual = win?.bounds ?? null;
    } catch (error) {
      readbackError = String(error?.message || error);
    }
    return {
      targetId: args.targetId,
      realTargetId: rid,
      backend: state.backend,
      ownership: state.ownership || "agent",
      windowId,
      requested: bounds,
      bounds: actual,
      ...(readbackError ? { readbackError } : {})
    };
  }, { mutating: true, operation: "Browser.setWindowBounds", ctx });
}

/**
 * CDP Browser.setWindowBounds takes { windowId, bounds } — not a targetId.
 * Resolve the window for the target first; every window/bounds caller goes
 * through here so the id is never dropped again.
 */
async function resolveWindowId(state, rid) {
  const win = await sendWindowCommand(state, "Browser.getWindowForTarget", { targetId: rid || state.targetId }, { realTargetId: rid || null });
  if (win?.windowId === undefined || win?.windowId === null) {
    throw new Error("Browser.getWindowForTarget returned no windowId for this target");
  }
  return win.windowId;
}

async function focusWindow(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
    const rid = realTargetId(state);
    const routed = { realTargetId: rid || null };
    await sendWindowCommand(state, "Target.activateTarget", { targetId: rid || state.targetId }, routed);
    let windowFocused = false;
    let boundsError = null;
    try {
      const windowId = await resolveWindowId(state, rid);
      await sendWindowCommand(state, "Browser.setWindowBounds", { windowId, bounds: { focused: true } }, routed);
      windowFocused = true;
    } catch (error) {
      boundsError = String(error?.message || error);
    }
    return {
      targetId: args.targetId,
      realTargetId: rid,
      backend: state.backend,
      ownership: state.ownership || "agent",
      activated: true,
      windowFocused,
      ...(boundsError ? { boundsError } : {})
    };
  }, { mutating: true, operation: "Browser.focusWindow", ctx });
}

/**
 * Target.sendCommand — raw CDP passthrough to the target's session. Any
 * method the backend understands is forwarded; unknown methods/domains get a
 * readable error naming navigator's supported CDP surface.
 */
async function sendRawCommand(args = {}, ctx = {}) {
  assertString(args.targetId, "targetId");
  assertString(args.method, "method");
  let params = {};
  if (args.params !== undefined && args.params !== null) {
    if (typeof args.params !== "object" || Array.isArray(args.params)) {
      throw new Error("Invalid input: params must be a JSON object of CDP command parameters");
    }
    params = args.params;
  }
  // One raw-CDP policy for every path (url-policy.js): nested file:// URLs,
  // host-file methods, and Target.sendMessageToTarget's inner command.
  assertAllowedCdpCommand(args.method, params);
  const timeoutMs = clampTimeout(args.timeoutMs);
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(args.targetId, async (state) => {
    const rid = realTargetId(state);
    assertTabScopedCdpCommand(args.method, params, rid || null);
    const result = await sendWindowCommand(state, args.method, params, { realTargetId: rid || null, timeoutMs });
    return {
      targetId: args.targetId,
      method: args.method,
      backend: state.backend,
      ownership: state.ownership || "agent",
      result
    };
  }, { mutating: !rawCommandIsReadOnly(args.method), operation: `Target.sendCommand ${args.method}`, ctx });
}

// Stated in every tool that runs work inside the page. The numbers follow
// stepTimeoutMs(): the call budget is BROWSER_OP_TIMEOUT_MS on agent browsers
// and RELAY_TIMEOUT_MULTIPLIER× that on user browsers, and each in-page step
// stops slightly before the call budget so its own error surfaces.
const STEP_LIMIT_TEXT = "Time limit: each in-page step stops a little before the call's time budget (BROWSER_OP_TIMEOUT_MS on agent browsers — 60 s unless configured — and 3× that on user browsers); a step that runs longer fails with a timeout error naming it and is stopped (a script is terminated, a page load is stopped), so the next call on the tab runs at once.";

export const devtoolsToolDefinitions = [
  {
    name: "Target.createTarget",
    description: "Create a persistent browser tab for interactive testing. Provide a url, ref_id, and optional viewport to apply before navigation. Targets close automatically after 5 minutes of no interaction. The tab opens in the browser given by the `browser` param (chromium default, or an add-on name from list_browsers); when omitted, browsers with a devtools role are preferred, falling back to chromium. Each target carries ownership: \"user\" on a navigator-cdp browser (the USER's real, visible, non-headless window — every tab/click is on the user's screen) or \"agent\" on navigator's headless browsers. Driving an adopted origin:\"browser\" tab lives in the user's existing tab; closing an adopted tab never closes the user's real tab (our handle is released only).",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Optional custom target id. If omitted, a random id is generated." },
        url: { type: "string", description: "Optional starting URL. Defaults to about:blank." },
        ref_id: { type: "number", description: "Optional numeric reference from a prior web_search or web_fetch to open. Overridden by url when both are given." },
        browser: { type: "string", description: "Browser to use (chromium default, or an add-on name from list_browsers). NOTE: a navigator-cdp browser (ownership \"user\") is the user's real, visible, non-headless window." },
        viewport: {
          type: "object",
          description: "Optional page viewport applied before navigation, e.g. { width: 390, height: 844 }.",
          properties: {
            width: { type: "number", description: "Viewport width in CSS pixels." },
            height: { type: "number", description: "Viewport height in CSS pixels." }
          },
          required: ["width", "height"],
          additionalProperties: false
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "Target.getTargets",
    description: "List all drivable targets: agent tabs (ownership \"agent\" — navigator's own headless/invisible browsers) and the user's open tabs (ownership \"user\", origin \"browser\" — their real visible browser window). Pass any listed targetId directly to Runtime.evaluate / DOM.* / Input.* / Page.* to drive that exact tab with no createTarget step. \"user\" targets are visible to the user — drive with care. Rows marked offline belong to a browser that is not connected and cannot be driven until it reconnects; rows with a failed last navigation say so.",
    inputSchema: {
      type: "object",
      properties: {
        browser: { type: "string", description: "Optional: only list targets on this browser (a name from list_browsers)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "Target.closeTarget",
    description: "Close a persistent testing tab. Closing an adopted origin:\"browser\" tab (ownership \"user\") never closes the user's real tab — the handle is released only. A closed targetId can be reused right away with Target.createTarget or Page.navigate; closing an already-closed target is a no-op.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string" }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Page.navigate",
    description: "Navigate an existing testing tab to a new URL. If the targetId does not exist or was closed, a new tab is created with that id (the response includes created: true). A failed load (e.g. net::ERR_CONNECTION_REFUSED) returns that error; a load that does not finish in time is stopped and returns a timeout error saying where the tab ended up — the tab stays usable either way.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        url: { type: "string", description: "The URL to navigate to." }
      },
      required: ["targetId", "url"],
      additionalProperties: false
    }
  },
  {
    name: "Page.reload",
    description: "Reload the current page in an existing testing tab. Set ignoreCache: true for a hard refresh that bypasses the HTTP cache during the reload.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        ignoreCache: { type: "boolean", default: false, description: "Hard refresh: disable the HTTP cache for this reload, then re-enable it." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Page.goBack",
    description: "Navigate to the previous entry in the tab's session history (browser back button). Returns navigated: false when there is no back history.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Page.goForward",
    description: "Navigate to the next entry in the tab's session history (browser forward button). Returns navigated: false when there is no forward history.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Runtime.evaluate",
    description: "Evaluate a JavaScript expression in the page context and return the result serialized as JSON. Objects, arrays, Maps ({\"[Map]\": [[key, value], ...], size}) and Sets ({\"[Set]\": [...], size}) are capped at 25 entries (with a [+more] marker) and depth 4; [MaxDepth] marks the depth cut and [Circular] a reference back to an enclosing value (the same object reached twice by different paths is serialized both times). Runtime errors or rejected promises are reported with the offending expression appended in brackets for context. The expression runs exactly once and is never retried: if it navigates the page (location.reload(), a form submit, a link click), the result is { navigated: true, url, result: null } because the return value died with the old page — split such work into separate calls (act, then navigate/wait, then evaluate). Calls on the same target run one at a time. On a user's browser a background tab is frozen: timers, fetches and other async work in it wait until Target.activateTarget brings it to the front (synchronous expressions run either way). " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        expression: { type: "string", description: "JavaScript expression to evaluate in the page." }
      },
      required: ["targetId", "expression"],
      additionalProperties: false
    }
  },
  {
    name: "Runtime.getConsoleMessages",
    description: "Read captured console, page error, and request failure messages for a testing tab.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string" },
        limit: { type: "number", default: 30 }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Network.getRequests",
    description: "List the network requests the tab has made (per-target rolling buffer of the last 200). Each entry shows method, url, status, resourceType, ok/failed, and fromCache. Filter by URL substring, failed-only, or exact status. Useful to see what a page actually loaded and which requests failed.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        limit: { type: "number", default: 25, description: "Max requests to return (newest first), 1-200." },
        filter: { type: "string", description: "Case-insensitive substring matched against the request URL." },
        failedOnly: { type: "boolean", default: false, description: "Return only failed requests." },
        status: { type: "number", description: "Return only requests with this HTTP status (e.g. 404)." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "DOM.getDocument",
    description: "Return an LLM-friendly page snapshot with important elements, selectors, and xpaths. The attributes map reflects the element's REAL DOM attributes (only attributes that actually exist on the element are listed) plus a value field for form fields. Use this before selector-based tools to discover valid selectors. " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        limit: { type: "number", default: 15, description: "Max elements to include in the snapshot." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "DOM.querySelector",
    description: "Query a single element by CSS selector or xpath and return its selector, xpath, text, attributes (real DOM attributes only), value, and bounding rect. Returns an error with the page URL and candidate elements if nothing matches. " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        selector: { type: "string", description: "CSS selector, e.g. \"input[type='password']\"." },
        xpath: { type: "string", description: "XPath, e.g. \"/html/body/form/div[2]/input\"." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "DOM.querySelectorAll",
    description: "Query multiple elements and return LLM-friendly descriptors (selector, xpath, text, attributes, value). No match is a valid answer: count 0 and an empty elements list. " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        selector: { type: "string", description: "CSS selector to match many elements." },
        xpath: { type: "string", description: "XPath to match many elements." },
        limit: { type: "number", default: 10, description: "Max descriptors to return." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "DOM.getOuterHTML",
    description: "Get outerHTML for a selector/xpath, or smart main content HTML when no locator is provided. The HTML is returned raw in an html block; the truncated field reports whether maxChars cut it (maxChars is capped at " + MAX_HTML_CHARS + "). " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        selector: { type: "string", description: "CSS selector, e.g. \"main\"." },
        xpath: { type: "string", description: "XPath." },
        maxChars: { type: "number", default: DEFAULT_HTML_LIMIT, description: "Max characters of HTML to return." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "DOM.getCompactHTML",
    description: "Get minimized HTML for a selector/xpath, or smart main content HTML when no locator is provided. Strips scripts, styles, comments, svg, iframes, head, and non-essential attributes; collapses whitespace; drops empty elements. Returns a single-line minified string — use for fast DOM debugging without raw-page noise. The HTML is returned raw in an html block; the truncated field reports whether maxChars cut it (maxChars is capped at " + MAX_HTML_CHARS + "). " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        selector: { type: "string", description: "CSS selector, e.g. \"main\"." },
        xpath: { type: "string", description: "XPath." },
        maxChars: { type: "number", default: DEFAULT_HTML_LIMIT, description: "Max characters of HTML to return." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "DOM.scrollIntoViewIfNeeded",
    description: "Scroll an element into view using selector or xpath. Returns an error listing interactive elements on the page if the selector matches nothing.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        selector: { type: "string", description: "CSS selector." },
        xpath: { type: "string", description: "XPath." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Input.dispatchMouseEvent",
    description: "Click an element by selector or xpath using the page mouse. Returns an error with the page URL and candidate clickable elements if the selector matches nothing. Writes (clicks, typing, key presses, navigation, Runtime.evaluate) on the same target run one at a time. " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        selector: { type: "string", description: "CSS selector of the element to click." },
        xpath: { type: "string", description: "XPath of the element to click." },
        button: {
          type: "string",
          enum: ["left", "right", "middle"],
          default: "left"
        },
        clickCount: { type: "number", default: 1 }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Input.insertText",
    description: "Focus an input-like element, clear any existing value, and type text into it via the keyboard. Requires selector or xpath. The response reports focused, clearedExistingValue, and finalValue (the element's value read back after typing). Returns an error with the page URL and editable element candidates if the selector matches nothing, and refuses read-only or disabled fields without changing them. Calls on the same target run one at a time, so parallel calls never interleave keystrokes. " + STEP_LIMIT_TEXT,
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        selector: { type: "string", description: "CSS selector of the editable element, e.g. \"input[type='password']\"." },
        xpath: { type: "string", description: "XPath of the editable element." },
        text: { type: "string", description: "The text to type. Clears any existing value first." }
      },
      required: ["targetId", "text"],
      additionalProperties: false
    }
  },
  {
    name: "Input.dispatchKeyEvent",
    description: "Press a keyboard key in the page, such as Enter, Tab, Escape, Backspace, ArrowUp, F1-F12, Space, or a character, optionally with modifier keys held down. Synthetic key events cannot trigger browser-level shortcuts such as Ctrl+R or F12; use Page.reload for refreshing.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.createTarget." },
        key: { type: "string", description: "Key to press: a single character or a key name such as Enter, Tab, Escape, ArrowUp, F1-F12, Space, Meta, Control, Shift, or Alt." },
        modifiers: { type: "array", items: { type: "string" }, description: "Modifier keys to hold during the press, e.g. [\"Shift\", \"Control\"]: Shift, Control (or Ctrl), Alt (or Option), Meta (or Cmd/Command). Pressed in array order and released in reverse; an unknown name is rejected before any key goes down." },
        text: { type: "string", description: "Optional text to inject for the key (used for keys that insert text)." }
      },
      required: ["targetId", "key"],
      additionalProperties: false
    }
  },
  {
    name: "Target.activateTarget",
    description: "Bring a tab forward in its window (makes it the active tab). On a navigator-cdp browser (ownership \"user\") this is a REAL window action — the tab visibly activates in the user's browser window on screen. On navigator's own headless browsers it activates within the invisible Chromium. Pass a targetId from Target.getTargets or Target.createTarget.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.getTargets or Target.createTarget." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Browser.getWindowForTarget",
    description: "Return the window (windowId) and its bounds { left, top, width, height, windowState } for the target's tab. On navigator-cdp browsers this reflects the user's real window geometry — not a stub. windowState is one of normal | minimized | maximized | fullscreen.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.getTargets or Target.createTarget." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Browser.setWindowBounds",
    description: "Move/resize/focus the window containing the target's tab. bounds accepts any subset of { left, top, width, height, windowState, focused }. windowState is one of normal | minimized | maximized | fullscreen; focused: true brings the window to the front of the OS window stack (user-visible on navigator-cdp browsers). The response reports requested (what was asked) and bounds (the window's real bounds read back afterwards — the window manager may clamp or ignore a request).",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.getTargets or Target.createTarget." },
        bounds: {
          type: "object",
          description: "Window bounds to apply — at least one of left, top, width, height, windowState, focused.",
          properties: {
            left: { type: "integer", description: "Left edge of the window in screen pixels." },
            top: { type: "integer", description: "Top edge of the window in screen pixels." },
            width: { type: "integer", description: "Window width in pixels (positive)." },
            height: { type: "integer", description: "Window height in pixels (positive)." },
            windowState: { type: "string", enum: ["normal", "minimized", "maximized", "fullscreen"] },
            focused: { type: "boolean", description: "Bring the window to the front." }
          },
          additionalProperties: false
        }
      },
      required: ["targetId", "bounds"],
      additionalProperties: false
    }
  },
  {
    name: "Browser.focusWindow",
    description: "Bring a target's tab forward AND focus its window to the top of the OS window stack — the two-step your eyes actually notice: Target.activateTarget then Browser.setWindowBounds({focused:true}). On a navigator-cdp browser this is a real action on the user's visible window. If the focus step is unsupported by the backend, focused errors are reported in boundsError while the tab activation still succeeds.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.getTargets or Target.createTarget." }
      },
      required: ["targetId"],
      additionalProperties: false
    }
  },
  {
    name: "Target.sendCommand",
    description: "Raw CDP command passthrough to the target's session — for methods navigator doesn't wrap as a dedicated tool (e.g. Page.getLayoutMetrics, Runtime.getProperties, Emulation.setDeviceMetricsOverride, DOM.resolveNode). Run it against ANY method the backend understands: relay (navigator-cdp browsers execute it via the extension's LOCAL/SPECIAL/CDP-handler routers) or chromium/cdp add-ons (puppeteer CDP sessions; Browser.*/Target.* run on the browser-level session, everything else on the page session). Unknown methods/domains return a readable error naming navigator's supported CDP surface. A raw command acts on this tab only: browser-level Target.* commands that reach other targets (getTargets, attachToTarget, createTarget, setAutoAttach, sendMessageToTarget) and Browser.close/crash are refused — use the Target tools; Target.activateTarget/getTargetInfo/closeTarget work for this tab. timeoutMs is enforced on every backend. Read methods (get*/query*/describe*/resolve*/search*) are retried once if the debugger session drops; every other method — including Runtime.evaluate and Runtime.callFunctionOn, which run page code — is sent exactly once and serialized with other writes on the target.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "Target id from Target.getTargets or Target.createTarget." },
        method: { type: "string", description: "CDP method, e.g. \"Page.getLayoutMetrics\", \"Runtime.getProperties\", \"Emulation.setDeviceMetricsOverride\"." },
        params: { type: "object", description: "CDP command params as a JSON object (default {})." },
        timeoutMs: { type: "number", default: 15000, description: "Operation timeout; max 30000." }
      },
      required: ["targetId", "method"],
      additionalProperties: false
    }
  }
];

export { createTarget, closeTarget, navigatePage };

export async function getPageContent(targetId, access = {}) {
  assertString(targetId, "targetId");
  const manager = await getBrowserManager();
  assertEnabled(manager);
  return withStaleRetry(targetId, (state) => state.page.content(), { operation: "getPageContent", ctx: access });
}

/**
 * Tool name → handler. Every handler gets `(args, ctx)` where `ctx` is the
 * call context built in handleDevtoolsToolCall:
 *   allowedMcpBrowsers — the API key's browser allow-list (Set) or null; it is
 *                        enforced wherever a target is created or resolved;
 *   signal             — aborted when the call times out, so a write still
 *                        queued behind another write on the same target is
 *                        dropped instead of running after the caller gave up.
 */
const DEVTOOLS_HANDLERS = {
  "Target.createTarget": (args, ctx) => createTarget(args, ctx),
  "Target.getTargets": (args, ctx) => listTargets(args, ctx),
  "Target.closeTarget": (args, ctx) => closeTarget(args, ctx),
  "Page.navigate": (args, ctx) => navigatePage(args, ctx),
  "Page.reload": (args, ctx) => reloadPage(args, ctx),
  "Page.goBack": (args, ctx) => goHistory(args, "back", ctx),
  "Page.goForward": (args, ctx) => goHistory(args, "forward", ctx),
  "Runtime.evaluate": (args, ctx) => evaluateRuntime(args, ctx),
  "Runtime.getConsoleMessages": (args, ctx) => getConsoleMessages(args, ctx),
  "Network.getRequests": (args, ctx) => getNetworkRequests(args, ctx),
  "DOM.getDocument": (args, ctx) => getDocument(args, ctx),
  "DOM.querySelector": (args, ctx) => querySelector(args, false, ctx),
  "DOM.querySelectorAll": (args, ctx) => querySelector(args, true, ctx),
  "DOM.getOuterHTML": (args, ctx) => getOuterHtml(args, ctx),
  "DOM.getCompactHTML": (args, ctx) => getCompactHtml(args, ctx),
  "DOM.scrollIntoViewIfNeeded": (args, ctx) => scrollIntoViewIfNeeded(args, ctx),
  "Input.dispatchMouseEvent": (args, ctx) => dispatchMouseEvent(args, ctx),
  "Input.insertText": (args, ctx) => insertText(args, ctx),
  "Input.dispatchKeyEvent": (args, ctx) => dispatchKeyEvent(args, ctx),
  "Target.activateTarget": (args, ctx) => activateTarget(args, ctx),
  "Browser.getWindowForTarget": (args, ctx) => getWindowForTarget(args, ctx),
  "Browser.setWindowBounds": (args, ctx) => setWindowBounds(args, ctx),
  "Browser.focusWindow": (args, ctx) => focusWindow(args, ctx),
  "Target.sendCommand": (args, ctx) => sendRawCommand(args, ctx)
};

export async function handleDevtoolsToolCall(name, args = {}, allowedMcpBrowsers = null) {
  // Reject unknown tools synchronously before any manager/config await.
  const handler = Object.prototype.hasOwnProperty.call(DEVTOOLS_HANDLERS, name) ? DEVTOOLS_HANDLERS[name] : null;
  if (!handler) throw new Error(`Unknown developer browser tool: ${name}`);

  const timeoutMs = await devtoolsOperationTimeoutMs(args.targetId || "");
  const retrySafe = operationIsReadOnly(name, args);
  const controller = new AbortController();
  const ctx = {
    allowedMcpBrowsers: allowedMcpBrowsers instanceof Set ? allowedMcpBrowsers : null,
    signal: controller.signal,
    progress: new CallProgress(name, timeoutMs)
  };
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      // The handler cannot be interrupted, but its current step can be
      // stopped in the page so the tab does not stay busy after we answer.
      const cancel = ctx.progress.cancel;
      if (cancel) void Promise.resolve().then(cancel.run).catch(() => {});
      const error = new DevtoolsOperationTimeoutError({
        operation: name,
        targetId: args.targetId,
        backend: getLastUsedBackend(String(args.targetId || "")) || null,
        timeoutMs,
        retrySafe,
        step: ctx.progress.step,
        stepWaitedMs: ctx.progress.stepWaitedMs(),
        detail: cancel?.detail || null
      });
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });

  try {
    return await Promise.race([handler(args, ctx), timeoutPromise]);
  } finally {
    clearTimeout(timeoutId);
  }
}

export function formatDevtoolsToolResponse(name, payload) {
  if (name === "Target.getTargets" && payload && Array.isArray(payload.targets)) {
    // Markdown, grouped by ownership. Each target's `backend` field is its
    // browser name (the same names list_browsers reports), so the render uses
    // it as the browser label — not a backend identity.
    const groups = [];
    for (const ownership of ["user", "agent"]) {
      const targets = payload.targets.filter((t) => (t.ownership === "user" ? "user" : "agent") === ownership);
      if (targets.length) groups.push([ownership, targets]);
    }
    const lines = [name];
    let rendered = 0;
    for (const [ownership, targets] of groups) {
      lines.push("", `## ${ownership} — ${targets.length} target${targets.length === 1 ? "" : "s"}`);
      targets.forEach((t, index) => {
        // Cap the render so a browser with many open tabs cannot flood the
        // context. The JSON `count`/`targets` payload still carries everything;
        // the notice says how many were omitted.
        if (rendered >= MAX_GETTARGETS_RENDERED) return;
        rendered += 1;
        lines.push(`${index + 1}. **${t.backend}** — ${t.title || t.url || "(untitled)"}`);
        lines.push(`   url: ${t.url || "about:blank"}`);
        lines.push(`   targetId: \`${t.targetId}\``);
        // Per-row state the model must see before it tries to drive the tab.
        if (t.connected === false) lines.push(`   ⚠ offline: ${t.stale || "browser is not connected — this tab cannot be driven until it reconnects"}`);
        if (t.realTargetId) lines.push(`   real tab id: \`${t.realTargetId}\` (same tab — use either id)`);
        if (t.navigation?.status === "error") lines.push(`   ⚠ last navigation failed: ${t.navigation.error || "unknown error"}`);
        if (t.busy) lines.push(`   ⏳ busy: ${t.busy.operation} — ${t.busy.step} since ${t.busy.stepSince} (call started ${t.busy.since})`);
      });
    }
    if (!payload.targets.length) lines.push("", "No targets. Create one with Target.createTarget.");
    const omitted = payload.targets.length - rendered;
    if (omitted > 0) {
      lines.push("", `*(output budget: showed ${rendered} of ${payload.targets.length} targets; ${omitted} omitted. Narrow the list with Target.getTargets browser:"<name>", or close unused agent targets with Target.closeTarget.)*`);
    }
    return {
      content: [
        {
          type: "text",
          text: lines.join("\n")
        }
      ]
    };
  }
  const lines = [name];
  if (payload && typeof payload.html === "string") {
    // HTML tools: the html was already cut to maxChars in the page. Render it
    // raw in its own fence so JSON escaping cannot inflate it past the output
    // budget and get it cut a second time, mid-string.
    const { html, ...meta } = payload;
    const fence = html.includes("```") ? "````" : "```";
    lines.push("", "```json", JSON.stringify(meta, null, 2), "```", "", `${fence}html`, html, fence);
  } else {
    lines.push("", "```json", JSON.stringify(payload, null, 2), "```");
  }
  let text = lines.join("\n");
  if (text.length > MAX_FORMAT_OUTPUT_CHARS) {
    const note = `\n\n*(Response truncated — full output was ${text.length} chars, over the ${MAX_FORMAT_OUTPUT_CHARS}-char budget. Narrow the request (lower limit, more specific selector, smaller maxChars) to see more.)*`;
    text = text.slice(0, Math.max(0, MAX_FORMAT_OUTPUT_CHARS - note.length)) + note;
  }
  return {
    content: [
      {
        type: "text",
        text
      }
    ]
  };
}
