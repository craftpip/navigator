import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("puppeteer-core", () => ({
  default: {
    launch: vi.fn(),
    connect: vi.fn(),
  },
}));

vi.mock("../src/config.js", () => ({
  loadConfig: vi.fn(),
}));

import { loadConfig } from "../src/config.js";

function makeConfig(overrides = {}) {
  return {
    chromePath: "/usr/bin/chrome",
    chromeUserDataDir: "/data/chrome",
    chromeProfileDir: "Default",
    defaultBackend: "chromium",
    browsers: [
      { name: "chromium", role: ["default"], cdpUrl: undefined, type: "inbuilt", plugin: "auto", addOn: false }
    ],
    browserOpTimeoutMs: 60000,
    headless: true,
    userAgent: "test-agent",
    navWaitUntil: "domcontentloaded",
    mcpApiPort: 1994,
    mcpApiHost: "http://localhost",
    enableHttpHealth: false,
    enableHttpMcp: false,
    enableStdioMcp: true,
    enableDevtoolsMcp: false,
    searchKeepMinWorkingWindows: 2,
    searchMaxWorkingWindows: 10,
    searchRouteCircuitOpenMs: 300000,
    openPageMaxParallel: 6,
    maxConcurrentPageOps: 30,
    humanTypingDelay: 15,
    prelaunchBrowser: true,
    enableHangRestart: false,
    hangRestartTimeoutMs: 120000,
    startupUrl: "about:blank",
    searchRouteWarmupEngines: [],
    searchEnabledEngines: null,
    screenshotPathPrefix: null,
    enableScreenshotDownloadLink: false,
    ...overrides,
  };
}

