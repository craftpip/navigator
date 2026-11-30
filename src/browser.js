import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { loadConfig } from "./config.js";
import { getBrowserWarmupEngines, getEngineMetadata } from "./engines/index.js";
import { getTabTimings } from "./tab-timers.js";
import { relayServer } from "./relay-server.js";
import { redactUrlKeys } from "./console-auth.js";

/**
 * User-facing display filter for relay (user) browser listings
 * (Target.getTargets, /stats relay entries). Hides browser chrome and plugin
 * surfaces — chrome://omnibox-popup, chrome://tab-search, chrome://extensions,
 * chrome-extension:// background pages/service workers, about:blank strays —
 * keeping only real web pages.
 * Agent-owned browsers (builtin Chromium, plain cdp add-ons like
 * cloakbrowser/lightpanda) report ALL page/tab targets transparently with no
 * URL filtering, so counts match the raw CDP /json/list.
 * The relay CDP gateway itself still exposes every target to puppeteer; this
 * only controls what the human-facing relay listings show.
 */
export function isVisiblePageUrl(url = "") {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

function isPageTargetType(target) {
  if (!target || typeof target.type !== "string") return true;
  return target.type === "page" || target.type === "tab";
}

/**
 * Browser ownership — who the browser window belongs to.
 *
 * - "user"  – type "navigator-cdp" (the relay browser): the USER's real,
 *             visible, non-headless window. Every tab/click/navigation the
 *             agent does there appears on the user's screen.
 * - "agent" – everything else: navigator-owned browsers (builtin Chromium,
 *             plain "cdp" add-ons like cloakbrowser/lightpanda). Headless /
 *             off-screen; the user cannot see activity there.
 *
 * Derives purely from `type` so all listings agree (list_browsers,
 * Target.getTargets, page-tool browser params).
 */
export function browserOwnership(type) {
  return type === "navigator-cdp" ? "user" : "agent";
}

/**
 * Relay round-trips are structurally slower than headless Chromium: a command
 * crosses puppeteer → /relay gateway → extension WebSocket → chrome.debugger
 * on the user's machine and back, i.e. two network hops plus the extension's
 * message bus, where headless talks to the browser in-process. Giving both the
 * same budget means a heavy `web_fetch` (goto + stabilize + JSDOM parse + link
 * extraction) on a relay page blows the headless-sized ceiling and returns
 * `-32001` while the work is still progressing.
 *
 * So BROWSER_OP_TIMEOUT_MS stays the *headless* baseline and `user`-owned
 * browsers get a multiplier on top. Keyed off `browserOwnership()` so there is
 * exactly one source of truth for "is this a relay", matching the ownership
 * already reported by list_browsers / Target.getTargets.
 */
export const RELAY_TIMEOUT_MULTIPLIER = 3;

/**
 * Fix B (plan 51 §5): a bigger ceiling must not become "wait longer".
 *
 * A hung `goto`/`stabilize`/screenshot on a relay round-trip burns whatever
 * budget it is given, and the Live feed shows `running` — a spinner — for the
 * whole of it. So relay operations get a *cap* independent of the multiplier:
 * a single hung CDP round-trip cannot exceed RELAY_ABSOLUTE_STEP_MS, and the
 * whole `web_fetch` cannot exceed RELAY_ABSOLUTE_TOTAL_MS. A relay that is
 * genuinely slower than that is a real failure, and should surface as one.
 *
 * These are caps, not replacements — a fast relay never waits for them.
 */
export const RELAY_ABSOLUTE_STEP_MS = 15000;
export const RELAY_ABSOLUTE_TOTAL_MS = 30000;

/** Step + total budget for an extraction, ownership-aware. */
export function extractionTimeouts(type, config) {
  return extractionTimeoutsForOwnership(browserOwnership(type), config);
}

/** Step + total budget keyed off an already-known ownership. */
export function extractionTimeoutsForOwnership(ownership, config) {
  const scaled = opTimeoutMsForOwnership(ownership, config);
  if (ownership !== "user") return { stepTimeoutMs: scaled, totalTimeoutMs: scaled * 3 };
  return {
    stepTimeoutMs: Math.min(scaled, RELAY_ABSOLUTE_STEP_MS),
    totalTimeoutMs: Math.min(scaled * 3, RELAY_ABSOLUTE_TOTAL_MS),
  };
}

/** RELAY_CLOSE_TIMEOUT_MS — see closeTarget. A detach that has not landed in
 *  this window will not land usefully; the handle is released either way. */
export const RELAY_CLOSE_TIMEOUT_MS = 8000;

/**
 * The single primitive every timeout call site should use.
 * @param {string|null} type  browser `type` (e.g. "navigator-cdp") — may be
 *   omitted, in which case the headless baseline is returned.
 * @param {object} config     the loaded config holding `browserOpTimeoutMs`.
 */
export function browserOpTimeoutMs(type, config) {
  return opTimeoutMsForOwnership(browserOwnership(type), config);
}

/**
 * Same primitive, for callers that already hold the ownership rather than the
 * browser `type` — devtools targets carry `state.ownership`, and re-deriving
 * it from the name would mean a second lookup and a second chance to drift.
 */
export function opTimeoutMsForOwnership(ownership, config) {
  const base = Number(config?.browserOpTimeoutMs) || 60000;
  return ownership === "user" ? base * RELAY_TIMEOUT_MULTIPLIER : base;
}

/**
 * The built-in Chromium's agent-facing prompt. The built-in is never
 * user-editable (no custom prompt allowed in BROWSERS — parseBrowsersEnv
 * rejects it) — instead its prompt is derived from where it sits in the
 * execution order so the agent doesn't end up in a "battle of prompts"
 * where a generic built-in description beats the configured add-ons.
 *
 * `position` is 1-based within the ordered list list_browsers reports.
 */
export function builtinBrowserPrompt(position, total) {
  if (total <= 1) {
    return "Built-in Chromium — the only configured browser; always used for every role.";
  }
  if (position === 1) {
    return "Built-in Chromium — listed first in the execution order (primary). The add-ons after it are fallbacks for the roles they cover.";
  }
  return (
    `Built-in Chromium — browser #${position} of ${total} in the execution order. ` +
    `The ${position - 1} browser(s) listed before it are preferred and tried first; ` +
    "the built-in is used only when those are unavailable."
  );
}

const LOCK_FILES = ["SingletonLock", "SingletonCookie", "SingletonSocket"];
const CLONE_EXCLUDE_NAMES = new Set([
  "SingletonLock",
  "SingletonCookie",
  "SingletonSocket",
  "lockfile",
  "DevToolsActivePort"
]);
const CLONE_EXCLUDE_DIRS = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "ShaderCache",
  "GrShaderCache",
  "Crashpad"
]);
const MONITOR_WIDTH = 1920;
const MONITOR_HEIGHT = 1080;

/**
 * Race a task against a fail-fast deadline. The losing timeout rejects with a
 * readable message instead of leaving the caller wedging on the task's own
 * (often much longer, e.g. puppeteer's 180s default protocolTimeout) wait.
 */
