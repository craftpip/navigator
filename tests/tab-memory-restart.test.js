import { describe, it, expect, vi, beforeEach } from "vitest";

// One in-memory app_state table shared by every "process" in this file, so a
// vi.resetModules() + re-import of devtools.js behaves like a navigator restart
// that keeps its database.
const store = vi.hoisted(() => new Map());

vi.mock("../src/db.js", () => ({
  isDbReady: () => true,
  getAppState: (key) => (store.has(key) ? store.get(key) : null),
  setAppState: (key, value) => { store.set(key, String(value)); },
  rememberRefLink: vi.fn(),
  getRefLinkById: vi.fn(() => null),
  getRefLinkByUrl: vi.fn(() => null),
}));

const browserMock = vi.hoisted(() => ({ getBrowserManager: null }));
vi.mock("../src/browser.js", () => {
  browserMock.getBrowserManager = vi.fn();
  return {
    getBrowserManager: browserMock.getBrowserManager,
    browserOwnership: (type) => (type === "navigator-cdp" ? "user" : "agent"),
    RELAY_TIMEOUT_MULTIPLIER: 3,
    RELAY_ABSOLUTE_STEP_MS: 15000,
    RELAY_ABSOLUTE_TOTAL_MS: 30000,
    RELAY_CLOSE_TIMEOUT_MS: 8000,
    opTimeoutMsForOwnership: (ownership, config) => (Number(config?.browserOpTimeoutMs) || 60000) * (ownership === "user" ? 3 : 1),
    browserOpTimeoutMs: (type, config) => (Number(config?.browserOpTimeoutMs) || 60000) * (type === "navigator-cdp" ? 3 : 1),
    resolveBrowserParam: async ({ browser = "" } = {}, config = null, manager = null) => {
      const page = await manager.newPage({ browser });
      return { page, browser: browser || config?.devtoolsBackend || "chromium", ownership: "agent", rollbackNotes: [] };
    },
  };
});

vi.mock("cloakbrowser", () => ({}));
vi.mock("cloakbrowser/puppeteer", () => ({ launch: vi.fn() }));

const KEY = "devtools.rememberedTabs";

function page(realId, { closed = false } = {}) {
  return {
    goto: vi.fn().mockResolvedValue(undefined),
    url: vi.fn().mockReturnValue("https://example.com/"),
    title: vi.fn().mockResolvedValue("Example"),
    isClosed: vi.fn().mockReturnValue(closed),
    on: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
    target: () => ({ _targetId: realId }),
    browser: () => ({ connected: true }),
  };
}