describe("BrowserManager", () => {
  let BrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("../src/browser.js");
    BrowserManager = mod.BrowserManager;
  });

  describe("constructor", () => {
    it("sets config and initializes properties", () => {
      const config = makeConfig();
      const manager = new BrowserManager(config);
      expect(manager.config).toBe(config);
      expect(manager.browser).toBeNull();
      expect(manager.launching).toBeNull();
      expect(manager.tempProfileDir).toBeNull();
      expect(manager.keepAlivePage).toBeNull();
      expect(manager.prelaunchPromise).toBeNull();
      expect(manager._addOnState instanceof Map).toBe(true);
      expect(manager.engineWorkingWindows instanceof Map).toBe(true);
      expect(manager.engineWorkingWindows.size).toBe(0);
      expect(manager.pageSlotsInUse).toBe(0);
      expect(Array.isArray(manager.pageSlotWaiters)).toBe(true);
      expect(manager.pageSlotWaiters.length).toBe(0);
    });
  });

  describe("getEnginePool", () => {
    it("creates a new pool for unknown engine", () => {
      const manager = new BrowserManager(makeConfig());
      const pool = manager.getEnginePool("google");
      expect(pool).toHaveProperty("engine", "google");
      expect(pool).toHaveProperty("windows");
      expect(Array.isArray(pool.windows)).toBe(true);
      expect(pool.windows.length).toBe(0);
    });

    it("returns same pool for same engine", () => {
      const manager = new BrowserManager(makeConfig());
      const pool1 = manager.getEnginePool("google");
      const pool2 = manager.getEnginePool("google");
      expect(pool1).toBe(pool2);
    });
  });

  describe("buildWindowStats", () => {
    it("returns empty stats when no windows exist", () => {
      const manager = new BrowserManager(makeConfig());
      const stats = manager.buildWindowStats();
      expect(stats).toHaveProperty("totalOpen", 0);
      expect(stats).toHaveProperty("totalInUse", 0);
      expect(stats).toHaveProperty("totalPending", 0);
      expect(stats).toHaveProperty("totalWaiters", 0);
      expect(stats).toHaveProperty("byEngine");
      expect(typeof stats.byEngine).toBe("object");
      expect(stats).toHaveProperty("pageSlots");
      expect(stats.pageSlots).toHaveProperty("inUse", 0);
      expect(stats.pageSlots).toHaveProperty("queued", 0);
      expect(stats.pageSlots).toHaveProperty("max", 30);
    });
  });

  describe("newPage", () => {
    it("creates a chromium page by default", async () => {
      const manager = new BrowserManager(makeConfig());
      const page = { setUserAgent: vi.fn(), setDefaultNavigationTimeout: vi.fn(), setDefaultTimeout: vi.fn() };
      manager._newChromiumPage = vi.fn().mockResolvedValue(page);
      await expect(manager.newPage({})).resolves.toBe(page);
    });

    it("dispatches an explicit chromium browser", async () => {
      const manager = new BrowserManager(makeConfig());
      const page = { setUserAgent: vi.fn(), setDefaultNavigationTimeout: vi.fn(), setDefaultTimeout: vi.fn() };
      manager._newChromiumPage = vi.fn().mockResolvedValue(page);
      await expect(manager.newPage({ browser: "chromium" })).resolves.toBe(page);
    });

    it("connects to a configured add-on by name", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "lightpanda", role: ["fetch"], cdpUrl: "http://127.0.0.1:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      const addOnPage = { id: "lp" };
      manager._connectAddOnPage = vi.fn().mockResolvedValue(addOnPage);
      await expect(manager.newPage({ browser: "lightpanda" })).resolves.toBe(addOnPage);
      expect(manager._connectAddOnPage).toHaveBeenCalledWith(expect.objectContaining({ name: "lightpanda" }));
    });

    it("throws for an unknown browser name", async () => {
      const manager = new BrowserManager(makeConfig());
      await expect(manager.newPage({ browser: "firefox" })).rejects.toThrow(/unknown browser/);
    });
  });

  describe("_poolEngine", () => {
    it("returns the engine name for engine-pool engine routes", () => {
      const manager = new BrowserManager(makeConfig());
      expect(manager._poolEngine("google")).toBe("google");
      expect(manager._poolEngine("duckduckgo")).toBe("duckduckgo");
    });

    it("returns null for shared-pool engine routes", () => {
      const manager = new BrowserManager(makeConfig());
      expect(manager._poolEngine("mojeek")).toBeNull();
      expect(manager._poolEngine("bing")).toBeNull();
    });

    it("returns null for API engines", () => {
      const manager = new BrowserManager(makeConfig());
      expect(manager._poolEngine("duckduckgo_api")).toBeNull();
    });

    it("returns null for unknown engines (no route = no window pool)", () => {
      const manager = new BrowserManager(makeConfig());
      expect(manager._poolEngine("some_engine")).toBeNull();
    });
  });

  describe("_poolMaxWindows", () => {
    it("returns searchMaxWorkingWindows", () => {
      const manager = new BrowserManager(makeConfig({ searchMaxWorkingWindows: 10 }));
      expect(manager._poolMaxWindows("google")).toBe(10);
    });
  });

  describe("add-on connections", () => {
    it("connects to an HTTP cdpUrl via browserURL (CloakBrowser style CDP server)", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "cloakbrowser", role: ["fetch", "screenshot", "devtools"], cdpUrl: "http://cloak-browser:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      const page = { fake: "page" };
      const browser = { connected: true, on: vi.fn(), newPage: vi.fn().mockResolvedValue(page) };
      const puppeteer = (await import("puppeteer-core")).default;
      puppeteer.connect = vi.fn().mockResolvedValue(browser);

      await expect(manager._connectAddOnPage(config.browsers[1])).resolves.toBe(page);

      expect(puppeteer.connect).toHaveBeenCalledWith(expect.objectContaining({
        browserURL: "http://cloak-browser:9222",
        defaultViewport: expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) })
      }));
      expect(puppeteer.connect).not.toHaveBeenCalledWith(expect.objectContaining({ browserWSEndpoint: expect.anything() }));
    });

    it("connects to a ws:// cdpUrl via browserWSEndpoint (direct browser endpoint)", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "playwright", role: ["fetch"], cdpUrl: "ws://127.0.0.1:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      const page = { fake: "page" };
      const browser = { connected: true, on: vi.fn(), newPage: vi.fn().mockResolvedValue(page) };
      const puppeteer = (await import("puppeteer-core")).default;
      puppeteer.connect = vi.fn().mockResolvedValue(browser);

      await expect(manager._connectAddOnPage(config.browsers[1])).resolves.toBe(page);

      expect(puppeteer.connect).toHaveBeenCalledWith(expect.objectContaining({
        browserWSEndpoint: "ws://127.0.0.1:9222"
      }));
      expect(puppeteer.connect).not.toHaveBeenCalledWith(expect.objectContaining({ browserURL: expect.anything() }));
    });

    it("finds an add-on by name and ignores case", () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "lightpanda", role: ["fetch"], cdpUrl: "http://127.0.0.1:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      const found = manager._findAddOnByName("lightpanda");
      expect(found).toMatchObject({
        name: "lightpanda",
        role: ["fetch"],
        cdpUrl: "http://127.0.0.1:9222",
        type: "cdp",
        configured: true
      });
      expect(manager._findAddOnByName("chromium")).toBeNull(); // built-in, not an add-on
      expect(manager._findAddOnByName("missing")).toBeNull();
    });

    it("reports connection state per add-on", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "lightpanda", role: ["fetch"], cdpUrl: "http://127.0.0.1:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      manager._addOnState.set("addon_lightpanda", { browser: { connected: true } });
      expect(manager._isAddOnConnected("lightpanda")).toBe(true);
      expect(manager._isAddOnConnected("missing")).toBe(false);
      expect(manager._addOnConnection("lightpanda")).toBeTruthy();
      expect(manager._addOnConnection("missing")).toBeNull();
    });
  });

  describe("prelaunch", () => {
    it("prelaunches only chromium", async () => {
      const manager = new BrowserManager(makeConfig({ searchRouteWarmupEngines: [] }));
      manager._prelaunchChromium = vi.fn().mockResolvedValue(undefined);
      manager.ensureMinWorkingWindows = vi.fn();

      await manager.prelaunchIfConfigured();

      expect(manager._prelaunchChromium).toHaveBeenCalledOnce();
      expect(manager.ensureMinWorkingWindows).not.toHaveBeenCalled();
    });
  });

  describe("acquireSearchWindow", () => {
    it("acquires a pooled page and preserves the engine identity", async () => {
      const manager = new BrowserManager(makeConfig({ searchKeepMinWorkingWindows: 0 }));
      const page = { isClosed: () => false, on: vi.fn() };
      manager.ensureMinWorkingWindows = vi.fn();
      manager.newPage = vi.fn().mockResolvedValue(page);

      await manager.acquireSearchWindow("google");

      expect(manager.ensureMinWorkingWindows).toHaveBeenCalledWith("google", expect.any(Object));
      expect(manager.newPage).toHaveBeenCalledWith({ engine: "google" });
      expect(manager.getEnginePool("google").windows[0].page).toBe(page);
    });

    it("wakes a queued search when its pooled page closes", async () => {
      const manager = new BrowserManager(makeConfig({
        searchKeepMinWorkingWindows: 0,
        searchMaxWorkingWindows: 1
      }));
      const handlers = new Map();
      const firstPage = {
        isClosed: () => false,
        on: vi.fn((event, handler) => handlers.set(event, handler))
      };
      const replacementPage = { isClosed: () => false, on: vi.fn() };
      manager.newPage = vi.fn()
        .mockResolvedValueOnce(firstPage)
        .mockResolvedValueOnce(replacementPage);

      await manager.acquireSearchWindow("google");
      const queued = manager.acquireSearchWindow("google");
      await Promise.resolve();
      handlers.get("close")();

      await expect(queued).resolves.toBe(replacementPage);
    });
  });

  describe("releaseSearchWindow", () => {
    it("closes the last pooled page when the retained minimum is zero", async () => {
      const manager = new BrowserManager(makeConfig({
        searchKeepMinWorkingWindows: 0,
        searchMaxWorkingWindows: 1
      }));
      const close = vi.fn().mockResolvedValue(undefined);
      const page = { isClosed: () => false, close };
      const pool = manager.getEnginePool("google");
      pool.windows.push({ page, inUse: true, pending: false, persistent: true, engine: "google" });

      await manager.releaseSearchWindow("google", page);

      expect(close).toHaveBeenCalledOnce();
      expect(pool.windows).toEqual([]);
    });
  });

  describe("warmup list hot-apply (plan 60 S9)", () => {
    it("retires dropped routes and warms newly listed ones", async () => {
      const manager = new BrowserManager(makeConfig({ prelaunchBrowser: true }));
      manager.ensureMinWorkingWindows = vi.fn().mockResolvedValue(undefined);
      manager.prelaunchIfConfigured = vi.fn().mockResolvedValue(undefined);
      const pool = manager.getEnginePool("duckduckgo");
      const idleClose = vi.fn().mockResolvedValue(undefined);
      const inUseClose = vi.fn().mockResolvedValue(undefined);
      const idlePage = { isClosed: () => false, close: idleClose };
      const inUsePage = { isClosed: () => false, close: inUseClose };
      pool.windows.push(
        { page: idlePage, inUse: false, pending: false, persistent: true, engine: "duckduckgo" },
        { page: inUsePage, inUse: true, pending: false, persistent: true, engine: "duckduckgo" }
      );

      await manager.applyWarmupListChange({ added: ["google"], removed: ["duckduckgo"] });

      // idle window closed immediately; in-use one only marked for release
      expect(idleClose).toHaveBeenCalledOnce();
      expect(inUseClose).not.toHaveBeenCalled();
      expect(pool.windows.length).toBe(1);
      expect(pool.windows[0].retired).toBe(true);
      // newly listed browser route warmed through the startup path
      expect(manager.ensureMinWorkingWindows).toHaveBeenCalledTimes(1);
      expect(manager.ensureMinWorkingWindows).toHaveBeenCalledWith("google", expect.objectContaining({ reason: "warmup" }));

      // the in-use retired window closes on release instead of being retained
      await manager.releaseSearchWindow("duckduckgo", inUsePage);
      expect(inUseClose).toHaveBeenCalledOnce();
      expect(pool.windows).toEqual([]);
    });

    it("skips retired idle windows when acquiring", async () => {
      const manager = new BrowserManager(makeConfig({ searchKeepMinWorkingWindows: 0, searchMaxWorkingWindows: 2 }));
      const retiredPage = { isClosed: () => false, close: vi.fn() };
      const freshPage = { isClosed: () => false, on: vi.fn() };
      manager.ensureMinWorkingWindows = vi.fn();
      manager.newPage = vi.fn().mockResolvedValue(freshPage);
      const pool = manager.getEnginePool("google");
      pool.windows.push({ page: retiredPage, inUse: false, pending: false, persistent: true, retired: true, engine: "google" });

      const got = await manager.acquireSearchWindow("google");

      expect(got).toBe(freshPage);
      expect(got).not.toBe(retiredPage);
      expect(retiredPage.close).not.toHaveBeenCalled();
    });

    it("discards a warmup window whose route is retired mid-create", async () => {
      const manager = new BrowserManager(makeConfig({ searchKeepMinWorkingWindows: 2 }));
      const pool = manager.getEnginePool("duckduckgo");
      const slowPage = { isClosed: () => false, close: vi.fn().mockResolvedValue(undefined), on: vi.fn() };
      let resolvePage;
      manager.newPage = vi.fn(() => new Promise((resolve) => { resolvePage = resolve; }));

      const ensurePromise = manager.ensureMinWorkingWindows("duckduckgo", { reason: "warmup" });
      await manager.retireSearchWindows("duckduckgo");
      resolvePage(slowPage);
      await ensurePromise;

      expect(slowPage.close).toHaveBeenCalledOnce();
      expect(pool.windows).toEqual([]);
    });
  });

  describe("page slot management", () => {
    it("acquirePageSlot increments when under max", async () => {
      const manager = new BrowserManager(makeConfig({ maxConcurrentPageOps: 5 }));
      await manager.acquirePageSlot();
      expect(manager.pageSlotsInUse).toBe(1);
    });

    it("releasePageSlot decrements and wakes waiters", () => {
      const manager = new BrowserManager(makeConfig());
      manager.pageSlotsInUse = 3;
      const waiter = vi.fn();
      manager.pageSlotWaiters.push(waiter);
      manager.releasePageSlot();
      expect(manager.pageSlotsInUse).toBe(2);
      expect(waiter).toHaveBeenCalled();
    });

    it("withPageSlot wraps task with acquire/release", async () => {
      const manager = new BrowserManager(makeConfig());
      const result = await manager.withPageSlot(() => "task-result");
      expect(result).toBe("task-result");
      expect(manager.pageSlotsInUse).toBe(0);
    });

    it("withPageSlot releases slot even on task failure", async () => {
      const manager = new BrowserManager(makeConfig());
      await expect(
        manager.withPageSlot(() => Promise.reject(new Error("task failed")))
      ).rejects.toThrow("task failed");
      expect(manager.pageSlotsInUse).toBe(0);
    });

    it("releasePageSlot does not go negative", () => {
      const manager = new BrowserManager(makeConfig());
      manager.releasePageSlot();
      expect(manager.pageSlotsInUse).toBe(0);
    });

    it("withPageSlot rejects with a retry-safe PAGE_SLOT_ACQUISITION_TIMEOUT when the queue is full", async () => {
      const manager = new BrowserManager(makeConfig({ browsers: [] }));
      manager.pageSlotsInUse = manager.config.maxConcurrentPageOps;
      const timeoutMs = 80;
      const err = await manager.withPageSlot(() => "never runs", { timeoutMs }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe("PAGE_SLOT_ACQUISITION_TIMEOUT");
      expect(err.stage).toBe("page_slot_acquisition");
      expect(err.retrySafe).toBe(true);
      expect(err.message).toMatch(/timed out after/);
      expect(manager.pageSlotWaiters.length).toBe(0);
    });

    it("acquirePageSlot honors abort signal even while queued", async () => {
      const manager = new BrowserManager(makeConfig({ browsers: [] }));
      manager.pageSlotsInUse = manager.config.maxConcurrentPageOps;
      const controller = new AbortController();
      const p = manager.acquirePageSlot({ signal: controller.signal, timeoutMs: 5000 }).catch((e) => e);
      controller.abort(new Error("cancelled"));
      const err = await p;
      expect(err.message).toMatch(/cancelled/);
      expect(manager.pageSlotWaiters.length).toBe(0);
      manager.pageSlotsInUse -= 1;
    });
  });

  describe("getHealth", () => {
    it("returns health object with browsers array", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "lightpanda", role: ["fetch"], cdpUrl: "http://127.0.0.1:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      manager._newChromiumPage = vi.fn();
      const health = await manager.getHealth();
      expect(health).toHaveProperty("ok", true);
      expect(health).toHaveProperty("backend", "chromium");
      expect(health).toHaveProperty("browserConnected", false);
      // Consistent row: inbuilt + CDP/relay all in same browsers array (same format, only Forget differs)
      expect(health.browsers).toHaveLength(2);
      expect(health.browsers[0]).toMatchObject({ name: "chromium", type: "inbuilt", configured: true, connected: false });
      expect(health.browsers[1]).toMatchObject({ name: "lightpanda", configured: true, connected: false, cdpUrl: "http://127.0.0.1:9222" });
      expect(health).toHaveProperty("searchWindows");
    });
  });

  describe("resolveBrowserParam", () => {
    it("serves an explicit add-on browser", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "lightpanda", role: ["fetch"], cdpUrl: "http://127.0.0.1:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      const page = { id: "lp" };
      manager._connectAddOnPage = vi.fn().mockResolvedValue(page);
      const mod = await import("../src/browser.js");
      const result = await mod.resolveBrowserParam({ browser: "lightpanda" }, config, manager);
      expect(result).toMatchObject({ page, browser: "lightpanda", rollbackNotes: [] });
    });

    it("throws for an explicit unknown browser", async () => {
      const manager = new BrowserManager(makeConfig());
      const mod = await import("../src/browser.js");
      await expect(mod.resolveBrowserParam({ browser: "firefox" }, makeConfig(), manager)).rejects.toThrow(/unknown browser/);
    });

    it("rolls back add-ons in order then serves chromium when all are down", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "lightpanda", role: ["fetch"], cdpUrl: "http://lp:9222", addOn: true },
          { name: "cb", role: ["fetch"], cdpUrl: "http://cb:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      const chPage = { id: "ch" };
      manager._connectAddOnPage = vi.fn().mockRejectedValue(new Error("down"));
      manager._newChromiumPage = vi.fn().mockResolvedValue(chPage);
      const mod = await import("../src/browser.js");
      const result = await mod.resolveBrowserParam({}, config, manager);
      expect(result).toMatchObject({ page: chPage, browser: "chromium" });
      expect(result.rollbackNotes).toEqual(["lightpanda: down", "cb: down"]);
    });

    it("honors role filtering for the rollback path", async () => {
      const config = makeConfig({
        browsers: [
          { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
          { name: "cb", role: ["devtools"], cdpUrl: "http://cb:9222", addOn: true },
          { name: "fetch", role: ["fetch"], cdpUrl: "http://fetch:9222", addOn: true }
        ]
      });
      const manager = new BrowserManager(config);
      const chPage = { id: "ch" };
      manager._connectAddOnPage = vi.fn().mockRejectedValue(new Error("down"));
      manager._newChromiumPage = vi.fn().mockResolvedValue(chPage);
      const mod = await import("../src/browser.js");
      const result = await mod.resolveBrowserParam({}, config, manager, { roles: ["fetch"] });
      expect(result.rollbackNotes).toEqual(["fetch: down"]);
    });

    describe("per-key MCP browser allow-list (plan 57)", () => {
      const makeScopedManager = () => {
        const config = makeConfig({
          browsers: [
            { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
            { name: "lightpanda", role: ["fetch"], cdpUrl: "http://127.0.0.1:9222", addOn: true }
          ]
        });
        const manager = new BrowserManager(config);
        const addonPage = { id: "lp", close: vi.fn().mockResolvedValue(undefined) };
        manager._connectAddOnPage = vi.fn().mockResolvedValue(addonPage);
        manager._newChromiumPage = vi.fn().mockResolvedValue({ id: "ch" });
        return { config, manager, addonPage };
      };

      it("serves an explicitly allowed add-on name", async () => {
        const { config, manager, addonPage } = makeScopedManager();
        const mod = await import("../src/browser.js");
        const result = await mod.resolveBrowserParam({ browser: "lightpanda" }, config, manager, {
          allowedMcpBrowsers: new Set(["lightpanda"])
        });
        expect(result).toMatchObject({ page: addonPage, browser: "lightpanda" });
      });

      it("refuses a disallowed explicit name before connecting anything", async () => {
        const { config, manager } = makeScopedManager();
        const mod = await import("../src/browser.js");
        await expect(
          mod.resolveBrowserParam({ browser: "lightpanda" }, config, manager, {
            allowedMcpBrowsers: new Set(["chromium"])
          })
        ).rejects.toThrow(/not permitted for this API key/);
        // The fast path must not have opened a page or touched the add-on.
        expect(manager._connectAddOnPage).not.toHaveBeenCalled();
        expect(manager._newChromiumPage).not.toHaveBeenCalled();
      });

      it("skips a disallowed add-on in the default chain without opening anything on it (plan 84 §8)", async () => {
        const { config, manager, addonPage } = makeScopedManager();
        const mod = await import("../src/browser.js");
        const result = await mod.resolveBrowserParam({}, config, manager, { allowedMcpBrowsers: new Set(["chromium"]) });
        // The chain is narrowed to the allow-list first: no page is ever
        // opened (no tab flash) on the denied add-on, and the allowed
        // fallback serves the call instead of an error.
        expect(result).toMatchObject({ browser: "chromium", page: { id: "ch" } });
        expect(manager._connectAddOnPage).not.toHaveBeenCalled();
        expect(addonPage.close).not.toHaveBeenCalled();
      });

      it("tries an allowed add-on later in the chain after skipping a disallowed earlier one (plan 84 §8)", async () => {
        const config = makeConfig({
          browsers: [
            { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
            { name: "userbrowser", role: ["default"], cdpUrl: "http://u:9222", addOn: true },
            { name: "cloak", role: ["default"], cdpUrl: "http://c:9222", addOn: true }
          ]
        });
        const manager = new BrowserManager(config);
        const cloakPage = { id: "cloak" };
        manager._connectAddOnPage = vi.fn().mockImplementation(async (entry) => {
          if (entry.name === "cloak") return cloakPage;
          throw new Error(`must not open ${entry.name}`);
        });
        manager._newChromiumPage = vi.fn();
        const mod = await import("../src/browser.js");
        const result = await mod.resolveBrowserParam({}, config, manager, { allowedMcpBrowsers: new Set(["cloak"]) });
        expect(result).toMatchObject({ browser: "cloak", page: cloakPage });
        expect(manager._connectAddOnPage).toHaveBeenCalledTimes(1);
        expect(manager._newChromiumPage).not.toHaveBeenCalled();
      });

      it("refuses when the chain falls back to a disallowed chromium", async () => {
        const { config, manager, addonPage } = makeScopedManager();
        manager._connectAddOnPage = vi.fn().mockRejectedValue(new Error("down"));
        const mod = await import("../src/browser.js");
        await expect(
          mod.resolveBrowserParam({}, config, manager, { allowedMcpBrowsers: new Set(["lightpanda"]) })
        ).rejects.toThrow(/not permitted for this API key/);
        expect(manager._newChromiumPage).not.toHaveBeenCalled();
        expect(addonPage.close).not.toHaveBeenCalled();
      });

      it("leaves an unrestricted key (null) untouched", async () => {
        const { config, manager, addonPage } = makeScopedManager();
        const mod = await import("../src/browser.js");
        const result = await mod.resolveBrowserParam({ browser: "lightpanda" }, config, manager, {
          allowedMcpBrowsers: null
        });
        expect(result).toMatchObject({ page: addonPage });
      });

      it("denies every browser for an empty allow-list", async () => {
        const { config, manager } = makeScopedManager();
        const mod = await import("../src/browser.js");
        await expect(
          mod.resolveBrowserParam({ browser: "chromium" }, config, manager, { allowedMcpBrowsers: new Set() })
        ).rejects.toThrow(/allowed MCP browsers: none/);
        await expect(
          mod.resolveBrowserParam({}, config, manager, { allowedMcpBrowsers: new Set() })
        ).rejects.toThrow(/not permitted for this API key/);
        expect(manager._newChromiumPage).not.toHaveBeenCalled();
      });
    });
  });

  describe("getBrowserManager singleton", () => {
    it("returns a BrowserManager instance", async () => {
      loadConfig.mockResolvedValue(makeConfig());
      const { getBrowserManager } = await import("../src/browser.js");
      const manager = await getBrowserManager();
      expect(manager instanceof BrowserManager).toBe(true);
    });

    it("caches the promise result", async () => {
      loadConfig.mockResolvedValue(makeConfig());
      const { getBrowserManager } = await import("../src/browser.js");
      const m1 = await getBrowserManager();
      const m2 = await getBrowserManager();
      expect(m1).toBe(m2);
    });
  });

  describe('getInstanceStats: navigator-cdp fail-fast (plan 59 §9a)', () => {
    it('returns a degraded-but-trueful stat instead of blocking on a slow relay refresh', async () => {
      const { relayServer } = await import('../src/relay-server.js');
      relayServer._entries.set('SlowRelay', {
        name: 'SlowRelay', plugin: 'auto', status: 'connected',
        ws: { OPEN: 1, readyState: 1 }, connectedAt: 1787900000000,
        tabs: [{ targetId: 'S1', url: 'https://example.com/', title: 'Example' }],
        tabIdToTarget: new Map(), clients: new Map(), tabWaiters: [],
        sessionForTarget: new Map(), extSessionToTarget: new Map(),
        lastActivity: Date.now()
      });
      // A refresh that never settles — the real GATEWAY_WAIT_MS is 3s, the
      // fail-fast is 750ms. Without the race, getInstanceStats blocks 3s.
      const refreshSpy = vi.spyOn(relayServer, 'refreshTabList')
        .mockImplementation(() => new Promise(() => {}));
      try {
        const config = makeConfig({
          browsers: [
            { name: 'chromium', role: ['default'], cdpUrl: undefined, addOn: false },
            { name: 'SlowRelay', role: ['default'], type: 'navigator-cdp', plugin: 'auto', addOn: true }
          ]
        });
        const manager = new BrowserManager(config);
        const started = Date.now();
        const stats = await manager.getInstanceStats();
        const elapsed = Date.now() - started;
        const slow = stats.find((s) => s.backend === 'SlowRelay');
        expect(slow).toBeDefined();
        // Truthful about connectivity even in the degraded path.
        expect(slow.connected).toBe(true);
        expect(slow.timedOut).toBe(true);
        expect(slow.note).toMatch(/tab list refresh exceeded/i);
        // Bounded: must not have waited the 3s gateway timeout.
        expect(elapsed).toBeLessThan(2000);
      } finally {
        refreshSpy.mockRestore();
        relayServer._entries.delete('SlowRelay');
      }
    });
  });

  describe("getInstanceStats: relay browser tabs reach the cross-browser listing", () => {
    it("reports live registry tabs, not the empty status projection", async () => {
      const { relayServer } = await import("../src/relay-server.js");
      relayServer._entries.set("Chrome", {
        name: "Chrome", plugin: "auto", platform: "chrome", extensionVersion: "0.3.0",
        status: "connected", ws: { OPEN: 1, readyState: 1 }, connectedAt: 1787900000000,
        tabs: [
          { targetId: "T1", tabId: 11, url: "https://example.com/", title: "Example" },
          { targetId: "T2", tabId: 12, url: "about:blank", title: "Untitled" },
          { targetId: "T3", tabId: 13, url: "chrome-extension://abc/background.js", title: "Service Worker" },
          { targetId: "T4", tabId: 14, url: "chrome://omnibox-popup.top-chrome/", title: "Omnibox Popup" }
        ],
        tabIdToTarget: new Map(), clients: new Map(), tabWaiters: [],
        sessionForTarget: new Map(), extSessionToTarget: new Map(),
        lastActivity: Date.now()
      });
      // The fake ws accepts sends but never answers `list_tabs_request`, so the
      // real refresh would sit in the GATEWAY_WAIT_MS round-trip and the stat's
      // 750ms fail-fast would return a degraded result. This test is about the
      // URL/type FILTER, not the round-trip, so resolve the refresh from the
      // cached registry immediately.
      const refreshSpy = vi
        .spyOn(relayServer, "refreshTabList")
        .mockImplementation(async (name) => relayServer._entries.get(name)?.tabs.slice() ?? []);
      try {
        const config = makeConfig({
          browsers: [
            { name: "chromium", role: ["default"], cdpUrl: undefined, addOn: false },
            { name: "Chrome", role: ["default"], type: "navigator-cdp", plugin: "auto", addOn: true }
          ]
        });
        const manager = new BrowserManager(config);
        const stats = await manager.getInstanceStats();
        const chrome = stats.find((s) => s.backend === "Chrome");
        expect(chrome.connected).toBe(true);
        // Plugin windows / chrome-extension workers / about:blank hidden from display
        expect(chrome.tabs).toBe(1);
        expect(chrome.openTabs.map((t) => t.url)).toEqual(["https://example.com/"]);
        expect(chrome.extensionVersion).toBe("0.3.0");
      } finally {
        relayServer._entries.delete("Chrome");
        refreshSpy.mockRestore();
      }
    });
  });
});