function raceWithTimeout(task, timeoutMs, message) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message || `Operation timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([task, timeoutPromise]).finally(() => clearTimeout(timer));
}

const BROWSER_LOG_EMOJI = {
  "addon.connected": "🔌",
  "addon.disconnected": "🔌",
  "search.window.opened": "🪟",
  "search.window.closed": "🔒",
  "search.warmup.ready": "✅",
  "chromium.prelaunch.ready": "✅",
  "chromium.ready": "✅"
};

const BROWSER_LOG_LABEL = {
  "addon.connected": "Add-on Connected",
  "addon.disconnected": "Add-on Disconnected",
  "search.window.opened": "Window Opened",
  "search.window.closed": "Window Closed",
  "search.warmup.ready": "Search Windows Warmed",
  "chromium.prelaunch.ready": "Chromium Ready",
  "chromium.ready": "Chromium Ready"
};

const BROWSER_LOG_FMT = {
  "search.window.opened":  (p) => `${p?.engine || "?"}  (${p?.reason || "?"})`,
  "search.window.closed":  (p) => `${p?.engine || "?"}  (${p?.reason || "?"})`,
  "search.warmup.ready":  (p) => `${p?.engines?.length || 0} engines`,
  "chromium.prelaunch.ready": () => "",
  "chromium.ready": () => ""
};

function logBrowserEvent(label, rawPayload) {
  // Endpoint URLs can carry credentials (`?key=`); never print them.
  const payload = redactUrlKeys(rawPayload);
  const emoji = BROWSER_LOG_EMOJI[label] || "●";
  const readable = BROWSER_LOG_LABEL[label] || label;
  const fmt = BROWSER_LOG_FMT[label];

  if (fmt) {
    const extra = fmt(payload || {});
    console.error(`${emoji}  ${readable}${extra ? "  " + extra : ""}`);
    return;
  }

  if (!payload || typeof payload !== "object") {
    const suffix = payload === undefined ? "" : `  ${String(payload)}`;
    console.error(`${emoji}  ${readable}${suffix}`);
    return;
  }

  const extra = Object.entries(payload)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" ");
  console.error(`${emoji}  ${readable}${extra ? "  " + extra : ""}`);
}

function isLockError(error) {
  const message = String(error?.message || "").toLowerCase();
  return (
    message.includes("singleton") ||
    message.includes("already in use") ||
    message.includes("profile") ||
    message.includes("processsingleton") ||
    message.includes("lock")
  );
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function removeIfExists(targetPath) {
  if (await fileExists(targetPath)) {
    await fs.rm(targetPath, { force: true, recursive: true });
  }
}

export class BrowserManager {
  constructor(config) {
    this.config = config;

    // Chromium (the only built-in browser)
    this.browser = null;
    this.launching = null;
    this.tempProfileDir = null;
    this.keepAlivePage = null;
    this.prelaunchPromise = null;

    // Add-on browser state (keyed by `addon_${name}`) — lazy CDP connections
    this._addOnState = new Map();

    // Dedicated Chromium instances launched per external /cdp session
    // (plan 55 §2.3 — fresh, isolated, navigator-owned, closed on disconnect).
    // Map of browser -> temp profile dir, so shutdown() can reap strays.
    this._sharedBrowsers = new Map();

    // Lightweight CDP reachability cache (name -> { at, reachable }) — lets
    // /health report lazy (never puppeteer-connected) CDP browsers as online
    // when their /json/list endpoint answers, without holding a connection.
    this._cdpProbeCache = new Map();

    // Shared
    this.engineWorkingWindows = new Map();
    this.pageSlotsInUse = 0;
    this.pageSlotWaiters = [];
    this._instanceStatCache = null;
    this._instanceStatFlight = null;
  }

  async ensureKeepAlivePage(browser) {
    const activeBrowser = browser || (await this.getBrowser());

    if (this.keepAlivePage && !this.keepAlivePage.isClosed()) {
      return this.keepAlivePage;
    }

    const pages = await activeBrowser.pages();
    const existing = pages.find((item) => !item.isClosed());
    if (existing) {
      this.keepAlivePage = existing;
      return existing;
    }

    const page = await this.createWindowPage(activeBrowser);
    await page.goto(this.config.startupUrl, {
      waitUntil: "domcontentloaded",
      timeout: this.config.browserOpTimeoutMs
    });
    this.keepAlivePage = page;
    return page;
  }

  async acquirePageSlot({ signal, timeoutMs = null } = {}) {
    if (signal?.aborted) {
      throw signal.reason || new Error("Page slot acquisition aborted");
    }
    if (this.pageSlotsInUse < this.config.maxConcurrentPageOps) {
      this.pageSlotsInUse += 1;
      return;
    }

    const bindTimeoutMs = Math.max(
      1000,
      Number(timeoutMs) || Number(this.config.browserOpTimeoutMs) || 60000
    );

    await new Promise((resolve, reject) => {
      let queueTimer = null;
      const fail = (error) => {
        clearTimeout(queueTimer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      };
      const waiter = {
        settled: false,
        grant: () => {
          if (waiter.settled || signal?.aborted) return false;
          waiter.settled = true;
          clearTimeout(queueTimer);
          signal?.removeEventListener("abort", onAbort);
          this.pageSlotsInUse += 1;
          resolve();
          return true;
        }
      };
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const index = this.pageSlotWaiters.indexOf(waiter);
        if (index !== -1) this.pageSlotWaiters.splice(index, 1);
        fail(signal.reason || new Error("Page slot acquisition aborted"));
      };
      const onQueueTimeout = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const index = this.pageSlotWaiters.indexOf(waiter);
        if (index !== -1) this.pageSlotWaiters.splice(index, 1);
        const err = new Error(
          `Page slot acquisition timed out after ${bindTimeoutMs}ms — the operation NEVER STARTED. ` +
          `The page-op queue is saturated (${this.pageSlotsInUse}/${this.config.maxConcurrentPageOps} slots in use, ` +
          `${this.pageSlotWaiters.length} still queued). This is a recoverable, retry-safe condition: ` +
          `wait a few seconds and re-run the same call.`
        );
        err.code = "PAGE_SLOT_ACQUISITION_TIMEOUT";
        err.stage = "page_slot_acquisition";
        err.retrySafe = true;
        fail(err);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pageSlotWaiters.push(waiter);
      if (signal?.aborted) onAbort();
      else queueTimer = setTimeout(onQueueTimeout, bindTimeoutMs);
    });
  }

  grantPageSlotWaiters() {
    while (this.pageSlotsInUse < this.config.maxConcurrentPageOps && this.pageSlotWaiters.length) {
      const next = this.pageSlotWaiters.shift();
      if (typeof next === "function") {
        next();
        break;
      }
      next?.grant?.();
    }
  }

  releasePageSlot() {
    if (this.pageSlotsInUse > 0) {
      this.pageSlotsInUse -= 1;
    }

    this.grantPageSlotWaiters();
  }

  /**
   * Run `task` holding one page slot. An abort rejects the CALLER at once,
   * but the slot is released only when the task itself settles: a task that
   * keeps running after its caller gave up still holds a page, and freeing
   * its slot early let the page limit be exceeded. Every task settles
   * (page ops are bounded by their own timeouts), so the slot never leaks.
   */
  async withPageSlot(task, { signal, timeoutMs = null } = {}) {
    await this.acquirePageSlot({ signal, timeoutMs });
    if (signal?.aborted) {
      this.releasePageSlot();
      throw signal.reason || new Error("Page operation aborted");
    }
    const taskPromise = Promise.resolve().then(task);
    taskPromise.then(() => this.releasePageSlot(), () => this.releasePageSlot());
    if (!signal) return await taskPromise;
    let onAbort;
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason || new Error("Page operation aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      return await Promise.race([taskPromise, abortPromise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  getEnginePool(engine) {
    const key = String(engine || "").trim().toLowerCase() || "default";
    let pool = this.engineWorkingWindows.get(key);
    if (!pool) {
      pool = { engine: key, windows: [], waiters: [] };
      this.engineWorkingWindows.set(key, pool);
    }
    return pool;
  }

  wakeSearchWaiter(pool) {
    const next = pool?.waiters.shift();
    if (next) next();
  }

  clearSearchWindows() {
    // All search windows pool on Chromium; a browser disconnect invalidates them all.
    for (const pool of this.engineWorkingWindows.values()) {
      const hadWindows = pool.windows.length > 0;
      pool.windows = [];
      if (hadWindows) this.wakeSearchWaiter(pool);
    }
  }

  buildWindowStats(engine) {
    const scoped = engine ? this.getEnginePool(engine) : null;
    if (scoped) {
      this.pruneClosedWindows(scoped);
    }

    const byEngine = {};
    let totalOpen = 0;
    let totalInUse = 0;
    let totalPending = 0;
    let totalWaiters = 0;

    for (const [name, pool] of this.engineWorkingWindows.entries()) {
      this.pruneClosedWindows(pool);
      const open = pool.windows.length;
      const inUse = pool.windows.filter((entry) => entry.inUse).length;
      const pending = pool.windows.filter((entry) => entry.pending).length;
      const waiters = pool.waiters.length;
      byEngine[name] = { open, inUse, pending, waiters };
      totalOpen += open;
      totalInUse += inUse;
      totalPending += pending;
      totalWaiters += waiters;
    }

    return {
      totalOpen,
      totalInUse,
      totalPending,
      totalWaiters,
      byEngine,
      pageSlots: {
        inUse: this.pageSlotsInUse,
        queued: this.pageSlotWaiters.length,
        max: this.config.maxConcurrentPageOps
      }
    };
  }

  logWindowEvent(label, engine, extra = {}) {
    logBrowserEvent(label, {
      engine,
      ...extra,
      stats: this.buildWindowStats()
    });
  }

  pruneClosedWindows(pool) {
    pool.windows = pool.windows.filter(
      (entry) => entry?.pending || (entry?.page && !entry.page.isClosed())
    );
  }

  async trimIdleWindows(pool, keepCount) {
    this.pruneClosedWindows(pool);

    while (pool.windows.length > keepCount) {
      const idle = pool.windows.find((entry) => !entry.pending && !entry.inUse);
      if (!idle) break;

      pool.windows = pool.windows.filter((entry) => entry !== idle);
      try {
        if (idle.page && !idle.page.isClosed()) {
          await idle.page.close();
          this.logWindowEvent("search.window.closed", pool.engine, { reason: "trim_idle", persistent: Boolean(idle.persistent) });
        }
      } catch {
        // ignore window close errors
      }
    }
  }

  async ensureProfileBase() {
    await fs.mkdir(this.config.chromeUserDataDir, { recursive: true });
  }

  async clearKnownLockFiles(userDataDir) {
    const profileDirPath = path.join(userDataDir, this.config.chromeProfileDir);
    for (const lockFile of LOCK_FILES) {
      await removeIfExists(path.join(userDataDir, lockFile));
      await removeIfExists(path.join(profileDirPath, lockFile));
    }
  }

  async cloneProfileDir(sourceDir) {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "chrome-profile-clone-"));
    await fs.cp(sourceDir, tempDir, {
      recursive: true,
      force: true,
      filter: (src) => {
        const base = path.basename(src);
        if (CLONE_EXCLUDE_NAMES.has(base)) return false;
        if (CLONE_EXCLUDE_DIRS.has(base)) return false;
        return true;
      }
    });

    if (this.config.chromeProfileDir !== "Default") {
      const sourceProfilePath = path.join(tempDir, this.config.chromeProfileDir);
      const defaultProfilePath = path.join(tempDir, "Default");
      if (await fileExists(sourceProfilePath)) {
        await fs.rm(defaultProfilePath, { recursive: true, force: true });
        await fs.cp(sourceProfilePath, defaultProfilePath, { recursive: true, force: true });
      }
    }

    return tempDir;
  }

  buildLaunchArgs(profileDir) {
    return [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--window-size=${MONITOR_WIDTH},${MONITOR_HEIGHT}`,
      `--profile-directory=${profileDir}`
    ];
  }

  async launchBrowser(userDataDir, profileDir = this.config.chromeProfileDir) {
    const browser = await puppeteer.launch({
      executablePath: this.config.chromePath,
      headless: this.config.headless,
      userDataDir,
      args: this.buildLaunchArgs(profileDir),
      defaultViewport: {
        width: MONITOR_WIDTH,
        height: MONITOR_HEIGHT,
        deviceScaleFactor: 1
      },
      timeout: this.config.browserOpTimeoutMs
    });

    try {
      await this.ensureKeepAlivePage(browser);
    } catch {
      // ignore initial page setup errors
    }

    browser.on("disconnected", () => {
      this.browser = null;
      this.launching = null;
      this.clearSearchWindows();
      this.keepAlivePage = null;
      this.prelaunchPromise = null;
    });

    logBrowserEvent("chromium.ready", { reason: "on_demand" });
    return browser;
  }

  async launchWithRecovery() {
    await this.ensureProfileBase();

    try {
      return await this.launchBrowser(this.config.chromeUserDataDir);
    } catch (firstError) {
      if (!isLockError(firstError)) throw firstError;

      await this.clearKnownLockFiles(this.config.chromeUserDataDir);

      try {
        return await this.launchBrowser(this.config.chromeUserDataDir);
      } catch (secondError) {
        if (!isLockError(secondError)) throw secondError;

        const clonedDir = await this.cloneProfileDir(this.config.chromeUserDataDir);
        this.tempProfileDir = clonedDir;
        return this.launchBrowser(clonedDir, "Default");
      }
    }
  }

  async getBrowser() {
    if (this.browser && this.browser.connected) return this.browser;
    if (this.launching) return this.launching;

    console.error("⏳  Starting Chromium...");
    this.launching = this.launchWithRecovery();

    try {
      this.browser = await this.launching;
      return this.browser;
    } finally {
      this.launching = null;
    }
  }

  /**
   * Launch a fresh, dedicated Chromium for one external /cdp session
   * (plan 55 §2.3 — inbuilt isolation). Unlike getBrowser(), this never
   * touches the shared internal instance: the external client gets its own
   * browser process + profile dir and cannot see/close navigator's own
   * search/fetch tabs. Navigator owns the instance — call
   * closeSharedBrowser() (or browser.close()) when the session ends.
   * Tracked in _sharedBrowsers so shutdown() can reap strays.
   * @returns {Promise<import("puppeteer-core").Browser>} the dedicated browser
   */
  async createSharedBrowser() {
    const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), "navigator-shared-"));
    const browser = await puppeteer.launch({
      executablePath: this.config.chromePath,
      headless: this.config.headless,
      userDataDir: profileDir,
      args: this.buildLaunchArgs("Default"),
      defaultViewport: {
        width: MONITOR_WIDTH,
        height: MONITOR_HEIGHT,
        deviceScaleFactor: 1
      },
      timeout: this.config.browserOpTimeoutMs
    });
    this._sharedBrowsers.set(browser, profileDir);
    browser.once("disconnected", () => this.closeSharedBrowser(browser).catch(() => {}));
    logBrowserEvent("chromium.shared-ready", { profileDir });
    return browser;
  }

  /**
   * Close a browser created by createSharedBrowser() and reap its temp
   * profile dir. Safe to call twice; never touches the shared internal
   * instance or add-on connections.
   */
  async closeSharedBrowser(browser) {
    if (!browser) return;
    const profileDir = this._sharedBrowsers.get(browser);
    this._sharedBrowsers.delete(browser);
    try {
      if (browser.connected) await browser.close();
    } catch {
      // already gone — fall through to dir cleanup
    }
    if (profileDir) {
      try {
        await fs.rm(profileDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }

  async createWindowPage(browser) {
    let lastError;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      let session = null;

      try {
        const pages = await browser.pages();
        const openerPage =
          (this.keepAlivePage && !this.keepAlivePage.isClosed() && this.keepAlivePage) ||
          pages.find((page) => !page.isClosed()) ||
          null;
        const openerTarget = openerPage ? openerPage.target() : browser.target();
        session = await openerTarget.createCDPSession();
        const created = await session.send("Target.createTarget", {
          url: "about:blank",
          newWindow: true
        });
        const expectedTargetId = String(created?.targetId || "");
        if (!expectedTargetId) {
          throw new Error("Browser target is not found");
        }

        const deadline = Date.now() + Math.min(this.config.browserOpTimeoutMs, 20000);
        while (Date.now() < deadline) {
          const targets = browser.targets().filter((candidate) => candidate.type() === "page");
          for (const target of targets) {
            const targetId = String(target?._targetId || target?._targetInfo?.targetId || "");
            if (targetId !== expectedTargetId) continue;

            const page = await target.page();
            if (page && !page.isClosed()) {
              return page;
            }
          }

          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        throw new Error("Browser target is not found");
      } catch (error) {
        lastError = error;
      } finally {
        if (session) {
          try {
            await session.detach();
          } catch {
            // ignore session detach errors
          }
        }
      }
    }

    throw lastError || new Error("Browser target is not found");
  }

  /**
   * Effective add-on list = configured add-ons (config order, roles honored)
   * + registry navigator-cdp entries (pre-declared merged by name, dynamic
   * registrations appended with role ["default"]) + relay status for each.
   * This is the single source the routing decision and every status surface
   * read from — never iterate config.browsers directly for add-on routing.
   */
  _effectiveAddOns() {
    return relayServer.getStatusEntries(this.config.browsers);
  }

  _findAddOnByName(name) {
    if (!name) return null;
    const lower = String(name).toLowerCase();
    return this._effectiveAddOns().find((b) => b.name.toLowerCase() === lower) || null;
  }

  /**
   * Per-operation timeout for a named browser, relay-aware. Unknown/built-in
   * names resolve to the headless baseline. Call sites that already know which
   * browser they are on should use this rather than reading
   * config.browserOpTimeoutMs directly, so the multiplier cannot be forgotten.
   */
  opTimeoutMs(name) {
    const entry = this._findAddOnByName(name);
    return browserOpTimeoutMs(entry?.type, this.config);
  }

  /** ownership ("user" | "agent") for a named browser — default "agent". */
  ownershipOf(name) {
    return browserOwnership(this._findAddOnByName(name)?.type);
  }

  /**
   * Open one page on a connected add-on browser. A relay (navigator-cdp) page
   * is a tab in the user's own window. Every other add-on page is an agent
   * page and gets its OWN window, like the built-in's createWindowPage: tabs
   * sharing a window hide each other (visibilityState "hidden", timers
   * throttled to 1/s, requestAnimationFrame never fires), so only the newest
   * tab would behave like a real foreground page.
   */
  _openAddOnPage(browser, addOnEntry) {
    return addOnEntry.type === "navigator-cdp" ? browser.newPage() : browser.newPage({ type: "window" });
  }

  async _connectAddOnPage(addOnEntry) {
    const browser = await this._ensureAddOnConnection(addOnEntry);
    try {
      return await this._openAddOnPage(browser, addOnEntry);
    } catch (err) {
      const msg = String(err?.message || "");
      if (!msg.includes("TargetAlreadyLoaded")) throw err;
      // Lightpanda (and similar single-tab CDP browsers) can only hold one
      // usable page (+ the pinned about:blank). The second Target.createTarget
      // fails with TargetAlreadyLoaded until a previous page is closed. Evict
      // the oldest non-blank page to free a slot, then retry once.
      console.error(`⚠️  ${addOnEntry.name} TargetAlreadyLoaded — evicting oldest page to free a slot`);
      let evicted = false;
      try {
        const pages = await browser.pages();
        for (const p of pages) {
          if (p.isClosed()) continue;
          let url = "";
          try { url = p.url(); } catch {}
          if (url === "about:blank") continue;
          try {
            await p.close();
            evicted = true;
            console.error(`🔄  ${addOnEntry.name} evicted page ${url || "<no url>"} to make room`);
            break;
          } catch {}
        }
        if (!evicted) {
          // Fallback: try any page (lightpanda's blank cannot be closed, so
          // this will still fail and we surface the original error)
          for (const p of pages) {
            if (p.isClosed()) continue;
            try {
              await p.close();
              evicted = true;
              break;
            } catch {}
          }
        }
        if (!evicted) throw new Error("no evictable page found");
      } catch (evictErr) {
        console.error(`⚠️  ${addOnEntry.name} eviction failed: ${String(evictErr?.message || evictErr)}`);
        throw err;
      }
      return await this._openAddOnPage(browser, addOnEntry);
    }
  }

  /**
   * Ensure a CDP connection to an add-on exists and return the connected
   * Browser (without opening a new page). Reuses a live connection. Used by
   * both `_connectAddOnPage` and `attachToExistingTarget` (which must not open
   * a new tab when adopting an existing one).
   */
  async _ensureAddOnConnection(addOnEntry) {
    const stateKey = `addon_${addOnEntry.name}`;
    let state = this._addOnState.get(stateKey);

    // Reuse existing connection if alive
    if (state?.browser?.connected) {
      return state.browser;
    }

    // Concurrent first uses share ONE connect. Without this each caller ran
    // its own puppeteer.connect and every Browser but the last was dropped
    // from _addOnState while staying connected — a leaked gateway client.
    if (!this._addOnConnecting) this._addOnConnecting = new Map();
    const inflight = this._addOnConnecting.get(stateKey);
    if (inflight) return inflight;
    const connecting = this._connectAddOn(addOnEntry, stateKey);
    this._addOnConnecting.set(stateKey, connecting);
    const clear = () => {
      if (this._addOnConnecting.get(stateKey) === connecting) this._addOnConnecting.delete(stateKey);
    };
    connecting.then(clear, clear);
    return connecting;
  }

  async _connectAddOn(addOnEntry, stateKey) {

    // navigator-cdp add-ons dial OUR /browser/<name> CDP gateway (the extension
    // dials us over /relay); plain cdp add-ons dial their configured endpoint.
    const isRelay = addOnEntry.type === "navigator-cdp";
    const endpoint = isRelay
      ? relayServer.internalGatewayUrl(addOnEntry.name)
      : addOnEntry.cdpUrl;
    const usesHttp = !isRelay && /^https?:\/\//i.test(String(endpoint || ""));
    // Relay add-ons (navigator-cdp) are the USER's real browser window — never
    // force the 1920x1080 puppeteer default viewport onto their tabs, or every
    // adopted/created tab renders wider than their actual window (Emulation
    // device-metrics override). Connecting with defaultViewport:null lets real
    // tabs keep their natural window size. Navigator-owned browsers (chromium,
    // plain cdp like cloakbrowser/lightpanda) keep the fixed monitor viewport.
    // Bounded connect — the extension may be mid-reconnect (heartbeat timeout
    // → close → reconnect), in which case the relay's gateway accepts the ws
    // while the extension socket is still dead and the handshake stalls.
    // Without a bound, puppeteer falls through to its default protocolTimeout
    // (180s) and devtools calls wedge for minutes. Race the connect against a
    // fail-fast deadline so the caller can error and retry instead.
    const connectTimeoutMs = Math.max(1000, Math.min(Number(this.config?.browserOpTimeoutMs) || 60000, 5000));
    const connect = puppeteer.connect({
      defaultViewport: isRelay
        ? null
        : { width: MONITOR_WIDTH, height: MONITOR_HEIGHT },
      ...(usesHttp
        ? { browserURL: endpoint }
        : { browserWSEndpoint: endpoint }),
    });
    let browser;
    try {
      browser = await raceWithTimeout(
        connect,
        connectTimeoutMs,
        `Timed out connecting to add-on "${addOnEntry.name}" after ${connectTimeoutMs}ms (extension may be reconnecting)`
      );
    } catch (error) {
      // A connect that completes after the deadline is nobody's: disconnect
      // it instead of leaving a gateway client attached forever.
      Promise.resolve(connect).then((late) => { try { late?.disconnect?.(); } catch {} }, () => {});
      throw error;
    }

    // Store state (disconnect-only: never close a browser we don't own)
    this._addOnState.set(stateKey, { browser, owned: false, connected: true });

    // Track disconnection - stale connections clear themselves
    browser.on("disconnected", () => {
      if (this._addOnState.get(stateKey)?.browser === browser) {
        this._addOnState.delete(stateKey);
        logBrowserEvent("addon.disconnected", { name: addOnEntry.name });
      }
    });

    logBrowserEvent("addon.connected", { name: addOnEntry.name, cdpUrl: addOnEntry.cdpUrl });

    return browser;
  }

  _addOnConnection(name) {
    return this._addOnState.get(`addon_${name}`)?.browser || null;
  }

  /**
   * Invalidate Navigator-owned state for a browser entry by its configured
   * name. Called by the browser config lifecycle boundary when a browser has
   * been removed or its identity changed (name, type, or cdpUrl) — any stale
   * in-process handle must be dropped so the next use re-dials the CURRENT
   * endpoint, never the old one. Never closes the external browser process or
   * any user tab: only our puppeteer handle and probe cache entries.
   */
  invalidateAddOn(name) {
    if (!name) return [];
    const stateKey = `addon_${name}`;
    const state = this._addOnState.get(stateKey);
    const released = [];
    if (state?.browser) {
      try {
        state.browser.disconnect();
        released.push(`${name}: disconnected add-on handle`);
      } catch (error) {
        console.error(`⚠️  invalidateAddOn disconnect failed (${name}): ${String(error?.message || error)}`);
      }
      this._addOnState.delete(stateKey);
    }
    this._cdpProbeCache.delete(name);
    for (const [browser, info] of [...this._sharedBrowsers.entries()]) {
      if (String(info?.backend || "").toLowerCase() !== String(name).toLowerCase()) continue;
      try {
        browser.close();
        released.push(`${name}: closed shared CDP browser`);
      } catch {
        // fall through — the shared browser may already be gone
      }
      this._sharedBrowsers.delete(browser);
    }
    return released;
  }

  _isAddOnConnected(name) {
    const entry = this._findAddOnByName(name);
    if (entry && entry.type === "navigator-cdp") return entry.status === "connected";
    if (this._addOnState.get(`addon_${name}`)?.browser?.connected) return true;
    // Lazy CDP browsers hold no puppeteer connection until first use — fall
    // back to the cached /json/list reachability probe (warmed by
    // getInstanceStats) so /health doesn't report a live endpoint as offline.
    const cached = this._cdpProbeCache.get(name);
    if (cached && Date.now() - cached.at < 10000) return Boolean(cached.reachable);
    return false;
  }

  _cdpListUrl(cdpUrl) {
    const raw = String(cdpUrl || "").trim();
    if (!raw) return null;
    if (/^https?:\/\//i.test(raw)) return `${raw.replace(/\/+$/, "")}/json/list`;
    if (/^wss?:\/\//i.test(raw)) return `${raw.replace(/^ws/i, "http").replace(/\/+$/, "")}/json/list`;
    return null;
  }

  async _probeCdpTargets(entry, timeoutMs = 2000) {
    const url = this._cdpListUrl(entry?.cdpUrl);
    if (!url) throw new Error("no cdpUrl");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) throw new Error("unexpected /json/list shape");
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async _cdpStatViaHttp(entry) {
    const base = {
      backend: entry.name,
      pid: null,
      addOn: true,
      type: entry.type,
      cdpUrl: entry.cdpUrl,
      viaHttp: true
    };
    try {
      const targets = await this._probeCdpTargets(entry);
      const pages = targets.filter((t) => {
        const type = String(t?.type || "").toLowerCase();
        return type === "page" || type === "tab";
      });
      this._cdpProbeCache.set(entry.name, { at: Date.now(), reachable: true });
      return {
        ...base,
        connected: true,
        status: "connected",
        tabs: pages.length,
        openTabs: pages.map((t) => ({
          title: t.title || t.url || "Untitled page",
          url: t.url || "",
          targetId: t.id || t.targetId || null,
          lastActiveAt: null,
          closesInMs: null,
          autoClose: false
        }))
      };
    } catch {
      this._cdpProbeCache.set(entry.name, { at: Date.now(), reachable: false });
      return {
        ...base,
        connected: false,
        status: "available",
        tabs: 0,
        openTabs: []
      };
    }
  }

  /**
   * Adopt an EXISTING browser-origin tab (a real tab in the user's browser,
   * e.g. one listed by Target.getTargets as origin:"browser") so navigator's
   * devtools tooling can drive it, without opening a new tab.
   *
   * Scans every connected add-on's CDP connection for a target whose CDP
   * targetId matches `targetId`, then returns that target's Page. Interacting
   * with the page triggers the relay's on-demand Target.attachToTarget.
   *
   * @returns {Promise<{page: import("puppeteer-core").Page, backend: string} | null>}
   *   null when `targetId` doesn't match any existing tab on a connected add-on.
   */
  /**
   * Adopt an EXISTING browser-origin tab (a real tab in the user's browser,
   * e.g. one listed by Target.getTargets as origin:"browser") so navigator's
   * devtools tooling can drive it, without opening a new tab.
   *
   * Connects to the add-on, asks the relay to synthesize an attachedToTarget
   * for the tab (so puppeteer creates a managed Page), then waits for that
   * page to appear in browser.pages(). Interacting with the page drives the
   * user's real tab through the relay.
   *
   * @returns {Promise<{page: import("puppeteer-core").Page, backend: string} | null>}
   *   null when `targetId` doesn't match any existing tab on a connected add-on.
   */
  async attachToExistingTarget(targetId, { allowedBackends = null } = {}) {
    const tid = String(targetId || "").trim();
    if (!tid) return null;

    // `allowedBackends` (a Set of lower-case names, or null) is the caller's
    // per-key allow-list: browsers outside it are never searched, so adopting
    // can never attach the debugger to a tab the key may not drive.
    const allowed = allowedBackends instanceof Set ? allowedBackends : null;
    const candidates = this._effectiveAddOns().filter((b) => {
      if (allowed && !allowed.has(String(b.name || "").toLowerCase())) return false;
      if (b.type === "navigator-cdp") return b.connected || b.status === "connected";
      // Plain CDP add-ons (cloakbrowser, lightpanda) have no relay "connected"
      // status — include them when reachable (live puppeteer connection, or a
      // recent /json/list probe from getInstanceStats) so their existing tabs
      // can be adopted by raw CDP target id.
      return Boolean(b.cdpUrl) && (typeof this._isAddOnConnected !== "function" || this._isAddOnConnected(b.name));
    });
    // Track the most specific per-candidate failure so the caller can report
    // WHY adoption failed (backend + reason) instead of a bare "unknown
    // targetId", which is indistinguishable from a genuinely wrong id.
    // `notFound` stays true only while every searched browser answered "no
    // such target"; any other failure (connect, attach, timeout) means the
    // tab may well exist and adoption merely failed — callers must not
    // treat that id as free to bind to a new tab.
    let lastFailure = null;
    let notFound = true;
    for (const entry of candidates) {
      let browser;
      try {
        browser = await this._ensureAddOnConnection(entry);
      } catch {
        lastFailure = { backend: entry.name, reason: "backend connect failed" };
        notFound = false;
        continue;
      }
      if (!browser || !browser.connected) {
        lastFailure = { backend: entry.name, reason: "backend not connected" };
        notFound = false;
        continue;
      }

      const gotBackend = typeof entry.name === "string" && entry.name;

      // Relay add-ons need the extension to synthesize an attachedToTarget so
      // puppeteer creates a Page. Plain CDP add-ons auto-create Pages for their
      // existing targets on connect — no relay attach step.
      if (entry.type === "navigator-cdp") {
        const res = await relayServer.attachExistingTabToClients(
          gotBackend,
          tid
        );
        if (!res || !res.found || !res.attached) {
          if (res?.found || res?.reason !== "target not found") notFound = false;
          lastFailure = { backend: gotBackend, reason: res?.reason || "attach not available" };
          continue;
        }
      }

      // Plain CDP add-ons know all their targets on connect. An id that is not
      // among them is not on this browser — answer now instead of polling
      // pages() for the full window below.
      if (entry.type !== "navigator-cdp") {
        const known = browser.targets().some((t) => {
          try { return String(t._targetId ?? t._getTargetInfo?.()?.targetId ?? "") === tid; } catch { return false; }
        });
        if (!known) {
          lastFailure = lastFailure || { backend: gotBackend, reason: "target not found" };
          continue;
        }
      }

      // There is no public `Target.id()` in puppeteer v24 — the target id lives
      // on the internal `_targetId` field of the underlying CdpTarget, which
      // `attachExistingTabToClients` populates from the real extension targetId.
      const targetIdOf = (p) => {
        try { const t = p?.target?.(); if (!t) return ""; return String(t._targetId ?? ""); } catch { return ""; }
      };

      // Poll browser.pages() until the adopted page materializes.
      const deadline = Date.now() + Math.min(this.config?.browserOpTimeoutMs || 60000, 5000);
      let page = null;
      while (Date.now() < deadline) {
        try {
          // pages() waits for every target's Page to initialize, and a tab
          // stuck mid-navigation can hold that up for a minute or more — never
          // let one call outlive the polling window (plan 88 case 9).
          let pagesTimer;
          const pages = await Promise.race([
            browser.pages(),
            new Promise((_, reject) => { pagesTimer = setTimeout(() => reject(new Error("pages() timed out")), Math.max(50, deadline - Date.now())); })
          ]).finally(() => clearTimeout(pagesTimer));
          // Match on the CDP target id, not URL — the user frequently has several
          // tabs open to the same page (e.g. multiple boniface.pe/eira tabs), so
          // URL matching would drive the wrong one. Never fall back to a wrong
          // target: wait for the exact tid to appear.
          page = pages.find((p) => !p.isClosed() && targetIdOf(p) === tid) || null;
        } catch {
          break;
        }
        if (page) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      if (page) {
        return { page, backend: gotBackend };
      }
      // The target exists (relay attached it / CDP lists it) but no Page
      // materialized in time: an adoption failure, not a missing tab.
      notFound = false;
      lastFailure = { backend: gotBackend, reason: "attached but the page did not appear in time" };
    }

    return lastFailure ? { page: null, backend: lastFailure.backend, failure: lastFailure.reason, notFound } : null;
  }

  async _newChromiumPage() {
    const browser = await this.getBrowser();
    await this.ensureKeepAlivePage(browser);
    const page = await this.createWindowPage(browser);

    await page.setUserAgent(this.config.userAgent);
    page.setDefaultNavigationTimeout(this.config.browserOpTimeoutMs);
    page.setDefaultTimeout(this.config.browserOpTimeoutMs);
    return page;
  }

  /**
   * A search-engine page on the `search`-role browser. Role resolution (and
   * the add-on page creation path, own window per page) is
   * resolveBrowserParam's; a down role browser falls back to Chromium.
   */
  async _newSearchPage() {
    const { page } = await resolveBrowserParam({}, this.config, this, { roles: ["search"] });
    page.setDefaultNavigationTimeout(this.config.browserOpTimeoutMs);
    page.setDefaultTimeout(this.config.browserOpTimeoutMs);
    return page;
  }

  async newPage(options = {}) {
    // Explicit browser name wins. "chromium" → the built-in; any other name
    // must be a configured add-on entry. Unknown names throw.
    if (options?.browser) {
      if (options.browser === "chromium") return this._newChromiumPage();
      const addOn = this._findAddOnByName(options.browser);
      if (!addOn) {
        throw new Error(
          `unknown browser "${options.browser}" — add a BROWSERS entry with a cdpUrl for it`
        );
      }
      return this._connectAddOnPage(addOn);
    }

    // Search engines run on the browser holding the `search` role (BROWSERS
    // order), falling back to Chromium. API engines never open a page —
    // `_poolEngine(engine)` returns null for them.
    if (options?.engine) {
      return this._newSearchPage();
    }

    // No browser and no engine → Chromium (always present).
    return this._newChromiumPage();
  }

  _poolEngine(engine) {
    // Every browser engine pools on Chromium. API engines → null (no page).
    const lower = (engine || "").toLowerCase();
    return getEngineMetadata(lower)?.pool === "engine" ? lower : null;
  }

  _poolMaxWindows(poolEngine) {
    return this.config.searchMaxWorkingWindows;
  }

  async ensureMinWorkingWindows(engine, { startupUrl, waitUntil = "domcontentloaded", label, reason = "cold_start" } = {}) {
    const lower = (engine || "").toLowerCase();
    const poolEngine = this._poolEngine(lower);
    const pool = this.getEnginePool(poolEngine);
    this.pruneClosedWindows(pool);
    // Plan 60 S9: a warmup run tracks the pool's retire epoch so a route
    // dropped from the warmup list while its window is still being created
    // discards that window instead of resurrecting it. Cold-start runs are
    // never cancelled — a drop from warmup does not stop real searches.
    const warmEpoch = reason === "warmup" ? (pool.retireEpoch || 0) : null;

    const minWindows = this.config.searchKeepMinWorkingWindows;
    const maxWindows = this._poolMaxWindows(poolEngine);
    const target = Math.min(minWindows, maxWindows);
    const missing = Math.max(0, target - pool.windows.length);

    for (let index = 0; index < missing; index += 1) {
      const entry = {
        page: null,
        inUse: false,
        persistent: true,
        pending: true,
        engine: poolEngine
      };
      pool.windows.push(entry);

      try {
        const page = await this.newPage({ engine: lower });
        entry.page = page;
        entry.pending = false;

        page.on("close", () => {
          const activePool = this.getEnginePool(entry.engine);
          activePool.windows = activePool.windows.filter((item) => item.page !== page);
          this.wakeSearchWaiter(activePool);
        });

        if (startupUrl) {
          await page.goto(startupUrl, {
            waitUntil,
            timeout: this.config.browserOpTimeoutMs
          });
        }
        if (warmEpoch !== null && pool.retireEpoch !== warmEpoch) {
          pool.windows = pool.windows.filter((item) => item !== entry);
          try {
            await page.close();
          } catch {
            // ignore window close errors
          }
          this.logWindowEvent("search.window.closed", entry.engine, { reason: "warmup_retired", persistent: true });
          return;
        }
        this.logWindowEvent("search.window.opened", label || entry.engine, { reason, persistent: true });
      } catch (error) {
        pool.windows = pool.windows.filter((item) => item !== entry);
        this.wakeSearchWaiter(pool);
        throw error;
      }
    }
  }

  async acquireSearchWindow(engine, { startupUrl, waitUntil = "domcontentloaded" } = {}) {
    if (this.prelaunchPromise) {
      await this.prelaunchPromise.catch(() => {
        // ignore prelaunch errors; search path will attempt normal creation
      });
    }

    const poolEngine = this._poolEngine(engine);
    await this.ensureMinWorkingWindows(engine, {
      startupUrl,
      waitUntil,
      label: engine,
      reason: "cold_start"
    });
    const pool = this.getEnginePool(poolEngine);

    while (true) {
      this.pruneClosedWindows(pool);
      const idle = pool.windows.find((entry) => !entry.pending && !entry.inUse && !entry.retired);
      if (idle) {
        idle.inUse = true;
        return idle.page;
      }

      if (pool.windows.length < this._poolMaxWindows(poolEngine)) {
        const entry = {
          page: null,
          inUse: true,
          persistent: false,
          pending: true,
          engine: poolEngine
        };
        pool.windows.push(entry);
        try {
          const page = await this.newPage({ engine });
          entry.page = page;
          entry.pending = false;

          page.on("close", () => {
            const activePool = this.getEnginePool(entry.engine);
            activePool.windows = activePool.windows.filter((item) => item.page !== page);
            this.wakeSearchWaiter(activePool);
          });

          if (startupUrl) {
            await page.goto(startupUrl, {
              waitUntil,
              timeout: this.config.browserOpTimeoutMs
            });
          }
          this.logWindowEvent("search.window.opened", engine, { reason: "on_demand", persistent: false });
          return page;
        } catch (error) {
          pool.windows = pool.windows.filter((item) => item !== entry);
          this.wakeSearchWaiter(pool);
          throw error;
        }
      }

      await new Promise((resolve) => {
        pool.waiters.push(resolve);
      });
    }
  }

  async releaseSearchWindow(engine, page) {
    const poolEngine = this._poolEngine(engine);
    const pool = this.getEnginePool(poolEngine);
    this.pruneClosedWindows(pool);
    const entry = pool.windows.find((item) => item.page === page);
    if (!entry) return;

    if (entry.pending || !entry.page || entry.page.isClosed()) {
      pool.windows = pool.windows.filter((item) => item !== entry);
    } else if (entry.retired) {
      // Plan 60 S9: a route dropped from the warmup list closes on release
      // instead of being retained as a warm window.
      pool.windows = pool.windows.filter((item) => item !== entry);
      try {
        await entry.page.close();
        this.logWindowEvent("search.window.closed", entry.engine, { reason: "warmup_retired", persistent: Boolean(entry.persistent) });
      } catch {
        // ignore window close errors
      }
    } else if (!entry.persistent && pool.windows.length > this.config.searchKeepMinWorkingWindows) {
      pool.windows = pool.windows.filter((item) => item !== entry);
      try {
        await entry.page.close();
        this.logWindowEvent("search.window.closed", entry.engine, { reason: "release_over_min", persistent: false });
      } catch {
        // ignore window close errors
      }
    } else {
      entry.inUse = false;
      if (pool.windows.filter((item) => item.persistent).length < this.config.searchKeepMinWorkingWindows) {
        entry.persistent = true;
      }
    }

    if (!pool.waiters.length) {
      await this.trimIdleWindows(pool, this.config.searchKeepMinWorkingWindows);
    }

    this.wakeSearchWaiter(pool);
  }

  // Plan 60 S9: a hot warmup-list edit converges the pools to the restart
  // result — newly listed browser routes warm their windows immediately
  // (same prelaunch gate + browser-driver filter as startup), and dropped
  // routes retire: idle windows close now, in-use ones close on release, and
  // a warmup creation still in flight sees the retire epoch and discards its
  // window instead of resurrecting it.
  async applyWarmupListChange({ added = [], removed = [] } = {}) {
    const normalize = (list) => [...new Set(
      (Array.isArray(list) ? list : [])
        .map((engine) => String(engine).trim().toLowerCase())
        .filter(Boolean)
    )];
    const addList = normalize(added);
    const removeList = normalize(removed);
    for (const engine of removeList) {
      await this.retireSearchWindows(engine);
    }
    const warm = getBrowserWarmupEngines(addList);
    if (!warm.length || !this.config.prelaunchBrowser) return;
    await this.prelaunchIfConfigured().catch(() => {
      // ignore prelaunch errors; a later search warms its own windows
    });
    await Promise.allSettled(warm.map((engine) => this.ensureMinWorkingWindows(engine, {
      startupUrl: getEngineMetadata(engine)?.homeUrl || "about:blank",
      waitUntil: "domcontentloaded",
      reason: "warmup"
    })));
  }

  async retireSearchWindows(engine) {
    const poolEngine = this._poolEngine(engine);
    if (!poolEngine) return;
    const pool = this.engineWorkingWindows.get(poolEngine);
    if (!pool) return;
    pool.retireEpoch = (pool.retireEpoch || 0) + 1;
    this.pruneClosedWindows(pool);
    for (const entry of pool.windows) entry.retired = true;
    const idle = pool.windows.filter((entry) => !entry.pending && !entry.inUse);
    pool.windows = pool.windows.filter((entry) => !idle.includes(entry));
    for (const entry of idle) {
      try {
        if (entry.page && !entry.page.isClosed()) {
          await entry.page.close();
          this.logWindowEvent("search.window.closed", pool.engine, { reason: "warmup_retired", persistent: Boolean(entry.persistent) });
        }
      } catch {
        // ignore window close errors
      }
    }
    this.wakeSearchWaiter(pool);
  }

  async getHealth() {
    const pools = {};
    let totalSearchWindows = 0;

    for (const [engine, pool] of this.engineWorkingWindows.entries()) {
      this.pruneClosedWindows(pool);
      const total = pool.windows.length;
      const inUse = pool.windows.filter((entry) => entry.inUse).length;
      const pending = pool.windows.filter((entry) => entry.pending).length;
      const persistent = pool.windows.filter((entry) => entry.persistent).length;
      totalSearchWindows += total;
      pools[engine] = { total, inUse, pending, persistent };
    }

    return {
      ok: true,
      backend: this.config.defaultBackend,
      browserConnected: Boolean(this.browser?.connected),
      headless: this.config.headless,
      enableDevtoolsMcp: this.config.enableDevtoolsMcp,
      userDataDir: this.config.chromeUserDataDir,
      profileDir: this.config.chromeProfileDir,
      searchRouteWarmupEngines: this.config.searchRouteWarmupEngines,
      searchWindows: {
        total: totalSearchWindows,
        byEngine: pools
      },
      pageLimiter: {
        maxConcurrentPageOps: this.config.maxConcurrentPageOps,
        inUse: this.pageSlotsInUse,
        queued: this.pageSlotWaiters.length
      },
      browsers: (() => {
        const effective = this._effectiveAddOns();
        const effectiveByName = new Map(effective.map((b) => [b.name, b]));
        const ordered = [];
        for (const cfg of this.config.browsers) {
          if (!cfg.addOn) {
            // Inbuilt (chromium) — same row format as CDP/relay, only Forget is absent
            ordered.push({
              name: cfg.name,
              role: cfg.role,
              type: cfg.type || "inbuilt",
              plugin: cfg.plugin || "auto",
              configured: true,
              status: this.browser?.connected ? "connected" : "disconnected",
              paired: undefined,
              connected: Boolean(this.browser?.connected),
              cdpUrl: null,
              relayWsUrl: undefined,
              pin: undefined,
              pinExpiresAt: undefined,
              extensionVersion: undefined,
              bidiOrigin: undefined
            });
          } else {
            const eff = effectiveByName.get(cfg.name);
            if (eff) ordered.push(eff);
            // configured relay that is unpaired+disconnected is intentionally hidden by getStatusEntries — skip
          }
        }
        // Dynamic relay registrations (not in BROWSERS) are appended after configured order
        for (const eff of effective) {
          if (!this.config.browsers.some((c) => c.name === eff.name)) ordered.push(eff);
        }
        // Normalize to the health shape (connected/pin/etc. already on eff; inbuilt synthesized above)
        return ordered.map((b) => ({
          name: b.name,
          role: b.role,
          type: b.type || (b.addOn ? "cdp" : "inbuilt"),
          plugin: b.plugin || "auto",
          configured: b.configured,
          status: b.status,
          paired: b.paired ?? (b.type === "navigator-cdp" ? relayServer.isPaired(b.name) : undefined),
          connected: b.type === "navigator-cdp"
            ? b.status === "connected"
            : b.type === "inbuilt"
              ? Boolean(this.browser?.connected)
              : this._isAddOnConnected(b.name),
          cdpUrl: b.cdpUrl,
          relayWsUrl: b.type === "navigator-cdp" && b.status === "connected"
            ? relayServer.gatewayWsUrl(b.name)
            : undefined,
          pin: b.pin ?? undefined,
          pinExpiresAt: b.pinExpiresAt ?? undefined,
          extensionVersion: b.extensionVersion ?? undefined,
          bidiOrigin: b.bidiOrigin ?? undefined
        }));
      })(),
      addOns: this._buildAddOnHealth(),
      relay: this.getRelaySummary()
    };
  }

  _buildAddOnHealth() {
    const result = {};
    for (const entry of this._effectiveAddOns()) {
      result[entry.name] = {
        type: entry.type,
        status: entry.status,
        connected: entry.type === "navigator-cdp"
          ? entry.status === "connected"
          : this._isAddOnConnected(entry.name),
        cdpUrl: entry.cdpUrl,
        role: entry.role,
        // The browser's own words, when it wrote any (relay browsers only).
        description: entry.description || "",
      };
    }
    return result;
  }

  getRelaySummary() {
    const entries = this._effectiveAddOns().filter((e) => e.type === "navigator-cdp");
    return {
      pending: entries.filter((e) => e.status === "auth_pending").map(this._relaySummaryItem),
      connected: entries.filter((e) => e.status === "connected").map(this._relaySummaryItem)
    };
  }

  _relaySummaryItem(entry) {
    return {
      name: entry.name,
      plugin: entry.plugin,
      status: entry.status,
      pin: entry.pin ?? undefined,
      pinExpiresAt: entry.pinExpiresAt ?? undefined,
      connectedAt: entry.connectedAt ?? undefined,
      extensionVersion: entry.extensionVersion ?? undefined,
      bidiOrigin: entry.bidiOrigin ?? undefined,
      description: entry.description || "",
      wsUrl: relayServer.gatewayWsUrl(entry.name)
    };
  }

  async getInstanceStats() {
    // Built-in instances (chromium) plus each effective add-on. navigator-cdp
    // entries report directly from the relay registry (no puppet connection
    // needed until a page tool actually drives them); plain cdp add-ons are
    // lazily connected and report via their puppet Browser.
    //
    // A single round costs one CDP fan-out per backend (refreshTabList alone
    // is bounded by GATEWAY_WAIT_MS) and routinely exceeds the console/CLI
    // poll intervals — so concurrent callers share one in-flight round and
    // rapid sequential callers share a short-TTL snapshot instead of each
    // triggering their own round.
    const now = Date.now();
    if (this._instanceStatCache && now - this._instanceStatCache.at < 2000) {
      return this._instanceStatCache.stats;
    }
    if (this._instanceStatFlight) {
      return this._instanceStatFlight;
    }
    this._instanceStatFlight = (async () => {
      const statResults = [
        this._instanceStatWithTimeout("chromium", this.browser, { addOn: false, type: "inbuilt" })
      ];

      for (const entry of this._effectiveAddOns()) {
        if (entry.type === "navigator-cdp") {
          statResults.push(this._navigatorCdpStat(entry));
          continue;
        }
        // Plain CDP add-ons connect lazily — when no puppeteer connection is
        // held yet, report live tab counts via the lightweight /json/list
        // HTTP endpoint instead of showing a reachable browser as offline.
        const conn = this._addOnConnection(entry.name);
        if (conn?.connected) {
          statResults.push(this._instanceStatWithTimeout(
            entry.name,
            conn,
            { addOn: true, cdpUrl: entry.cdpUrl, type: entry.type }
          ));
        } else {
          statResults.push(this._cdpStatViaHttp(entry));
        }
      }

      const stats = await Promise.all(statResults);
      this._instanceStatCache = { at: Date.now(), stats };
      return stats;
    })();
    try {
      return await this._instanceStatFlight;
    } finally {
      this._instanceStatFlight = null;
    }
  }

  async _navigatorCdpStat(entry) {
    // A relay tab refresh is bounded at GATEWAY_WAIT_MS (3s), but list_browsers
    // is a discovery call the model makes to decide WHERE to work. Blocking it
    // for 3s per relay browser is the single worst latency in the tool, so
    // fail fast like the other stat paths and report a degraded-but-truthful
    // stat instead of an empty one.
    let timer;
    try {
      return await Promise.race([
        this._navigatorCdpStatUnbounded(entry),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            const live = relayServer.getEntry(entry.name);
            resolve({
              backend: entry.name,
              connected: relayServer.isConnected(entry.name),
              tabs: 0,
              openTabs: [],
              pid: null,
              type: "navigator-cdp",
              plugin: entry?.plugin || "auto",
              status: relayServer.isConnected(entry.name) ? "connected" : "disconnected",
              description: live?.description || entry?.description || "",
              extensionVersion: live?.extensionVersion,
              connectedAt: live?.connectedAt || null,
              cdpUrl: relayServer.gatewayWsUrl(entry.name),
              timedOut: true,
              note: "tab list refresh exceeded 750ms — browser state is real, tab list may be incomplete"
            });
          }, 750);
          timer.unref?.();
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async _navigatorCdpStatUnbounded(entry) {
    const live = relayServer.getEntry(entry.name);
    if (!live) {
      return {
        backend: entry.name,
        connected: false,
        tabs: 0,
        openTabs: [],
        pid: null,
        type: "navigator-cdp",
        plugin: entry.plugin || "auto",
        status: "disconnected",
        description: entry.description || "",
        cdpUrl: relayServer.gatewayWsUrl(entry.name)
      };
    }
    const conn = this._addOnConnection(entry.name);
    const isConn = relayServer.isConnected(entry.name);
    // Refresh the relay's tab list so newly user-opened tabs are visible,
    // rather than serving a stale cache. Bounded by GATEWAY_WAIT_MS (3s).
    let tabs;
    if (isConn) {
      tabs = await relayServer.refreshTabList(entry.name);
    } else {
      tabs = [];
    }
    const visible = tabs.filter((t) => isVisiblePageUrl(t.url) && isPageTargetType(t));
    return {
      backend: live.name,
      connected: isConn,
      tabs: visible.length,
      openTabs: visible.map((t) => ({
        title: t.title || "Untitled",
        url: t.url || "",
        targetId: t.targetId || null
      })),
      pid: null,
      type: "navigator-cdp",
      plugin: entry.plugin,
      status: isConn ? "connected" : live.status === "auth_pending" ? "auth_pending" : "disconnected",
      extensionVersion: live.extensionVersion,
      connectedAt: live.connectedAt || null,
      // One description per browser, surfaced on each of its tabs so the model
      // knows which group a target belongs to without a second tool call.
      description: live.description || entry.description || "",
      puppeteerClients: live.clients && live.clients.size,
      viaPuppeteer: Boolean(conn?.browser?.connected),
      cdpUrl: relayServer.gatewayWsUrl(entry.name)
    };
  }

  async _instanceStatWithTimeout(backend, instance, extra = {}) {
    let timeout;
    try {
      return await Promise.race([
        this._instanceStat(backend, instance, extra),
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve({
            backend,
            connected: Boolean(instance?.connected),
            tabs: 0,
            openTabs: [],
            pid: null,
            timedOut: true,
            ...extra
          }), 750);
          timeout.unref?.();
        })
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async _instanceStat(backend, instance, extra = {}) {
    const connected = Boolean(instance?.connected);
    let tabs = 0;
    let openTabs = [];
    let pid = null;

    if (connected) {
      try {
        const pages = await instance.pages();
        const activePages = pages.filter((page) => !page.isClosed());
        tabs = activePages.length;
        openTabs = await Promise.all(activePages.map(async (page) => {
          let title = "Untitled page";
          // Lightpanda's CDP hangs page.title() (~30s) even though
          // Runtime.evaluate works — race it so one slow title can't trip
          // the 750ms _instanceStatWithTimeout and report 0 tabs.
          try {
            let timer;
            try {
              title = await Promise.race([
                page.title(),
                new Promise((resolve) => { timer = setTimeout(() => resolve(null), 400); timer.unref?.(); }),
              ]) || title;
            } finally {
              clearTimeout(timer);
            }
          } catch {}
          let pageUrl = "";
          try { pageUrl = page.url(); } catch {}
          let targetId = null;
          try { targetId = page.target()?._targetId || null; } catch {}
          const timing = targetId ? getTabTimings(backend, targetId) : null;
          return {
            title,
            url: pageUrl,
            targetId,
            lastActiveAt: timing?.lastActiveAt ?? null,
            closesInMs: timing?.closesInMs ?? null,
            autoClose: Boolean(timing)
          };
        }));
      } catch {
        tabs = 0;
        openTabs = [];
      }
      // Transparent by design: agent-owned browsers (chromium builtin + cdp
      // add-ons) report every open page including about:blank / chrome://newtab/
      // so /stats matches the raw CDP target list. Only relay (user) listings
      // filter via isVisiblePageUrl (see _navigatorCdpStat).

      try {
        pid = instance.process()?.pid ?? null;
      } catch {
        pid = null;
      }
    }

    const status = connected
      ? (extra.status || "connected")
      : (extra.cdpUrl ? "available" : (extra.status || "disconnected"));
    return {
      backend,
      connected,
      status,
      tabs,
      openTabs,
      pid,
      ...extra,
      status
    };
  }

  async prelaunchIfConfigured() {
    if (!this.config.prelaunchBrowser) return;

    if (this.prelaunchPromise) {
      return this.prelaunchPromise;
    }

    this.prelaunchPromise = (async () => {
      // Only the built-in Chromium has a launch lifecycle; add-ons connect lazily.
      await this._prelaunchChromium();

      await Promise.allSettled(
        getBrowserWarmupEngines(this.config.searchRouteWarmupEngines).map((engine) =>
          this.ensureMinWorkingWindows(engine, {
            startupUrl: getEngineMetadata(engine)?.homeUrl || "about:blank",
            waitUntil: "domcontentloaded",
            reason: "warmup"
          })
        )
      );

      logBrowserEvent("search.warmup.ready", {
        engines: this.config.searchRouteWarmupEngines,
        minWindowsPerEngine: this.config.searchKeepMinWorkingWindows,
        maxWindowsPerEngine: this.config.searchMaxWorkingWindows,
        stats: this.buildWindowStats()
      });
    })();

    return this.prelaunchPromise;
  }

  async _prelaunchChromium() {
    const browser = await this.getBrowser();
    await this.ensureKeepAlivePage(browser);
    logBrowserEvent("chromium.prelaunch.ready", { reason: "screenshot_backend" });
  }

  async relaunchDefaultBackend(headless) {
    const previousHeadless = this.config.headless;
    this.config.headless = Boolean(headless);

    // Only the built-in Chromium is relaunched — add-ons have no launch lifecycle.
    const relaunchChromium = this.browser || [...this.engineWorkingWindows.values()].some((pool) => pool.windows.length > 0);

    try {
      if (relaunchChromium && this.browser) {
        await this.browser.close();
      }
    } catch (error) {
      logBrowserEvent("relaunch.close_failed", { error: String(error?.message || error) });
    }

    this.browser = null;
    this.launching = null;
    this.clearSearchWindows();
    this.keepAlivePage = null;
    this.prelaunchPromise = null;

    let relaunched = null;
    if (relaunchChromium || this.config.headless) {
      relaunched = await this.getBrowser();
    }
    logBrowserEvent("relaunch.ready", {
      backend: "chromium",
      headless: this.config.headless,
      previousHeadless
    });
    return {
      ok: true,
      backend: "chromium",
      relaunched: Boolean(relaunched?.connected),
      headless: this.config.headless,
    };
  }

  async shutdown() {
    // Shared-session Chromiums (plan 55, /cdp) — owned, close + reap dirs.
    for (const browser of [...this._sharedBrowsers.keys()]) {
      try {
        await this.closeSharedBrowser(browser);
      } catch {
        // ignore close errors on shutdown
      }
    }

    // Chromium shutdown (owned — close)
    if (this.browser) {
      try {
        await this.browser.close();
      } catch {
        // ignore close errors on shutdown
      }
      this.browser = null;
    }

    if (this.tempProfileDir) {
      try {
        await fs.rm(this.tempProfileDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
      this.tempProfileDir = null;
    }

    // Add-on shutdown — disconnect only (the user owns the browser process)
    for (const [stateKey, state] of this._addOnState) {
      try {
        state.browser?.disconnect();
      } catch {
        // ignore disconnect errors on shutdown
      }
    }
    this._addOnState.clear();

    this.engineWorkingWindows.clear();
    this.keepAlivePage = null;
    this.prelaunchPromise = null;
  }
}

let managerPromise;

/**
 * Resolve the browser a page tool should use, then create a page on it.
 *
 * Selection rules (Browser Selection & Rollback, plan 39):
 *   1. Explicit `browser` param — strict: "chromium" hits the built-in; any
 *      other name must be a configured add-on in `BROWSERS`. A down add-on
 *      errors the call (no silent reroute).
 *   2. No `browser` param — add-ons are tried in `BROWSERS` array order; the
 *      first that connects serves the page. Each down add-on is recorded in
 *      `rollbackNotes` and reported in the tool result.
 *   3. All add-ons down (or none configured) — Chromium (always present).
 *
 * Returns `{ page, browser, ownership, rollbackNotes }` so callers can tag the
 * result with which browser actually served the page. `ownership` is the
 * single value every relay-aware decision reads (timeouts, close grace) —
 * see `browserOpTimeoutMs()`.
 */
export async function resolveBrowserParam(args = {}, config = null, manager = null, opts = {}) {
  const mgr = manager || (await getBrowserManager());
  const cfg = config || mgr.config;
  const explicit = typeof args?.browser === "string" && args.browser.trim()
    ? String(args.browser).trim()
    : "";
  const roles = Array.isArray(opts.roles) && opts.roles.length ? new Set(opts.roles) : null;

  // Per-key MCP browser allow-list (plan 57). `allowedMcpBrowsers` is a Set of
  // browser names, or null = unrestricted. This is the single enforcement point
  // for every tool that accepts a `browser` param, so the five call sites only
  // have to thread the set through.
  const allowed = opts.allowedMcpBrowsers instanceof Set ? opts.allowedMcpBrowsers : null;
  const denied = (name) => {
    throw new Error(
      `browser "${name}" is not permitted for this API key (allowed MCP browsers: ${[...allowed].join(", ") || "none"})`,
    );
  };

  if (explicit) {
    // Fast path: refuse a disallowed explicit name before any connect work, so
    // a rejected key cannot open a page (or a relay tab) and then unwind.
    if (allowed && !allowed.has(explicit.toLowerCase())) denied(explicit);
    if (explicit === "chromium" || explicit === "Chromium") {
      return { page: await mgr._newChromiumPage(), browser: "chromium", ownership: "agent", rollbackNotes: [] };
    }
    const entry = mgr._effectiveAddOns().find((b) => b.name.toLowerCase() === explicit.toLowerCase());
    if (!entry) {
      throw new Error(`unknown browser "${explicit}" — add a BROWSERS entry with a cdpUrl or type "navigator-cdp" for it`);
    }
    if (roles && !entry.role.some((r) => roles.has(r))) {
      throw new Error(`browser "${explicit}" lacks a required role (${[...roles].join(", ")})`);
    }
    if (entry.type === "navigator-cdp" && entry.status !== "connected") {
      throw new Error(`browser "${explicit}" is ${entry.status} — pair the browser extension (PIN) before routing to it`);
    }
    try {
      const page = await mgr._connectAddOnPage(entry);
      return { page, browser: entry.name, ownership: browserOwnership(entry.type), rollbackNotes: [] };
    } catch (error) {
      const endpoint = entry.type === "navigator-cdp"
        ? relayServer.gatewayWsUrl(entry.name)
        : entry.cdpUrl;
      throw new Error(`browser "${explicit}" unreachable (${endpoint}): ${error?.message || error}`);
    }
  }

  // No explicit browser: the chain picks the first healthy add-on the key may
  // use and falls back to chromium. The chain is narrowed to the allow-list
  // BEFORE anything is opened: checking after the fact opened (and flashed) a
  // tab in a browser the key may not use — possibly the user's real window —
  // and then stopped, so allowed browsers later in the chain were never tried.
  const rollbackNotes = [];
  const candidates = mgr._effectiveAddOns()
    .filter((b) => !roles || b.role.some((r) => roles.has(r)))
    .filter((b) => !allowed || allowed.has(String(b.name || "").toLowerCase()));
  for (const entry of candidates) {
    if (entry.type === "navigator-cdp" && entry.status !== "connected") {
      rollbackNotes.push(`${entry.name}: ${entry.status}`);
      continue;
    }
    try {
      const page = await mgr._connectAddOnPage(entry);
      return { page, browser: entry.name, ownership: browserOwnership(entry.type), rollbackNotes };
    } catch {
      rollbackNotes.push(`${entry.name}: down`);
    }
  }
  if (allowed && !allowed.has("chromium")) denied("chromium");
  return { page: await mgr._newChromiumPage(), browser: "chromium", ownership: "agent", rollbackNotes };
}

export async function getBrowserManager() {
  if (!managerPromise) {
    managerPromise = loadConfig().then((config) => new BrowserManager(config));
  }
  try {
    return await managerPromise;
  } catch (error) {
    managerPromise = null;
    throw error;
  }
}