function manager({ newPage, attachToExistingTarget } = {}) {
  return {
    config: { enableDevtoolsMcp: true, devtoolsBackend: "cloakbrowser", defaultBackend: "cloakbrowser", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
    _effectiveAddOns: vi.fn().mockReturnValue([{ name: "cloakbrowser", type: "cdp", cdpUrl: "http://cloak:9222" }]),
    newPage: newPage || vi.fn(),
    attachToExistingTarget: attachToExistingTarget || vi.fn().mockResolvedValue(null),
  };
}

/** Start a fresh navigator "process": new module instances, same database. */
async function boot(mgr) {
  vi.resetModules();
  const { getBrowserManager } = await import("../src/browser.js");
  getBrowserManager.mockResolvedValue(mgr);
  return import("../src/devtools.js");
}

describe("agent tabs are remembered across a navigator restart", () => {
  beforeEach(() => {
    store.clear();
  });

  it("remembers an open agent tab by its real browser id", async () => {
    const dt = await boot(manager({ newPage: vi.fn().mockResolvedValue(page("REAL-A")) }));
    await dt.handleDevtoolsToolCall("Target.createTarget", { targetId: "keep-me", url: "about:blank" });
    dt.persistRememberedTabs();
    const saved = JSON.parse(store.get(KEY));
    expect(saved).toEqual([expect.objectContaining({ targetId: "keep-me", backend: "cloakbrowser", realId: "REAL-A" })]);

    // Closing it forgets it.
    await dt.handleDevtoolsToolCall("Target.closeTarget", { targetId: "keep-me" });
    dt.persistRememberedTabs();
    expect(JSON.parse(store.get(KEY))).toEqual([]);
  });

  it("re-binds the remembered tab under its old id after a restart", async () => {
    let dt = await boot(manager({ newPage: vi.fn().mockResolvedValue(page("REAL-B")) }));
    await dt.handleDevtoolsToolCall("Target.createTarget", { targetId: "survivor", url: "about:blank" });
    dt.persistRememberedTabs();

    // Restart: a fresh registry; the tab is still open in the browser.
    const reattached = page("REAL-B");
    const attach = vi.fn().mockResolvedValue({ page: reattached, backend: "cloakbrowser" });
    dt = await boot(manager({ attachToExistingTarget: attach }));
    const state = await dt.getTargetState("survivor");
    expect(attach).toHaveBeenCalledWith("REAL-B", expect.objectContaining({ allowedBackends: expect.any(Set) }));
    expect(state.page).toBe(reattached);
    expect(state.adopted).toBeFalsy();
    expect(reattached.close).not.toHaveBeenCalled();
  });

  it("closes a remembered tab that stays idle past the timeout after a restart", async () => {
    let dt = await boot(manager({ newPage: vi.fn().mockResolvedValue(page("REAL-C")) }));
    await dt.handleDevtoolsToolCall("Target.createTarget", { targetId: "forgotten", url: "about:blank" });
    dt.persistRememberedTabs();

    const reattached = page("REAL-C");
    const attach = vi.fn().mockResolvedValue({ page: reattached, backend: "cloakbrowser" });
    dt = await boot(manager({ attachToExistingTarget: attach }));

    // Not idle long enough yet: left alone.
    dt.runInactivityTick(Date.now());
    expect(attach).not.toHaveBeenCalled();

    // Idle past the timeout (downtime counts): closed by its real id.
    dt.runInactivityTick(Date.now() + 6 * 60 * 1000);
    await vi.waitFor(() => expect(reattached.close).toHaveBeenCalled());
    expect(attach).toHaveBeenCalledWith("REAL-C", expect.anything());
    dt.persistRememberedTabs();
    expect(JSON.parse(store.get(KEY))).toEqual([]);
  });

  it("dials a lazily-connected CDP browser before looking for the tab after a restart", async () => {
    let dt = await boot(manager({ newPage: vi.fn().mockResolvedValue(page("REAL-F")) }));
    await dt.handleDevtoolsToolCall("Target.createTarget", { targetId: "lazy", url: "about:blank" });
    dt.persistRememberedTabs();

    // Fresh process: no connection to cloakbrowser until something dials it,
    // and attachToExistingTarget searches only connected browsers (null).
    let connected = false;
    const reattached = page("REAL-F");
    const mgr = manager({
      attachToExistingTarget: vi.fn(async () => (connected ? { page: reattached, backend: "cloakbrowser" } : null)),
    });
    mgr._findAddOnByName = (name) => (name === "cloakbrowser" ? { name, type: "cdp", cdpUrl: "http://cloak:9222" } : null);
    mgr._ensureAddOnConnection = vi.fn(async () => { connected = true; return { connected: true }; });
    dt = await boot(mgr);
    const state = await dt.getTargetState("lazy");
    expect(mgr._ensureAddOnConnection).toHaveBeenCalled();
    expect(state.page).toBe(reattached);
  });

  it("keeps a remembered tab when its browser cannot be searched yet", async () => {
    let dt = await boot(manager({ newPage: vi.fn().mockResolvedValue(page("REAL-G")) }));
    await dt.handleDevtoolsToolCall("Target.createTarget", { targetId: "unreachable", url: "about:blank" });
    dt.persistRememberedTabs();

    dt = await boot(manager({ attachToExistingTarget: vi.fn().mockResolvedValue(null) }));
    await expect(dt.getTargetState("unreachable")).rejects.toThrow(/not reachable yet/);
    dt.persistRememberedTabs();
    expect(JSON.parse(store.get(KEY))).toEqual([expect.objectContaining({ targetId: "unreachable", realId: "REAL-G" })]);
  });

  it("drops a remembered tab the browser no longer has", async () => {
    let dt = await boot(manager({ newPage: vi.fn().mockResolvedValue(page("REAL-D")) }));
    await dt.handleDevtoolsToolCall("Target.createTarget", { targetId: "gone", url: "about:blank" });
    dt.persistRememberedTabs();

    const attach = vi.fn().mockResolvedValue({ page: null, backend: "cloakbrowser", failure: "target not found", notFound: true });
    dt = await boot(manager({ attachToExistingTarget: attach }));
    await expect(dt.getTargetState("gone")).rejects.toThrow(/Unknown targetId|not found|Could not attach/);
    dt.persistRememberedTabs();
    expect(JSON.parse(store.get(KEY))).toEqual([]);
  });

  it("does not remember builtin Chromium tabs (they die with navigator)", async () => {
    const mgr = manager({ newPage: vi.fn().mockResolvedValue(page("REAL-E")) });
    mgr.config.devtoolsBackend = "chromium";
    mgr.config.defaultBackend = "chromium";
    const dt = await boot(mgr);
    await dt.handleDevtoolsToolCall("Target.createTarget", { targetId: "builtin", url: "about:blank" });
    dt.persistRememberedTabs();
    expect(JSON.parse(store.get(KEY))).toEqual([]);
  });
});