describe("plan 84: page slots, add-on connect de-dup, adoption classification", () => {
  let BrowserManager;
  let puppeteer;

  beforeEach(async () => {
    vi.clearAllMocks();
    BrowserManager = (await import("../src/browser.js")).BrowserManager;
    puppeteer = (await import("puppeteer-core")).default;
  });

  it("§11 withPageSlot keeps the slot until an aborted task actually settles", async () => {
    const manager = new BrowserManager(makeConfig({ maxConcurrentPageOps: 1 }));
    let finish;
    const task = () => new Promise((resolve) => { finish = resolve; });
    const ctrl = new AbortController();
    const run = manager.withPageSlot(task, { signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 0));
    ctrl.abort(new Error("caller gave up"));
    await expect(run).rejects.toThrow(/caller gave up/);
    // The task is still running: its slot is still taken.
    expect(manager.pageSlotsInUse).toBe(1);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(manager.pageSlotsInUse).toBe(0);
  });

  it("§11 withPageSlot releases on normal completion and on task failure", async () => {
    const manager = new BrowserManager(makeConfig({ maxConcurrentPageOps: 2 }));
    await expect(manager.withPageSlot(async () => 7)).resolves.toBe(7);
    await expect(manager.withPageSlot(async () => { throw new Error("x"); })).rejects.toThrow("x");
    await new Promise((r) => setTimeout(r, 0));
    expect(manager.pageSlotsInUse).toBe(0);
  });

  it("§9 concurrent first uses share one puppeteer.connect (no leaked Browser)", async () => {
    const manager = new BrowserManager(makeConfig());
    let resolveConnect;
    const fakeBrowser = { connected: true, on: vi.fn() };
    puppeteer.connect.mockImplementation(() => new Promise((resolve) => { resolveConnect = () => resolve(fakeBrowser); }));
    const entry = { name: "cloak", type: "cdp", cdpUrl: "ws://cloak:9222/devtools/browser/x" };
    const a = manager._ensureAddOnConnection(entry);
    const b = manager._ensureAddOnConnection(entry);
    await new Promise((r) => setTimeout(r, 0));
    resolveConnect();
    expect(await a).toBe(fakeBrowser);
    expect(await b).toBe(fakeBrowser);
    expect(puppeteer.connect).toHaveBeenCalledTimes(1);
    // A later call reuses the live connection.
    expect(await manager._ensureAddOnConnection(entry)).toBe(fakeBrowser);
    expect(puppeteer.connect).toHaveBeenCalledTimes(1);
  });

  it("§9 a connect that finishes after the deadline is disconnected, not leaked", async () => {
    const manager = new BrowserManager(makeConfig({ browserOpTimeoutMs: 1000 }));
    const late = { connected: true, on: vi.fn(), disconnect: vi.fn() };
    let resolveConnect;
    puppeteer.connect.mockImplementation(() => new Promise((resolve) => { resolveConnect = () => resolve(late); }));
    vi.useFakeTimers();
    try {
      const p = manager._ensureAddOnConnection({ name: "slow", type: "cdp", cdpUrl: "ws://slow:9222/x" });
      const assertion = expect(p).rejects.toThrow(/Timed out connecting/);
      await vi.advanceTimersByTimeAsync(1500);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
    resolveConnect();
    await new Promise((r) => setTimeout(r, 0));
    expect(late.disconnect).toHaveBeenCalled();
  });

  it("§4 attachToExistingTarget reports notFound only when every browser said 'no such target'", async () => {
    const manager = new BrowserManager(makeConfig());
    const { relayServer } = await import("../src/relay-server.js");
    const original = relayServer.attachExistingTabToClients;
    try {
      manager._effectiveAddOns = () => [{ name: "maclap2", type: "navigator-cdp", status: "connected" }];
      manager._ensureAddOnConnection = vi.fn().mockResolvedValue({ connected: true });
      relayServer.attachExistingTabToClients = vi.fn().mockResolvedValue({ found: false, attached: false, reason: "target not found" });
      expect(await manager.attachToExistingTarget("nope")).toMatchObject({ notFound: true });
      relayServer.attachExistingTabToClients = vi.fn().mockResolvedValue({ found: true, attached: false, reason: "attach timed out after 3000ms" });
      expect(await manager.attachToExistingTarget("real")).toMatchObject({ notFound: false, failure: /timed out/ });
      manager._ensureAddOnConnection = vi.fn().mockRejectedValue(new Error("down"));
      expect(await manager.attachToExistingTarget("real")).toMatchObject({ notFound: false, failure: "backend connect failed" });
    } finally {
      relayServer.attachExistingTabToClients = original;
    }
  });
});
