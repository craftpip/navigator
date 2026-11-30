import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/browser.js", () => ({
  getBrowserManager: vi.fn(),
  browserOwnership: (type) => (type === "navigator-cdp" ? "user" : "agent"),
  // Plan 51: relay-owned targets get a multiplied budget. Mirrors the real
  // primitives so devtools' timeout behaviour is exercised, not stubbed away.
  RELAY_TIMEOUT_MULTIPLIER: 3,
  RELAY_ABSOLUTE_STEP_MS: 15000,
  RELAY_ABSOLUTE_TOTAL_MS: 30000,
  RELAY_CLOSE_TIMEOUT_MS: 8000,
  opTimeoutMsForOwnership: (ownership, config) => {
    const base = Number(config?.browserOpTimeoutMs) || 60000;
    return ownership === "user" ? base * 3 : base;
  },
  browserOpTimeoutMs: (type, config) => {
    const base = Number(config?.browserOpTimeoutMs) || 60000;
    return type === "navigator-cdp" ? base * 3 : base;
  },
  // Mirrors the real resolveBrowserParam permission contract (plan 57) so the
  // tests can prove devtools threads `allowedMcpBrowsers` into it, rather than
  // stubbing the gate away. The real enforcement itself is covered in
  // tests/browser.test.js.
  resolveBrowserParam: async ({ browser = "" } = {}, config = null, manager = null, opts = {}) => {
    const mgr = manager || (await getBrowserManager());
    const allowed = opts.allowedMcpBrowsers instanceof Set ? opts.allowedMcpBrowsers : null;
    if (allowed && !allowed.has(String(browser).trim().toLowerCase())) {
      throw new Error(
        `browser "${browser}" is not permitted for this API key (allowed MCP browsers: ${[...allowed].join(", ") || "none"})`
      );
    }
    const page = await mgr.newPage({ browser });
    return {
      page,
      browser: browser || config?.devtoolsBackend || config?.defaultBackend || "chromium",
      ownership: "agent",
      rollbackNotes: []
    };
  },
}));

const dbMock = vi.hoisted(() => {
  const links = [];
  return {
    links,
    rememberRefLink: (url) => {
      const id = links.length + 1;
      links.push({ id, url });
      return id;
    },
    getRefLinkById: (id) => links.find((link) => link.id === id) || null,
    getRefLinkByUrl: (url) => links.find((link) => link.url === url) || null,
  };
});

vi.mock("../src/db.js", () => ({
  rememberRefLink: dbMock.rememberRefLink,
  getRefLinkById: dbMock.getRefLinkById,
  getRefLinkByUrl: dbMock.getRefLinkByUrl,
}));

vi.mock("cloakbrowser", () => ({}));
vi.mock("cloakbrowser/puppeteer", () => ({ launch: vi.fn() }));

describe("devtoolsToolDefinitions", () => {
  it("exports an array of tool definitions", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    expect(Array.isArray(devtoolsToolDefinitions)).toBe(true);
  });

  it("contains all expected devtools tools", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const names = devtoolsToolDefinitions.map((t) => t.name);
    expect(names).toContain("Target.createTarget");
    expect(names).toContain("Target.getTargets");
    expect(names).toContain("Target.closeTarget");
    expect(names).toContain("Page.navigate");
    expect(names).toContain("Page.reload");
    expect(names).toContain("Page.goBack");
    expect(names).toContain("Page.goForward");
    expect(names).toContain("Runtime.evaluate");
    expect(names).toContain("Runtime.getConsoleMessages");
    expect(names).toContain("Network.getRequests");
    expect(names).toContain("DOM.getDocument");
    expect(names).toContain("DOM.querySelector");
    expect(names).toContain("DOM.querySelectorAll");
    expect(names).toContain("DOM.getOuterHTML");
    expect(names).toContain("DOM.getCompactHTML");
    expect(names).toContain("DOM.scrollIntoViewIfNeeded");
    expect(names).toContain("Input.dispatchMouseEvent");
    expect(names).toContain("Input.insertText");
    expect(names).toContain("Input.dispatchKeyEvent");
    expect(names).toContain("Target.activateTarget");
    expect(names).toContain("Browser.getWindowForTarget");
    expect(names).toContain("Browser.setWindowBounds");
    expect(names).toContain("Browser.focusWindow");
    expect(names).toContain("Target.sendCommand");
    expect(names).toHaveLength(24);
  });

  it("each tool has name, description, and inputSchema", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    for (const tool of devtoolsToolDefinitions) {
      expect(typeof tool.name).toBe("string");
      expect(tool.name.length).toBeGreaterThan(0);
      expect(typeof tool.description).toBe("string");
      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("each tool schema has additionalProperties: false", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    for (const tool of devtoolsToolDefinitions) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("Target.createTarget has optional url and viewport properties", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "Target.createTarget");
    expect(tool.inputSchema.properties).toHaveProperty("url");
    expect(tool.inputSchema.properties.viewport).toMatchObject({
      type: "object",
      required: ["width", "height"]
    });
    expect(tool.inputSchema.required).toBeUndefined();
  });

  it("Target.closeTarget requires targetId", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "Target.closeTarget");
    expect(tool.inputSchema.required).toContain("targetId");
  });

  it("Page.navigate requires targetId and url", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "Page.navigate");
    expect(tool.inputSchema.required).toContain("targetId");
    expect(tool.inputSchema.required).toContain("url");
  });

  it("new navigation, keyboard, and network tools expose their planned inputs", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const reload = devtoolsToolDefinitions.find((t) => t.name === "Page.reload");
    const key = devtoolsToolDefinitions.find((t) => t.name === "Input.dispatchKeyEvent");
    const network = devtoolsToolDefinitions.find((t) => t.name === "Network.getRequests");

    expect(reload.inputSchema.required).toEqual(["targetId"]);
    expect(reload.inputSchema.properties).toHaveProperty("ignoreCache");
    expect(key.inputSchema.required).toEqual(["targetId", "key"]);
    expect(key.description).toMatch(/browser-level shortcuts/);
    expect(network.inputSchema.properties).toHaveProperty("filter");
    expect(network.inputSchema.properties).toHaveProperty("failedOnly");
    expect(network.inputSchema.properties).toHaveProperty("status");
  });

  it("Runtime.evaluate requires targetId and expression", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "Runtime.evaluate");
    expect(tool.inputSchema.required).toContain("targetId");
    expect(tool.inputSchema.required).toContain("expression");
  });

  it("Runtime.getConsoleMessages requires targetId", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "Runtime.getConsoleMessages");
    expect(tool.inputSchema.required).toContain("targetId");
    expect(tool.inputSchema.properties).toHaveProperty("limit");
  });

  it("Input.insertText requires targetId and text", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "Input.insertText");
    expect(tool.inputSchema.required).toContain("targetId");
    expect(tool.inputSchema.required).toContain("text");
  });

  it("DOM.querySelectorAll has limit property", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "DOM.querySelectorAll");
    expect(tool.inputSchema.properties).toHaveProperty("limit");
    expect(tool.inputSchema.properties).toHaveProperty("selector");
    expect(tool.inputSchema.properties).toHaveProperty("xpath");
  });

  it("DOM.getCompactHTML requires targetId and has maxChars", async () => {
    const { devtoolsToolDefinitions } = await import("../src/devtools.js");
    const tool = devtoolsToolDefinitions.find((t) => t.name === "DOM.getCompactHTML");
    expect(tool.inputSchema.required).toContain("targetId");
    expect(tool.inputSchema.properties).toHaveProperty("maxChars");
    expect(tool.inputSchema.properties).toHaveProperty("selector");
    expect(tool.inputSchema.properties).toHaveProperty("xpath");
  });
});

describe("formatDevtoolsToolResponse", () => {
  it("returns content array with text type", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const result = formatDevtoolsToolResponse("Runtime.evaluate", { value: 42 });
    expect(result).toHaveProperty("content");
    expect(Array.isArray(result.content)).toBe(true);
    expect(result.content[0].type).toBe("text");
  });

  it("includes tool name and JSON payload", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const result = formatDevtoolsToolResponse("Runtime.evaluate", { count: 2 });
    const text = result.content[0].text;
    expect(text).toContain("Runtime.evaluate");
    expect(text).toContain('"count"');
    expect(text).toContain("2");
  });

  it("renders Target.getTargets grouped by ownership (plan 42)", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const result = formatDevtoolsToolResponse("Target.getTargets", {
      targets: [
        { targetId: "T-USER", title: "User tab", url: "https://example.com/user", ownership: "user", backend: "maclap2" },
        { targetId: "T-AGENT", title: "Agent tab", url: "https://example.com/agent", ownership: "agent", backend: "chromium" },
      ],
    });
    const text = result.content[0].text;
    expect(text).toContain("Target.getTargets");
    expect(text).toContain("## user — 1 target");
    expect(text).toContain("## agent — 1 target");
    expect(text).toContain("**maclap2** — User tab");
    expect(text).toContain("**chromium** — Agent tab");
    expect(text).toContain("targetId: `T-USER`");
    expect(text).not.toContain("```json");
  });

  it("handles empty payload", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const result = formatDevtoolsToolResponse("Target.getTargets", {});
    expect(result.content[0].text).toContain("Target.getTargets");
    expect(result.content[0].text).toContain("{}");
  });

  it("truncates oversized JSON payloads with a bounded note", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const big = { a: "x".repeat(250000), list: Array.from({ length: 2000 }, () => ({ i: "y".repeat(100) })) };
    const result = formatDevtoolsToolResponse("Runtime.evaluate", big);
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(121000);
    expect(text).toContain("Response truncated");
    expect(text).toContain("over the 120000-char budget");
    expect(text).toContain("Narrow the request");
  });

  it("does not touch payloads within budget", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const result = formatDevtoolsToolResponse("Runtime.evaluate", { value: 42 });
    expect(result.content[0].text).toContain('"value"');
    expect(result.content[0].text).not.toContain("Response truncated");
  });
});

describe("handleDevtoolsToolCall", () => {
  let getBrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
  });

  it("rejects unknown tool names", async () => {
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await expect(handleDevtoolsToolCall("Unknown.tool")).rejects.toThrow("Unknown developer browser tool");
  });

  it("routes Target.createTarget to the correct handler", async () => {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("about:blank"),
        title: vi.fn().mockResolvedValue(""),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.createTarget", {});
    expect(result).toHaveProperty("targetId");
    expect(result).toHaveProperty("backend");
    expect(result).toHaveProperty("url");
  });

  it("refuses Target.createTarget on a browser the MCP key cannot use (plan 57)", async () => {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "chromium",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
        browsers: [
          { name: "chromium", role: ["default", "devtools"], addOn: false },
          { name: "lightpanda", role: ["devtools"], cdpUrl: "http://127.0.0.1:9222", addOn: true }
        ],
      },
      newPage: vi.fn().mockResolvedValue({}),
      _effectiveAddOns: () => [],
      _newChromiumPage: vi.fn().mockResolvedValue({}),
    });
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await expect(
      handleDevtoolsToolCall(
        "Target.createTarget",
        { browser: "lightpanda" },
        new Set(["chromium"])
      )
    ).rejects.toThrow(/not permitted for this API key/);
  });

  it("routes Target.getTargets to the correct handler", async () => {
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(result).toHaveProperty("count");
    expect(Array.isArray(result.targets)).toBe(true);
    expect(result.count).toBe(result.targets.length);
  });

  it("lists targets without waiting for a page title", async () => {
    const title = vi.fn().mockReturnValue(new Promise(() => {}));
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "chromium",
      },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn(),
        url: vi.fn().mockReturnValue("about:blank"),
        title,
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "non-blocking-target" });
    const result = await Promise.race([
      handleDevtoolsToolCall("Target.getTargets", {}),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Target.getTargets waited on page.title")), 50)),
    ]);

    expect(result.targets.some((target) => target.targetId === "non-blocking-target")).toBe(true);
    expect(title).not.toHaveBeenCalled();
  });

  it("carries the relay browser's own description on each of its listed targets (plan 45)", async () => {
    const { relayServer } = await import("../src/relay-server.js");
    const originalGetEntry = relayServer.getEntry;
    const originalIsPaired = relayServer.isPaired;
    const entry = {
      name: "user-browser",
      type: "navigator-cdp",
      status: "connected",
      tabs: [
        { targetId: "relay-tab-1", url: "https://mail.example/", title: "Inbox", type: "page" },
        { targetId: "relay-tab-2", url: "https://news.example/", title: "News", type: "page" },
      ],
      description: "my personal laptop, logged into Gmail",
    };
    relayServer.getEntry = (name) => (name === "user-browser" ? entry : undefined);
    // Target.getTargets reads relay tabs through freshTabList (cached list, one
    // bounded refresh when stale); for a disconnected browser that is the cache.
    const freshTabList = vi.spyOn(relayServer, "freshTabList")
      .mockImplementation(async (name) => (name === "user-browser" ? entry.tabs.slice() : []));
    relayServer.isPaired = () => true;

    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium" },
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "user-browser", type: "navigator-cdp", status: "connected" },
        { name: "quiet-browser", type: "navigator-cdp", status: "connected" },
      ]),
    });

    try {
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      const listing = await handleDevtoolsToolCall("Target.getTargets", {});
      const mine = listing.targets.filter((t) => t.targetId?.startsWith("relay-tab-"));
      // One description per browser, repeated on every tab it owns — the model
      // sees which physical browser a target belongs to without a second call.
      expect(mine).toHaveLength(2);
      expect(mine.every((t) => t.description === "my personal laptop, logged into Gmail")).toBe(true);
      expect(mine.every((t) => t.backend === "user-browser" && t.ownership === "user")).toBe(true);

      // A browser with no description of its own must not get the key at all
      // (no empty-string noise in the response).
      entry.description = "";
      const quiet = await handleDevtoolsToolCall("Target.getTargets", {});
      expect(quiet.targets.some((t) => Object.hasOwn(t, "description"))).toBe(false);
    } finally {
      relayServer.getEntry = originalGetEntry;
      freshTabList.mockRestore();
      relayServer.isPaired = originalIsPaired;
    }
  });

  it("Network.getRequests never adopts an unobserved target", async () => {
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium" },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      attachToExistingTarget: vi.fn().mockImplementation(() => new Promise(() => {})),
    });
    // The whole call must resolve immediately from the in-memory buffer, even
    // for a tab that has never been adopted — attachToExistingTarget hanging
    // must NOT be awaited (it would block → the 50ms race rejects).
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await Promise.race([
      handleDevtoolsToolCall("Network.getRequests", { targetId: "never-observed-tab" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Network.getRequests blocked on an unobserved target")), 50)),
    ]);

    expect(result.observed).toBe(false);
    expect(result.total).toBe(0);
    expect(Array.isArray(result.requests)).toBe(true);
  });

  it("Runtime.getConsoleMessages never adopts an unobserved target", async () => {
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium" },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      attachToExistingTarget: vi.fn().mockImplementation(() => new Promise(() => {})),
    });
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await Promise.race([
      handleDevtoolsToolCall("Runtime.getConsoleMessages", { targetId: "never-observed-console-tab" }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Runtime.getConsoleMessages blocked on an unobserved target")), 50)),
    ]);

    expect(result.observed).toBe(false);
    expect(result.count).toBe(0);
    expect(Array.isArray(result.messages)).toBe(true);
  });

  it.each([
    // A navigation destroyed the JS context: the tab and session are fine, the
    // caller is told the page navigated and the command was not re-run.
    ["Execution context was destroyed", /page navigated while the command was running.*NOT re-run/i, true],
    // The debugger session itself was lost: the outcome is unknown.
    ["Session closed. Most likely the page has been closed.", /MAY have been applied — outcome unknown/i, undefined],
  ])("Page.reload throws UnknownDispatchError on mid-dispatch stale (no retry): %s", async (cause, message, navigated) => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      reload: vi.fn().mockImplementation(() => {
        throw new Error(cause);
      }),
    };
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chrome", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockResolvedValue(page),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const targetId = `stale-mutation-${navigated ? "nav" : "session"}`;
    await handleDevtoolsToolCall("Target.createTarget", { targetId });
    const err = await handleDevtoolsToolCall("Page.reload", { targetId }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("UnknownDispatchError");
    expect(err.message).toMatch(message);
    expect(err.retrySafe).toBe(false);
    expect(err.navigated).toBe(navigated);
    // A write is never re-dispatched.
    expect(page.reload).toHaveBeenCalledTimes(1);
    await handleDevtoolsToolCall("Target.closeTarget", { targetId });
  });

  it("DOM.getDocument (a read) retries once on mid-dispatch stale", async () => {
    let evalCount = 0;
    const successPage = {
      on: vi.fn(),
      url: vi.fn().mockReturnValue("about:blank"),
      isClosed: vi.fn().mockReturnValue(false),
      evaluate: vi.fn().mockImplementation(() => {
        evalCount++;
        if (evalCount === 1) throw new Error("Session closed. Most likely the page has been closed.");
        return Promise.resolve({ json: JSON.stringify({ answer: 42 }) });
      }),
    };
    const reacquirePage = {
      on: vi.fn(),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      evaluate: vi.fn().mockResolvedValue({ json: JSON.stringify({ answer: 42 }) }),
    };
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chrome", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockResolvedValue(successPage),
      attachToExistingTarget: vi.fn().mockResolvedValue({ page: reacquirePage, backend: "chrome" }),
    });

    const manager = await getBrowserManager();
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "read-stale-retry" });
    await handleDevtoolsToolCall("DOM.getDocument", { targetId: "read-stale-retry" });
    // An agent-created target's id exists only in navigator, so it cannot be
    // re-acquired from the browser: while its page is alive the handle is
    // kept and the read is re-run once on that same page.
    expect(evalCount).toBe(2);
    expect(successPage.evaluate).toHaveBeenCalledTimes(2);
    expect(manager.attachToExistingTarget).not.toHaveBeenCalled();
    expect(reacquirePage.evaluate).not.toHaveBeenCalled();
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: "read-stale-retry" });
  });

  it("Runtime.evaluate that races a navigation is reported, never re-run, and the target stays alive", async () => {
    // Repro of the live bug: Enter submits a form, the next Runtime.evaluate hits
    // "Execution context was destroyed". The handle used to be purged, and an
    // agent-created targetId can never be re-acquired, so every later call failed
    // with "Unknown targetId" and the tab leaked. The tab is fine — keep it.
    let evalCount = 0;
    const page = {
      on: vi.fn(),
      url: vi.fn().mockReturnValue("https://html.duckduckgo.com/html/"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      close: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue(""),
      // Runtime.evaluate runs as one raw CDP command on the page session.
      createCDPSession: vi.fn().mockResolvedValue({
        detach: vi.fn(),
        send: vi.fn(async (method) => {
          if (method !== "Runtime.evaluate") return {};
          evalCount++;
          if (evalCount === 1) throw new Error("Execution context was destroyed, most likely because of a navigation.");
          return { result: { value: "https://html.duckduckgo.com/html/?q=x" } };
        }),
      }),
    };
    const attachToExistingTarget = vi.fn().mockResolvedValue(null);
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockResolvedValue(page),
      attachToExistingTarget,
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "nav-race-keep" });
    const result = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "nav-race-keep", expression: "location.href" });
    // User JS may have side effects: it runs exactly once. The navigation is
    // reported instead of a second run.
    expect(result).toMatchObject({ navigated: true, result: null });
    expect(evalCount).toBe(1);
    expect(attachToExistingTarget).not.toHaveBeenCalled();

    // Still drivable and closable afterwards.
    const again = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "nav-race-keep", expression: "1" });
    expect(again.targetId).toBe("nav-race-keep");
    const closed = await handleDevtoolsToolCall("Target.closeTarget", { targetId: "nav-race-keep" });
    expect(closed.closed).toBe(true);
    expect(page.close).toHaveBeenCalled();
  });

  function consoleFallbackManager(page, backend, extra = {}) {
    return {
      config: { enableDevtoolsMcp: true, devtoolsBackend: backend, defaultBackend: backend, navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
      _effectiveAddOns: vi.fn().mockReturnValue([{ name: backend, type: "cdp" }]),
      newPage: vi.fn().mockResolvedValue(page),
      ...extra,
    };
  }

  function fallbackPage({ probeEmitsConsole, drained = [] }) {
    const probePage = {
      _listeners: {},
      on(event, fn) { this._listeners[event] = fn; },
      evaluate: vi.fn(async (_fn, text) => {
        if (probeEmitsConsole) probePage._listeners.console?.({ text: () => text });
      }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    let pending = [...drained];
    const page = {
      on: vi.fn(),
      url: vi.fn().mockReturnValue("https://example.com/"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      goto: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn(async (script) => {
        if (typeof script === "string" && script.includes("splice(0)")) { const out = pending; pending = []; return out; }
        return undefined;
      }),
      browser: () => ({ newPage: vi.fn().mockResolvedValue(probePage) }),
    };
    return { page, probePage };
  }

  it("console capture: drains the in-page buffer when the CDP backend suppresses console events (CloakBrowser)", async () => {
    const { page, probePage } = fallbackPage({
      probeEmitsConsole: false,
      drained: [
        { type: "log", text: "boot-log", ts: 1700000000000 },
        { type: "pageerror", text: "Error: boom", ts: 1700000000001 },
      ],
    });
    getBrowserManager.mockResolvedValue(consoleFallbackManager(page, "cloak-suppressed"));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { browser: "cloak-suppressed" });
    expect(page.evaluateOnNewDocument).toHaveBeenCalledTimes(1);
    expect(page.evaluateOnNewDocument.mock.calls[0][0]).toContain("navigator.console.buffer");

    const res = await handleDevtoolsToolCall("Runtime.getConsoleMessages", { targetId: created.targetId });
    expect(res.count).toBe(2);
    expect(res.messages.map((m) => m.type)).toEqual(["log", "pageerror"]);
    expect(res.messages[0]).toMatchObject({ text: "boot-log", capturedBy: "page-hook" });
    expect(probePage.close).toHaveBeenCalled();

    // Drained once — no duplicates on the next read.
    const again = await handleDevtoolsToolCall("Runtime.getConsoleMessages", { targetId: created.targetId });
    expect(again.count).toBe(2);
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
  });

  it("console capture: never drains the buffer when the backend delivers native console events", async () => {
    const { page } = fallbackPage({ probeEmitsConsole: true, drained: [{ type: "log", text: "dup", ts: 1 }] });
    getBrowserManager.mockResolvedValue(consoleFallbackManager(page, "cdp-native"));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { browser: "cdp-native" });
    const res = await handleDevtoolsToolCall("Runtime.getConsoleMessages", { targetId: created.targetId });
    expect(res.count).toBe(0);
    expect(page.evaluate.mock.calls.some(([script]) => typeof script === "string" && script.includes("splice(0)"))).toBe(false);
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
  });

  it("console capture: the in-page hook is never installed on the built-in chromium", async () => {
    const { page } = fallbackPage({ probeEmitsConsole: false });
    getBrowserManager.mockResolvedValue({ ...consoleFallbackManager(page, "chromium"), _effectiveAddOns: vi.fn().mockReturnValue([]) });
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { browser: "chromium" });
    expect(page.evaluateOnNewDocument).not.toHaveBeenCalled();
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
  });

  it("blocks file:// URLs on Target.createTarget, Page.navigate and raw Target.sendCommand", async () => {
    const { page } = fallbackPage({ probeEmitsConsole: true });
    getBrowserManager.mockResolvedValue(consoleFallbackManager(page, "chromium"));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await expect(handleDevtoolsToolCall("Target.createTarget", { url: "file:///etc/passwd" })).rejects.toThrow(/file:\/\/ URLs are blocked/);
    const created = await handleDevtoolsToolCall("Target.createTarget", { url: "https://example.com" });
    await expect(handleDevtoolsToolCall("Page.navigate", { targetId: created.targetId, url: "FILE:///app/.env" })).rejects.toThrow(/file:\/\/ URLs are blocked/);
    await expect(handleDevtoolsToolCall("Target.sendCommand", { targetId: created.targetId, method: "Page.navigate", params: { url: "file:///etc/passwd" } })).rejects.toThrow(/file:\/\/ URLs are blocked/);
    expect(page.goto).not.toHaveBeenCalledWith(expect.stringMatching(/^file:/i), expect.anything());
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
  });

  it("operation deadline: a hung read-only command rejects with a structured, retry-safe timeout", async () => {
    const browserSession = {
      send: vi.fn(() => new Promise(() => {})), // never settles
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      createCDPSession: vi.fn(),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn().mockResolvedValue(browserSession) }) }),
    };
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chrome", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 1000 },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockResolvedValue(page),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "deadline-read" });
    const error = await handleDevtoolsToolCall("Browser.getWindowForTarget", { targetId: "deadline-read" })
      .then(() => null)
      .catch((e) => e);

    expect(error).not.toBeNull();
    expect(error.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(error.name).toBe("DevtoolsOperationTimeoutError");
    expect(error.operation).toBe("Browser.getWindowForTarget");
    expect(error.targetId).toBe("deadline-read");
    expect(error.retrySafe).toBe(true);
    expect(String(error.message)).toMatch(/re-running it is safe/);
  });

  it("operation deadline: a hung write command rejects with an unknown-outcome, non-retry-safe timeout", async () => {
    const browserSession = {
      send: vi.fn(() => new Promise(() => {})), // never settles
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      createCDPSession: vi.fn(),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn().mockResolvedValue(browserSession) }) }),
    };
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chrome", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 1000 },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockResolvedValue(page),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "deadline-write" });
    const error = await handleDevtoolsToolCall("Target.activateTarget", { targetId: "deadline-write" })
      .then(() => null)
      .catch((e) => e);

    expect(error).not.toBeNull();
    expect(error.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(error.operation).toBe("Target.activateTarget");
    expect(error.retrySafe).toBe(false);
    expect(String(error.message)).toMatch(/outcome unknown\. Verify/);
  });

  it("Target.createTarget accepts ref_id and navigates to the resolved URL", async () => {
    const { rememberLink } = await import("../src/ref-memory.js");
    const ref = rememberLink("https://ref-example.com/article");

    const goto = vi.fn().mockResolvedValue(undefined);
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "networkidle0",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto,
        url: vi.fn().mockReturnValue("https://ref-example.com/article"),
        title: vi.fn().mockResolvedValue("Ref Example"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.createTarget", { ref_id: ref });
    expect(goto).toHaveBeenCalledWith("https://ref-example.com/article", expect.objectContaining({
      waitUntil: "networkidle0"
    }));
    expect(result.url).toBe("https://ref-example.com/article");
  });

  it("Target.createTarget returns while navigation is still pending", async () => {
    const goto = vi.fn().mockReturnValue(new Promise(() => {}));
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto,
        url: vi.fn().mockReturnValue("about:blank"),
        title: vi.fn().mockResolvedValue(""),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.createTarget", { url: "https://example.com" });

    expect(goto).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ url: "https://example.com" });
  });

  it("Target.createTarget applies a viewport before navigation", async () => {
    const setViewport = vi.fn().mockResolvedValue(undefined);
    const goto = vi.fn().mockResolvedValue(undefined);
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto,
        setViewport,
        url: vi.fn().mockReturnValue("https://example.com"),
        title: vi.fn().mockResolvedValue("Example"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.createTarget", {
      targetId: "viewport-target",
      url: "https://example.com",
      viewport: { width: 390, height: 844 },
    });

    expect(setViewport).toHaveBeenCalledWith({ width: 390, height: 844 });
    expect(setViewport.mock.invocationCallOrder[0]).toBeLessThan(goto.mock.invocationCallOrder[0]);
    expect(result.viewport).toEqual({ width: 390, height: 844 });
  });

  it("getTargetState adopts an existing user-browser tab with ownership 'user'", async () => {
    const adoptedPage = {
      goto: vi.fn(),
      url: vi.fn().mockReturnValue("https://music.youtube.com/search?q=test"),
      title: vi.fn().mockResolvedValue("Vegas | YouTube Music"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
    };
    const attachToExistingTarget = vi.fn().mockResolvedValue({
      page: adoptedPage,
      backend: "mac laptop2",
    });
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true },
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "mac laptop2", type: "navigator-cdp", status: "connected" },
      ]),
      attachToExistingTarget,
    });

    const { getTargetState, listTargets } = await import("../src/devtools.js");
    const state = await getTargetState("D3C6B5CA23347A254126A71269AFB156");

    expect(attachToExistingTarget).toHaveBeenCalledWith("D3C6B5CA23347A254126A71269AFB156", { allowedBackends: null });
    expect(state.adopted).toBe(true);
    expect(state.ownership).toBe("user");
    expect(state.backend).toBe("mac laptop2");

    const listing = await listTargets();
    const row = listing.targets.find((t) => t.targetId === "D3C6B5CA23347A254126A71269AFB156");
    expect(row).toBeTruthy();
    expect(row.backend).toBe("mac laptop2");
    expect(row.origin).toBe("browser");
    expect(row.ownership).toBe("user");
  });

  it("releases an adopted user-browser target without closing its tab", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const adoptedPage = {
      goto: vi.fn(),
      url: vi.fn().mockReturnValue("https://example.com"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      close,
    };
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true },
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "user-browser", type: "navigator-cdp", status: "connected" },
      ]),
      attachToExistingTarget: vi.fn().mockResolvedValue({ page: adoptedPage, backend: "user-browser" }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.closeTarget", { targetId: "user-browser-tab" });

    expect(result).toEqual({ targetId: "user-browser-tab", closed: false, released: true });
    expect(close).not.toHaveBeenCalled();
  });

  it("inactivity cleanup releases adopted target without closing its tab", async () => {
    const adoptedClose = vi.fn().mockResolvedValue(undefined);
    const adoptedPage = {
      goto: vi.fn(),
      url: vi.fn().mockReturnValue("https://example.com"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      close: adoptedClose,
    };
    const agentClose = vi.fn().mockResolvedValue(undefined);
    const agentPage = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      close: agentClose,
    };
    const newPage = vi.fn().mockResolvedValue(agentPage);
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "chromium",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "user-browser", type: "navigator-cdp", status: "connected" },
      ]),
      newPage,
      attachToExistingTarget: vi.fn().mockResolvedValue({ page: adoptedPage, backend: "user-browser" }),
    });

    const { handleDevtoolsToolCall, getTargetState, runInactivityTick } = await import("../src/devtools.js");

    // Adopt a user-browser target (goes through attachToExistingTarget, which is
    // the path that registers state with adopted: true).
    await getTargetState("inactive-adopted-tab");

    // Before the sweep the adopted target is listed.
    let listing = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(listing.targets.some((t) => t.targetId === "inactive-adopted-tab")).toBe(true);

    // Simulate an inactivity sweep past the 5-minute timeout.
    runInactivityTick(Date.now() + 6 * 60 * 1000);

    // The adopted handle was released: the target is gone and the user's tab
    // was never closed.
    listing = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(listing.targets.some((t) => t.targetId === "inactive-adopted-tab")).toBe(false);
    expect(adoptedClose).not.toHaveBeenCalled();

    // A Navigator-created agent target still closes normally on inactivity.
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "inactive-agent-tab" });
    runInactivityTick(Date.now() + 6 * 60 * 1000);
    expect(agentClose).toHaveBeenCalled();
  });

  it("inactivity cleanup closes an agent tab whose connection dropped, by its real id on a fresh connection", async () => {
    // The add-on connection drops after createTarget: puppeteer then reports
    // the page closed and page.close() on the dead handle does nothing, but
    // the tab is still open in the browser. It must still be closed when idle.
    let connected = true;
    let closedFlag = false;
    const deadClose = vi.fn().mockResolvedValue(undefined);
    const agentPage = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("https://example.com/animated"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn(() => closedFlag),
      on: vi.fn(),
      close: deadClose,
      target: () => ({ _targetId: "REAL-ORPHAN-1" }),
      browser: () => ({ connected }),
    };
    const freshClose = vi.fn().mockResolvedValue(undefined);
    const freshPage = { isClosed: vi.fn().mockReturnValue(false), close: freshClose };
    const attachToExistingTarget = vi.fn().mockResolvedValue({ page: freshPage, backend: "cloakbrowser" });
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "cloakbrowser",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockResolvedValue(agentPage),
      attachToExistingTarget,
    });

    const { handleDevtoolsToolCall, runInactivityTick } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "orphan-agent-tab" });

    // Connection drops: the handle now looks closed.
    connected = false;
    closedFlag = true;

    // Before the timeout nothing is closed yet.
    runInactivityTick(Date.now());
    expect(attachToExistingTarget).not.toHaveBeenCalled();

    // Past the timeout the real tab is re-attached by its browser id and closed.
    runInactivityTick(Date.now() + 6 * 60 * 1000);
    await vi.waitFor(() => expect(freshClose).toHaveBeenCalled());
    expect(attachToExistingTarget).toHaveBeenCalledWith("REAL-ORPHAN-1", expect.objectContaining({ allowedBackends: expect.any(Set) }));
    const listing = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(listing.targets.some((t) => t.targetId === "orphan-agent-tab")).toBe(false);
  });

  it("releaseTargetsByBackend closes agent targets and releases adopted tabs, other backends untouched", async () => {
    const agentPage = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const adoptedPage = {
      goto: vi.fn(),
      url: vi.fn().mockReturnValue("https://example.com"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "cloakbrowser",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "user-browser", type: "navigator-cdp", status: "connected" },
      ]),
      newPage: vi.fn().mockImplementation(() => agentPage),
      attachToExistingTarget: vi.fn().mockResolvedValue({ page: adoptedPage, backend: "user-browser" }),
    });

    const { handleDevtoolsToolCall, getTargetState, releaseTargetsByBackend } = await import("../src/devtools.js");

    // Navigator-created agent targets on the doomed backend "cloakbrowser".
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "release-agent-1" });
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "release-agent-2" });

    // Adopted user-browser (relay) target — released on relay sweep, never closed.
    await getTargetState("release-adopted");

    // A target on a third backend must survive every sweep.
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "release-other-backend", browser: "chromium" });

    // Sweep the relay backend: only the adopted handle is released.
    let released = releaseTargetsByBackend("user-browser");
    expect(released.some((entry) => entry.startsWith("release-adopted"))).toBe(true);
    expect(released.some((entry) => entry.includes("released adopted handle"))).toBe(true);
    expect(adoptedPage.close).not.toHaveBeenCalled();

    // Sweep the agent backend: agent pages close; adopted + other survive.
    released = releaseTargetsByBackend("cloakbrowser");
    expect(released.some((entry) => entry.startsWith("release-agent-1"))).toBe(true);
    expect(released.some((entry) => entry.startsWith("release-agent-2"))).toBe(true);
    expect(agentPage.close).toHaveBeenCalled();

    const listing = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(listing.targets.some((t) => t.targetId === "release-agent-1")).toBe(false);
    expect(listing.targets.some((t) => t.targetId === "release-agent-2")).toBe(false);
    expect(listing.targets.some((t) => t.targetId === "release-adopted")).toBe(false);
    expect(listing.targets.some((t) => t.targetId === "release-other-backend")).toBe(true);
  });

  it("createTarget makes a fresh agent tab for an unknown id and getTargetState rejects it", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
    };
    const newPage = vi.fn().mockResolvedValue(page);
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage,
      attachToExistingTarget: vi.fn().mockResolvedValue(null),
    });

    const { handleDevtoolsToolCall, getTargetState } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.createTarget", {
      targetId: "no-such-target",
    });

    expect(newPage).toHaveBeenCalled();
    expect(result.targetId).toBe("no-such-target");
    expect(result.ownership).toBe("agent");
    expect(result.adopted).toBeUndefined();

    await expect(getTargetState("totally-unknown-id")).rejects.toThrow(/Unknown targetId/);
  });

  it("Target.createTarget rejects unknown ref_id", async () => {
    const newPage = vi.fn().mockResolvedValue({
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
    });
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage,
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await expect(handleDevtoolsToolCall("Target.createTarget", { ref_id: 999999 })).rejects.toThrow(
      "No link found in memory for ref 999999"
    );
    expect(newPage).not.toHaveBeenCalled();
  });

  it("Target.createTarget keeps the tab open when background navigation fails", async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockRejectedValue(new Error("navigation failed")),
        url: vi.fn().mockReturnValue("about:blank"),
        title: vi.fn().mockResolvedValue(""),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        close,
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const result = await handleDevtoolsToolCall("Target.createTarget", {
      targetId: "navigation-failure",
      url: "https://example.com"
    });

    expect(result.targetId).toBe("navigation-failure");
    await Promise.resolve();
    expect(close).not.toHaveBeenCalled();
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: "navigation-failure" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("routes DOM.getCompactHTML to the correct handler", async () => {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("https://example.com"),
        title: vi.fn().mockResolvedValue("Example"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        evaluate: vi.fn().mockResolvedValue({
          title: "Example",
          selector: "main",
          xpath: "/html[1]/body[1]/main[1]",
          tagName: "main",
          charsBefore: 5000,
          charsAfter: 800,
          html: "<main><h1>Hello</h1><p>World</p></main>",
        }),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    const result = await handleDevtoolsToolCall("DOM.getCompactHTML", { targetId: created.targetId });
    expect(result).toHaveProperty("html");
    expect(result.html).toContain("<main>");
    expect(result.charsAfter).toBeLessThan(result.charsBefore);
  });

  it("dispatches reload, history, keyboard, and network tools", async () => {
    const listeners = new Map();
    const setCacheEnabled = vi.fn().mockResolvedValue(undefined);
    const reload = vi.fn().mockResolvedValue(undefined);
    const goBack = vi.fn().mockResolvedValue({ status: () => 200 });
    const goForward = vi.fn().mockResolvedValue({ status: () => 200 });
    const down = vi.fn().mockResolvedValue(undefined);
    const press = vi.fn().mockResolvedValue(undefined);
    const up = vi.fn().mockResolvedValue(undefined);
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("https://example.com/second"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn((event, handler) => {
        const handlers = listeners.get(event) || [];
        handlers.push(handler);
        listeners.set(event, handlers);
      }),
      setCacheEnabled,
      reload,
      goBack,
      goForward,
      keyboard: { down, press, up },
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
        humanTypingDelay: 0,
      },
      newPage: vi.fn().mockResolvedValue(page),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { targetId: "round-two-tools" });
    const reloaded = await handleDevtoolsToolCall("Page.reload", { targetId: created.targetId, ignoreCache: true });
    const backed = await handleDevtoolsToolCall("Page.goBack", { targetId: created.targetId });
    const forwarded = await handleDevtoolsToolCall("Page.goForward", { targetId: created.targetId });
    const pressed = await handleDevtoolsToolCall("Input.dispatchKeyEvent", {
      targetId: created.targetId,
      key: "Enter",
      modifiers: ["Control", "Shift"],
    });

    const request = {
      id: () => "request-1",
      method: () => "GET",
      url: () => "https://example.com/api/items",
      resourceType: () => "fetch",
    };
    listeners.get("request").forEach((handler) => handler(request));
    listeners.get("response").forEach((handler) => handler({
      request: () => request,
      url: () => "https://example.com/api/items",
      status: () => 200,
      ok: () => true,
      fromCache: () => false,
    }));
    const requests = await handleDevtoolsToolCall("Network.getRequests", {
      targetId: created.targetId,
      filter: "/api/",
      status: 200,
    });

    expect(reloaded).toMatchObject({ reloaded: true, ignoreCache: true });
    expect(setCacheEnabled).toHaveBeenNthCalledWith(1, false);
    expect(setCacheEnabled).toHaveBeenNthCalledWith(2, true);
    expect(backed).toMatchObject({ direction: "back", navigated: true });
    expect(forwarded).toMatchObject({ direction: "forward", navigated: true });
    expect(pressed).toMatchObject({ pressed: "Enter", modifiers: ["Control", "Shift"] });
    expect(down).toHaveBeenNthCalledWith(1, "Control");
    expect(down).toHaveBeenNthCalledWith(2, "Shift");
    expect(press).toHaveBeenCalledWith("Enter", {});
    expect(up).toHaveBeenNthCalledWith(1, "Shift");
    expect(up).toHaveBeenNthCalledWith(2, "Control");
    expect(requests).toMatchObject({ total: 1, shown: 1, failed: 0 });
    expect(requests.requests[0]).toMatchObject({ url: "https://example.com/api/items", status: 200 });
  });

  /** A puppeteer-shaped mouse that records the press/release sequence. */
  function fakeMouse({ onDown } = {}) {
    const events = [];
    return {
      events,
      move: vi.fn(async (x, y) => { events.push(["move", x, y]); }),
      down: vi.fn(async (o = {}) => { events.push(["down", o.button, o.clickCount]); if (onDown) await onDown(o); }),
      up: vi.fn(async (o = {}) => { events.push(["up", o.button, o.clickCount]); }),
      click: vi.fn(async () => { throw new Error("use move/down/up — page.mouse.click() ignores clickCount"); })
    };
  }

  it("Input.dispatchMouseEvent clickCount 2 sends two ordered press/release pairs (plan 90 B1)", async () => {
    const mouse = fakeMouse();
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("https://example.com/"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      off: vi.fn(),
      evaluate: vi.fn().mockResolvedValue({ found: true, x: 10, y: 20, tagName: "button" }),
      close: vi.fn().mockResolvedValue(undefined),
      mouse,
    };
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "cloakbrowser", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
      newPage: vi.fn().mockResolvedValue(page),
    });
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    await handleDevtoolsToolCall("Input.dispatchMouseEvent", { targetId: created.targetId, selector: "#dbl", clickCount: 2 });
    expect(mouse.events).toEqual([
      ["move", 10, 20],
      ["down", "left", 1], ["up", "left", 1],
      ["down", "left", 2], ["up", "left", 2],
    ]);    await handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
  });

  it("a navigating click reports the new document's title, not the old one (plan 90 E4)", async () => {
    let url = "http://127.0.0.1:8790/form";
    let staleReads = 0;
    // The navigation commits a beat after the mouse-up, as in a real browser.
    const mouse = fakeMouse({ onDown: async () => { setTimeout(() => { url = "http://127.0.0.1:8790/page/1"; staleReads = 1; }, 120); } });
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn(() => url),
      // Right after the URL commits, the first title read still answers from the old document.
      title: vi.fn(async () => (url.endsWith("/form") || staleReads-- > 0 ? "Fixture form" : "Page 1")),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      off: vi.fn(),
      evaluate: vi.fn().mockResolvedValue({ found: true, x: 5, y: 5, tagName: "a" }),
      close: vi.fn().mockResolvedValue(undefined),
      mouse,
    };
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "cloakbrowser", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
      newPage: vi.fn().mockResolvedValue(page),
    });
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    const result = await handleDevtoolsToolCall("Input.dispatchMouseEvent", { targetId: created.targetId, selector: "#next" });
    expect(result).toMatchObject({ navigated: true, url: "http://127.0.0.1:8790/page/1", title: "Page 1" });    await handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
  });

  it("Input.dispatchMouseEvent downgrades a context-destroyed click into a navigated result", async () => {
    let url = "https://example.com/";
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn(() => url),
      title: vi.fn().mockResolvedValue("Example Domains"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      off: vi.fn(),
      evaluate: vi.fn().mockResolvedValue({ found: true, x: 100, y: 50, tagName: "a" }),
      mouse: fakeMouse({
        onDown: async () => {
          url = "https://www.iana.org/help/example-domains";
          throw new Error("Execution context was destroyed, most likely because of a navigation.");
        },
      }),
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue(page),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    const result = await handleDevtoolsToolCall("Input.dispatchMouseEvent", {
      targetId: created.targetId,
      selector: "a",
    });

    expect(result).toMatchObject({ clicked: true, navigated: true });
    expect(result.url).toBe("https://www.iana.org/help/example-domains");
    expect(result.title).toBe("Example Domains");
  });

  it("Input.dispatchMouseEvent returns navigated: false for a plain click", async () => {
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("https://example.com/"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      off: vi.fn(),
      evaluate: vi.fn().mockResolvedValue({ found: true, x: 100, y: 50, tagName: "div" }),
      mouse: fakeMouse(),
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue(page),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    const result = await handleDevtoolsToolCall("Input.dispatchMouseEvent", {
      targetId: created.targetId,
      xpath: "/html[1]/body[1]/div[1]",
    });

    expect(result).toMatchObject({ clicked: true, navigated: false, url: "https://example.com/" });
    expect(result.title).toBe("Example");
  });

  it("Input.insertText returns focused, clearedExistingValue, and finalValue readback", async () => {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
        humanTypingDelay: 1,
      },
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("https://example.com/login"),
        title: vi.fn().mockResolvedValue("Sign in"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        mouse: fakeMouse(),
        keyboard: { type: vi.fn().mockResolvedValue(undefined) },
        evaluate: vi
          .fn()
          .mockResolvedValueOnce({
            found: true,
            x: 100,
            y: 50,
            tagName: "input",
            focused: true,
            clearedExistingValue: true,
            readonly: false,
          })
          .mockResolvedValueOnce({ value: "admin", tagName: "input" }),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    const result = await handleDevtoolsToolCall("Input.insertText", {
      targetId: created.targetId,
      selector: "input[name='password']",
      text: "admin",
    });
    expect(result.insertedText).toBe(true);
    expect(result.focused).toBe(true);
    expect(result.clearedExistingValue).toBe(true);
    expect(result.finalValue).toBe("admin");
    expect(result.valueReadback).toBe(true);
  });

  it("Input.insertText reports a resolve failure with URL and editable candidates", async () => {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("https://example.com/login"),
        title: vi.fn().mockResolvedValue("Sign in"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        mouse: fakeMouse(),
        keyboard: { type: vi.fn() },
        evaluate: vi.fn().mockResolvedValue({
          found: false,
          url: "https://example.com/login",
          title: "Sign in",
          attempted: "selector=input[name='password']",
          candidates: [
            { tag: "input", attrs: { type: "text", placeholder: "Enter username" } },
            { tag: "input", attrs: { type: "password", placeholder: "Enter password" } },
          ],
        }),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    await expect(
      handleDevtoolsToolCall("Input.insertText", {
        targetId: created.targetId,
        selector: "input[name='password']",
        text: "admin",
      })
    ).rejects.toThrow(/https:\/\/example\.com\/login/);
    await expect(
      handleDevtoolsToolCall("Input.insertText", {
        targetId: created.targetId,
        selector: "input[name='password']",
        text: "admin",
      })
    ).rejects.toThrow(/editable elements present/);
    await expect(
      handleDevtoolsToolCall("Input.insertText", {
        targetId: created.targetId,
        selector: "input[name='password']",
        text: "admin",
      })
    ).rejects.toThrow(/Enter password/);
  });

  it("DOM.getOuterHTML reports a resolve failure with URL and title", async () => {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("https://example.com/"),
        title: vi.fn().mockResolvedValue("Example"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        evaluate: vi.fn().mockResolvedValue({
          found: false,
          url: "https://example.com/",
          title: "Example",
          attempted: "selector=main",
        }),
      }),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", {});
    await expect(
      handleDevtoolsToolCall("DOM.getOuterHTML", { targetId: created.targetId, selector: "main" })
    ).rejects.toThrow(/https:\/\/example\.com/);
    await expect(
      handleDevtoolsToolCall("DOM.getOuterHTML", { targetId: created.targetId, selector: "main" })
    ).rejects.toThrow(/Use DOM\.getDocument first/);
  });
});

describe("formatDevtoolsToolResponse edge cases", () => {
  it("handles deeply nested objects", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const payload = { a: { b: { c: [1, 2, 3] } } };
    const result = formatDevtoolsToolResponse("Runtime.evaluate", payload);
    expect(result.content[0].text).toContain('"a"');
    expect(result.content[0].text).toContain('"b"');
  });

  it("handles arrays as payload", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const payload = [1, 2, 3];
    const result = formatDevtoolsToolResponse("DOM.querySelectorAll", payload);
    expect(result.content[0].text).toContain("[");
  });
});

describe("devtools counters", () => {
  let getBrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
  });

  it("exports getDevtoolsCounters with all three keys", async () => {
    const { getDevtoolsCounters } = await import("../src/devtools.js");
    const c = getDevtoolsCounters();
    expect(c).toHaveProperty("targetsCreated");
    expect(c).toHaveProperty("targetsClosed");
    expect(c).toHaveProperty("targetsInactivityClosed");
  });

  it("increments targetsCreated on createTarget and targetsClosed on closeTarget", async () => {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue({
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("about:blank"),
        title: vi.fn().mockResolvedValue(""),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const mod = await import("../src/devtools.js");
    const before = mod.getDevtoolsCounters();
    const created = await mod.handleDevtoolsToolCall("Target.createTarget", {});
    const mid = mod.getDevtoolsCounters();
    expect(mid.targetsCreated).toBe(before.targetsCreated + 1);
    expect(mid.targetsClosed).toBe(before.targetsClosed);

    await mod.handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
    const after = mod.getDevtoolsCounters();
    expect(after.targetsCreated).toBe(mid.targetsCreated);
    expect(after.targetsClosed).toBe(mid.targetsClosed + 1);
  });
});

describe("window & focus & raw passthrough tools", () => {
  let getBrowserManager;

  beforeEach(async () => {
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
  });

  function managerWith(page, { addOns = [], devtoolsBackend = "chromium" } = {}) {
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend,
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      _effectiveAddOns: () => addOns,
      newPage: vi.fn().mockResolvedValue(page),
    });
    return getBrowserManager();
  }

  async function importMod() {
    return await import("../src/devtools.js");
  }

  it("drives Target.activateTarget / Browser.* via the browser-level CDP session on chromium", async () => {
    const browserSession = {
      send: vi.fn((method) => {
        if (method === "Browser.getWindowForTarget") {
          return Promise.resolve({ windowId: 7, bounds: { left: 10, top: 20, width: 1200, height: 800, windowState: "normal" } });
        }
        if (method === "Browser.setWindowBounds") return Promise.resolve({ windowId: 7, bounds: { left: 10, top: 20, width: 1280, height: 900, windowState: "normal" } });
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      createCDPSession: vi.fn(),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn().mockResolvedValue(browserSession) }) }),
    };
    managerWith(page);
    const mod = await importMod();

    const created = await mod.handleDevtoolsToolCall("Target.createTarget", { targetId: "win-focus" });
    const activated = await mod.handleDevtoolsToolCall("Target.activateTarget", { targetId: created.targetId });
    const window = await mod.handleDevtoolsToolCall("Browser.getWindowForTarget", { targetId: created.targetId });
    const set = await mod.handleDevtoolsToolCall("Browser.setWindowBounds", {
      targetId: created.targetId,
      bounds: { width: 1280, height: 900 },
    });

    expect(activated).toMatchObject({ activated: true, backend: "chromium", ownership: "agent" });
    expect(window).toMatchObject({ windowId: 7, bounds: { windowState: "normal" } });
    // bounds is read back from the window after the set; requested echoes the input.
    expect(set).toMatchObject({ requested: { width: 1280, height: 900 }, bounds: { windowState: "normal" } });
    const sent = browserSession.send.mock.calls.map((call) => call[0]);
    expect(sent).toContain("Target.activateTarget");
    expect(sent).toContain("Browser.getWindowForTarget");
    expect(sent).toContain("Browser.setWindowBounds");
  });

  it("Browser.setWindowBounds sends windowId (not targetId) to CDP (plan 68)", async () => {
    const browserSession = {
      send: vi.fn((method) => {
        if (method === "Browser.getWindowForTarget") {
          return Promise.resolve({ windowId: 7, bounds: { left: 10, top: 20, width: 1200, height: 800, windowState: "normal" } });
        }
        if (method === "Browser.setWindowBounds") return Promise.resolve({ windowId: 7, bounds: { left: 10, top: 20, width: 1280, height: 900, windowState: "normal" } });
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      createCDPSession: vi.fn(),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn().mockResolvedValue(browserSession) }) }),
    };
    managerWith(page);
    const mod = await importMod();

    const created = await mod.handleDevtoolsToolCall("Target.createTarget", { targetId: "win-id" });
    await mod.handleDevtoolsToolCall("Browser.setWindowBounds", {
      targetId: created.targetId,
      bounds: { width: 1280, height: 900 },
    });

    const setCall = browserSession.send.mock.calls.find((call) => call[0] === "Browser.setWindowBounds");
    expect(setCall[1]).toMatchObject({ windowId: 7, bounds: { width: 1280, height: 900 } });
    expect(setCall[1]).not.toHaveProperty("targetId");
  });

  it("Browser.setWindowBounds reports a readable error when no windowId resolves (plan 68)", async () => {
    const browserSession = {
      send: vi.fn().mockResolvedValue({}), // getWindowForTarget yields no windowId
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      createCDPSession: vi.fn(),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn().mockResolvedValue(browserSession) }) }),
    };
    managerWith(page);
    const mod = await importMod();

    const created = await mod.handleDevtoolsToolCall("Target.createTarget", { targetId: "no-window" });
    const error = await mod.handleDevtoolsToolCall("Browser.setWindowBounds", {
      targetId: created.targetId,
      bounds: { width: 800 },
    }).then(() => null).catch((e) => e);

    expect(error).not.toBeNull();
    expect(String(error?.message || error)).toMatch(/no windowId/);
  });

  it("Browser.focusWindow runs activateTarget then setWindowBounds({focused:true})", async () => {
    const browserSession = {
      send: vi.fn((method) => {
        if (method === "Browser.getWindowForTarget") {
          return Promise.resolve({ windowId: 9, bounds: { left: 0, top: 0, width: 1280, height: 900, windowState: "normal" } });
        }
        return Promise.resolve({});
      }),
      detach: vi.fn().mockResolvedValue(undefined),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      createCDPSession: vi.fn(),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn().mockResolvedValue(browserSession) }) }),
    };
    managerWith(page);
    const mod = await importMod();

    const created = await mod.handleDevtoolsToolCall("Target.createTarget", { targetId: "focus-window" });
    const result = await mod.handleDevtoolsToolCall("Browser.focusWindow", { targetId: created.targetId });

    expect(result).toMatchObject({ activated: true, windowFocused: true });
    const calls = browserSession.send.mock.calls.map((call) => call[0]);
    expect(calls[0]).toBe("Target.activateTarget");
    expect(calls[1]).toBe("Browser.getWindowForTarget");
    expect(calls[2]).toBe("Browser.setWindowBounds");
    expect(browserSession.send.mock.calls[2][1]).toMatchObject({ windowId: 9, bounds: { focused: true } });
    expect(browserSession.send.mock.calls[2][1]).not.toHaveProperty("targetId");
  });

  it("Target.sendCommand passes through page-level methods on the page CDP session", async () => {
    const pageSession = {
      send: vi.fn((method) => {
        if (method === "Page.getLayoutMetrics") {
          return Promise.resolve({ layoutViewport: { clientWidth: 1024, clientHeight: 768 } });
        }
        return Promise.resolve({});
      }),
    };
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
      createCDPSession: vi.fn().mockResolvedValue(pageSession),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn() }) }),
    };
    managerWith(page);
    const mod = await importMod();

    const created = await mod.handleDevtoolsToolCall("Target.createTarget", { targetId: "raw-command" });
    const result = await mod.handleDevtoolsToolCall("Target.sendCommand", {
      targetId: created.targetId,
      method: "Page.getLayoutMetrics",
    });

    expect(result).toMatchObject({ method: "Page.getLayoutMetrics", result: { layoutViewport: { clientWidth: 1024 } } });
    expect(pageSession.send).toHaveBeenCalledWith("Page.getLayoutMetrics", {});
  });

  it("routes window commands to relayServer.sendCdpCommand on a navigator-cdp backend", async () => {
    const { relayServer } = await import("../src/relay-server.js");
    const originalSend = relayServer.sendCdpCommand;
    const sendCdpCommand = vi.fn().mockResolvedValue({
      result: { windowId: 42, bounds: { left: 0, top: 0, width: 1500, height: 1000, windowState: "normal" } },
    });
    relayServer.sendCdpCommand = sendCdpCommand;

    try {
      const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("about:blank"),
        title: vi.fn().mockResolvedValue("Example"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        createCDPSession: vi.fn(),
        browser: vi.fn(),
      };
      managerWith(page, { addOns: [{ name: "firefox", type: "navigator-cdp" }], devtoolsBackend: "firefox" });
      const mod = await importMod();

      const created = await mod.handleDevtoolsToolCall("Target.createTarget", { targetId: "relay-window" });
      const window = await mod.handleDevtoolsToolCall("Browser.getWindowForTarget", { targetId: created.targetId });

      expect(window).toMatchObject({ backend: "firefox", ownership: "user", windowId: 42, bounds: { width: 1500 } });
      expect(sendCdpCommand).toHaveBeenCalledWith(
        "firefox",
        expect.objectContaining({ method: "Browser.getWindowForTarget", targetId: created.targetId })
      );
    } finally {
      relayServer.sendCdpCommand = originalSend;
    }
  });

  it("augments unknown-domain relay errors with the supported CDP surface", async () => {
    const { relayServer } = await import("../src/relay-server.js");
    const originalSend = relayServer.sendCdpCommand;
    relayServer.sendCdpCommand = vi.fn().mockResolvedValue({
      error: { code: -32000, message: "Method not found: Tab.frobnicate" },
    });

    try {
      const page = {
        goto: vi.fn().mockResolvedValue(undefined),
        url: vi.fn().mockReturnValue("about:blank"),
        title: vi.fn().mockResolvedValue("Example"),
        isClosed: vi.fn().mockReturnValue(false),
        on: vi.fn(),
        createCDPSession: vi.fn(),
        browser: vi.fn(),
      };
      managerWith(page, { addOns: [{ name: "macbook", type: "navigator-cdp" }], devtoolsBackend: "macbook" });
      const mod = await importMod();

      const created = await mod.handleDevtoolsToolCall("Target.createTarget", { targetId: "relay-unknown" });
      await expect(
        mod.handleDevtoolsToolCall("Target.sendCommand", { targetId: created.targetId, method: "Tab.frobnicate" })
      ).rejects.toThrow(/supported CDP domains: Browser, Target, Page/);
    } finally {
      relayServer.sendCdpCommand = originalSend;
    }
  });
});

describe("truncateLongUrl + capped network URLs (plan 68)", () => {
  let getBrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
  });

  it("passes short and non-string URLs through untouched", async () => {
    const { truncateLongUrl } = await import("../src/devtools.js");
    expect(truncateLongUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(truncateLongUrl("")).toBe("");
    expect(truncateLongUrl(null)).toBe(null);
    expect(truncateLongUrl(undefined)).toBe(undefined);
  });

  it("caps data: URLs at 60 chars and long http(s) URLs at 120", async () => {
    const { truncateLongUrl } = await import("../src/devtools.js");
    const data = `data:text/javascript;charset=utf-8,${"x".repeat(5000)}`;
    const cappedData = truncateLongUrl(data);
    expect(cappedData.length).toBeLessThan(120);
    expect(cappedData).toMatch(/^data:text\/javascript/);
    expect(cappedData).toMatch(/…<\d+ chars>$/);
    const longHttp = `https://example.com/${"y".repeat(500)}`;
    const cappedHttp = truncateLongUrl(longHttp);
    expect(cappedHttp.length).toBeLessThan(200);
    expect(cappedHttp).toMatch(/^https:\/\/example\.com\//);
    expect(cappedHttp).toMatch(/…<\d+ chars>$/);
  });

  it("Network.getRequests caps data: URLs but keeps totals and full-URL filtering", async () => {
    const listeners = new Map();
    const page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("https://example.com/"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn((event, handler) => {
        const handlers = listeners.get(event) || [];
        handlers.push(handler);
        listeners.set(event, handlers);
      }),
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "chromium",
        defaultBackend: "cloakbrowser",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue(page),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { targetId: "cap-urls" });
    const bigData = `data:text/javascript;charset=utf-8,${"z".repeat(3000)}`;
    const request = { id: () => "r1", method: () => "GET", url: () => bigData, resourceType: () => "script" };
    listeners.get("request").forEach((handler) => handler(request));
    listeners.get("response").forEach((handler) => handler({
      request: () => request,
      url: () => bigData,
      status: () => 200,
      ok: () => true,
      fromCache: () => false,
    }));

    const res = await handleDevtoolsToolCall("Network.getRequests", { targetId: created.targetId });
    expect(res).toMatchObject({ total: 1, shown: 1, failed: 0 });
    expect(res.requests[0].url.length).toBeLessThan(200);
    expect(res.requests[0].url).toMatch(/^data:text\/javascript/);

    // filtering still matches the full buffered URL, not the capped display
    const filtered = await handleDevtoolsToolCall("Network.getRequests", { targetId: created.targetId, filter: "zzzz" });
    expect(filtered.shown).toBe(1);
  });
});

describe("lightpanda single-tab eviction safety (plan 59 §9a)", () => {
  let getBrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
  });

  // The eviction scan used to consider every lightpanda target, including a
  // tab adopted from the user's own browser. On the single-tab backend that
  // silently closed a real user tab just to open an agent page.
  it("never evicts an adopted lightpanda tab when opening a new one", async () => {
    const { getTargetState } = await import("../src/devtools.js");
    const adoptedPage = {
      goto: vi.fn(),
      url: vi.fn().mockReturnValue("https://user.example/"),
      title: vi.fn().mockResolvedValue("User tab"),
      isClosed: vi.fn().mockReturnValue(false),
      close: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
    };
    const freshPage = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "lightpanda",
        defaultBackend: "lightpanda",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
        browsers: [
          { name: "chromium", role: ["default", "devtools"], addOn: false },
          { name: "lightpanda", role: ["devtools"], cdpUrl: "http://127.0.0.1:9222", addOn: true },
        ],
      },
      newPage: vi.fn().mockResolvedValue(freshPage),
      attachToExistingTarget: vi.fn().mockResolvedValue({ page: adoptedPage, backend: "lightpanda" }),
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "lightpanda", type: "cdp", cdpUrl: "http://127.0.0.1:9222", status: "connected" },
      ]),
    });

    // Adopt the user's real tab first, then ask for a new lightpanda target.
    const adopted = await getTargetState("user-lightpanda-tab");
    expect(adopted.adopted).toBe(true);

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { browser: "lightpanda" });

    expect(adoptedPage.close).not.toHaveBeenCalled();
    expect(created.targetId).toBeTruthy();
    // The user's tab is still drivable after the agent opened its own page.
    const stillThere = await getTargetState("user-lightpanda-tab");
    expect(stillThere.targetId).toBe("user-lightpanda-tab");
  });

  it("still evicts an agent-owned lightpanda tab (the eviction is not disabled)", async () => {
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const freshPage = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue("about:blank"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      on: vi.fn(),
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true,
        devtoolsBackend: "lightpanda",
        defaultBackend: "lightpanda",
        navWaitUntil: "domcontentloaded",
        browserOpTimeoutMs: 60000,
        browsers: [
          { name: "chromium", role: ["default", "devtools"], addOn: false },
          { name: "lightpanda", role: ["devtools"], cdpUrl: "http://127.0.0.1:9222", addOn: true },
        ],
      },
      newPage: vi.fn().mockResolvedValue(freshPage),
      attachToExistingTarget: vi.fn(),
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "lightpanda", type: "cdp", cdpUrl: "http://127.0.0.1:9222", status: "connected" },
      ]),
    });

    await handleDevtoolsToolCall("Target.createTarget", { browser: "lightpanda", targetId: "agent-lp-1" });
    await handleDevtoolsToolCall("Target.createTarget", { browser: "lightpanda", targetId: "agent-lp-2" });

    // The first agent target must be gone from the registry after eviction,
    // and the newest one must survive.
    const listing = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(listing.targets.some((t) => t.targetId === "agent-lp-1")).toBe(false);
    expect(listing.targets.some((t) => t.targetId === "agent-lp-2")).toBe(true);
  });
});

// ---- plan 59 §9a groups 7-10 -------------------------------------------
describe("plan 59 §9a: discovery freshness, nav visibility, attach cause, output budget", () => {
  let getBrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
  });

  it("group 7: marks relay tab rows stale/offline when the browser is not connected", async () => {
    const { relayServer } = await import("../src/relay-server.js");
    const originalGetEntry = relayServer.getEntry;
    const originalIsPaired = relayServer.isPaired;
    const originalIsConnected = relayServer.isConnected;
    const entry = {
      name: "user-browser",
      type: "navigator-cdp",
      status: "disconnected",
      tabs: [{ targetId: "relay-offline-1", url: "https://mail.example/", title: "Inbox", type: "page" }],
    };
    relayServer.getEntry = (name) => (name === "user-browser" ? entry : undefined);
    // Target.getTargets reads relay tabs through freshTabList (cached list, one
    // bounded refresh when stale); for a disconnected browser that is the cache.
    const freshTabList = vi.spyOn(relayServer, "freshTabList")
      .mockImplementation(async (name) => (name === "user-browser" ? entry.tabs.slice() : []));
    relayServer.isPaired = () => true;    // still paired (registry kept)
    relayServer.isConnected = () => false; // but the browser is NOT reachable

    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium" },
      _effectiveAddOns: vi.fn().mockReturnValue([{ name: "user-browser", type: "navigator-cdp", status: "disconnected" }]),
    });

    try {
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      const listing = await handleDevtoolsToolCall("Target.getTargets", {});
      const row = listing.targets.find((t) => t.targetId === "relay-offline-1");
      expect(row).toBeDefined();
      // The row must not be sold as drivable.
      expect(row.connected).toBe(false);
      expect(row.stale).toMatch(/offline/i);
    } finally {
      relayServer.getEntry = originalGetEntry;
      freshTabList.mockRestore();
      relayServer.isPaired = originalIsPaired;
      relayServer.isConnected = originalIsConnected;
    }
  });

  it("group 7: a connected relay row is not marked stale", async () => {
    const { relayServer } = await import("../src/relay-server.js");
    const originalGetEntry = relayServer.getEntry;
    const originalIsPaired = relayServer.isPaired;
    const originalIsConnected = relayServer.isConnected;
    const entry = {
      name: "user-browser",
      type: "navigator-cdp",
      status: "connected",
      tabs: [{ targetId: "relay-live-1", url: "https://mail.example/", title: "Inbox", type: "page" }],
    };
    relayServer.getEntry = (name) => (name === "user-browser" ? entry : undefined);
    // Target.getTargets reads relay tabs through freshTabList (cached list, one
    // bounded refresh when stale); for a disconnected browser that is the cache.
    const freshTabList = vi.spyOn(relayServer, "freshTabList")
      .mockImplementation(async (name) => (name === "user-browser" ? entry.tabs.slice() : []));
    relayServer.isPaired = () => true;
    relayServer.isConnected = () => true;

    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium" },
      _effectiveAddOns: vi.fn().mockReturnValue([{ name: "user-browser", type: "navigator-cdp", status: "connected" }]),
    });

    try {
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      const listing = await handleDevtoolsToolCall("Target.getTargets", {});
      const row = listing.targets.find((t) => t.targetId === "relay-live-1");
      expect(row.connected).toBe(true);
      expect(row.stale).toBeUndefined();
    } finally {
      relayServer.getEntry = originalGetEntry;
      freshTabList.mockRestore();
      relayServer.isPaired = originalIsPaired;
      relayServer.isConnected = originalIsConnected;
    }
  });

  it("group 8: a failed detached navigation is visible in the target summary", async () => {
    const page = {
      isClosed: () => false,
      url: () => "about:blank",
      title: async () => "",
      on: vi.fn(),
      setViewport: vi.fn().mockResolvedValue(undefined),
      goto: vi.fn().mockRejectedValue(new Error("net::ERR_NAME_NOT_RESOLVED")),
      close: vi.fn().mockResolvedValue(undefined),
    };
    getBrowserManager.mockResolvedValue({
      config: {
        enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium",
        navWaitUntil: "load", browserOpTimeoutMs: 60000,
      },
      newPage: vi.fn().mockResolvedValue(page),
      _effectiveAddOns: vi.fn().mockReturnValue([]),
    });

    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", {
      url: "https://does-not-resolve.invalid/",
      targetId: "navfail-1",
    });
    // let the detached goto's rejection handler run
    await new Promise((r) => setTimeout(r, 10));

    const listing = await handleDevtoolsToolCall("Target.getTargets", {});
    const row = listing.targets.find((t) => t.targetId === "navfail-1");
    expect(row).toBeDefined();
    expect(row.navigation).toBeDefined();
    expect(row.navigation.status).toBe("error");
    expect(row.navigation.error).toMatch(/ERR_NAME_NOT_RESOLVED/);
  });

  it("group 10: caps the getTargets markdown render with an omission notice", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const targets = Array.from({ length: 120 }, (_, i) => ({
      targetId: `t${i}`,
      backend: "chromium",
      ownership: "agent",
      url: `https://example.com/${i}`,
      title: `Page ${i}`,
    }));
    const out = formatDevtoolsToolResponse("Target.getTargets", { count: 120, targets });
    const text = out.content[0].text;
    expect(text).toMatch(/output budget: showed \d+ of 120 targets; \d+ omitted/);
    // Bounded, not unbounded.
    const rendered = (text.match(/targetId: `/g) || []).length;
    expect(rendered).toBeLessThanOrEqual(50);
    // The JSON payload itself stays complete.
    expect(targets.length).toBe(120);
  });

  it("group 10: does not add an omission notice below the cap", async () => {
    const { formatDevtoolsToolResponse } = await import("../src/devtools.js");
    const targets = Array.from({ length: 5 }, (_, i) => ({
      targetId: `t${i}`, backend: "chromium", ownership: "agent", url: `https://example.com/${i}`, title: `P${i}`,
    }));
    const out = formatDevtoolsToolResponse("Target.getTargets", { count: 5, targets });
    expect(out.content[0].text).not.toMatch(/output budget/);
  });

  it("group 9: an attach failure reports the backend and cause, not just 'Unknown targetId'", async () => {
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true },
      _effectiveAddOns: vi.fn().mockReturnValue([
        { name: "user-browser", type: "navigator-cdp", status: "connected" },
      ]),
      // The relay knows the tab but could not attach it — the failure class
      // that used to be discarded into a bare "Unknown targetId".
      attachToExistingTarget: vi.fn().mockResolvedValue({
        page: null,
        backend: "user-browser",
        failure: "extension did not respond with a sessionId",
      }),
    });

    const { getTargetState } = await import("../src/devtools.js");
    let message = "";
    try {
      await getTargetState("unknown-tab-9");
    } catch (error) {
      message = String(error?.message || error);
    }
    // Plan 84 §4: an adoption failure is NOT "unknown targetId" — the tab
    // may exist, so it is a typed TargetAdoptionError.
    expect(message).not.toMatch(/Unknown targetId/);
    expect(message).toMatch(/Could not attach to targetId unknown-tab-9/);
    expect(message).toMatch(/user-browser/);
    expect(message).toMatch(/extension did not respond with a sessionId/);
  });

  it("group 9: a genuinely unknown id still reports no spurious backend", async () => {
    getBrowserManager.mockResolvedValue({
      config: { enableDevtoolsMcp: true },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      attachToExistingTarget: vi.fn().mockResolvedValue(null),
    });

    const { getTargetState } = await import("../src/devtools.js");
    let message = "";
    try {
      await getTargetState("nope-9");
    } catch (error) {
      message = String(error?.message || error);
    }
    expect(message).toMatch(/Unknown targetId: nope-9/);
    expect(message).not.toMatch(/attach to/);
  });
});

describe("plan 84: target locks, typed target errors, permission-first eviction, raw-command policy", () => {
  let getBrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
    // Earlier suites leave targets in the module registry; retire them all
    // (inactivity far in the future) so MAX_TARGETS is not hit here.
    (await import("../src/devtools.js")).runInactivityTick(Date.now() + 3_600_000);
  });

  function simplePage() {
    return {
      on: vi.fn(),
      url: vi.fn().mockReturnValue("https://example.com/"),
      title: vi.fn().mockResolvedValue(""),
      isClosed: vi.fn().mockReturnValue(false),
      goto: vi.fn().mockResolvedValue(undefined),
      reload: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue(undefined),
      browser: () => ({ newPage: vi.fn().mockResolvedValue({ on() {}, evaluate: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }) }),
    };
  }
  function managerFor(pages, extra = {}) {
    return {
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium", navWaitUntil: "domcontentloaded", browserOpTimeoutMs: 60000 },
      _effectiveAddOns: vi.fn().mockReturnValue([]),
      newPage: vi.fn().mockImplementation(async () => pages.shift() || simplePage()),
      ...extra,
    };
  }

  it("§3 an aborted queued waiter does not let the next acquirer run alongside the holder", async () => {
    const { TargetLocks } = await import("../src/devtools.js");
    const locks = new TargetLocks();
    const releaseA = await locks.acquire("t");
    const ctrl = new AbortController();
    const waitB = locks.acquire("t", ctrl.signal);
    ctrl.abort(new Error("B timed out"));
    await expect(waitB).rejects.toThrow(/B timed out/);
    let cRunning = false;
    const waitC = locks.acquire("t").then((release) => { cRunning = true; return release; });
    await new Promise((r) => setTimeout(r, 20));
    expect(cRunning).toBe(false); // A still holds the target
    releaseA();
    const releaseC = await waitC;
    expect(cRunning).toBe(true);
    releaseC();
    await new Promise((r) => setTimeout(r, 0));
    expect(locks.isBusy("t")).toBe(false); // idle again → entry removed
  });

  it("§3 an aborted waiter at the tail still leaves the lock busy until the holder releases", async () => {
    const { TargetLocks } = await import("../src/devtools.js");
    const locks = new TargetLocks();
    const releaseA = await locks.acquire("u");
    const ctrl = new AbortController();
    const waitB = locks.acquire("u", ctrl.signal);
    ctrl.abort();
    await expect(waitB).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(locks.isBusy("u")).toBe(true);
    releaseA();
    await new Promise((r) => setTimeout(r, 0));
    expect(locks.isBusy("u")).toBe(false);
  });

  it("§4 Page.navigate never creates a new tab under an id whose adoption merely failed", async () => {
    const manager = managerFor([], {
      attachToExistingTarget: vi.fn().mockResolvedValue({ page: null, backend: "maclap2", failure: "attach timed out after 3000ms", notFound: false }),
    });
    getBrowserManager.mockResolvedValue(manager);
    const { handleDevtoolsToolCall, TargetAdoptionError } = await import("../src/devtools.js");
    const err = await handleDevtoolsToolCall("Page.navigate", { targetId: "REALTAB1", url: "https://example.com" }).catch((e) => e);
    expect(err).toBeInstanceOf(TargetAdoptionError);
    expect(err.code).toBe("TARGET_ADOPTION_FAILED");
    expect(manager.newPage).not.toHaveBeenCalled();
  });

  it("§4 Page.navigate creates the target when every browser says it does not exist", async () => {
    const manager = managerFor([], {
      attachToExistingTarget: vi.fn().mockResolvedValue({ page: null, backend: "maclap2", failure: "target not found", notFound: true }),
    });
    getBrowserManager.mockResolvedValue(manager);
    const { handleDevtoolsToolCall, getTargetState, isTargetNotFound } = await import("../src/devtools.js");
    const notFound = await getTargetState("fresh-id-84").catch((e) => e);
    expect(isTargetNotFound(notFound)).toBe(true);
    const res = await handleDevtoolsToolCall("Page.navigate", { targetId: "fresh-id-84", url: "https://example.com" });
    expect(res.created).toBe(true);
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: "fresh-id-84" });
  });

  it("§10 a key without lightpanda access cannot evict another caller's lightpanda target", async () => {
    const lpPage = simplePage();
    const manager = managerFor([lpPage]);
    getBrowserManager.mockResolvedValue(manager);
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const owned = await handleDevtoolsToolCall("Target.createTarget", { browser: "lightpanda" });
    await expect(
      handleDevtoolsToolCall("Target.createTarget", { browser: "lightpanda" }, new Set(["chromium"]))
    ).rejects.toThrow(/not permitted for this API key/);
    expect(lpPage.close).not.toHaveBeenCalled();
    const still = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(still.targets.some((t) => t.targetId === owned.targetId)).toBe(true);
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: owned.targetId });
  });

  it("§2 Target.sendCommand refuses host-file methods and nested file:// before dispatch", async () => {
    const manager = managerFor([]);
    getBrowserManager.mockResolvedValue(manager);
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { browser: "chromium" });
    await expect(handleDevtoolsToolCall("Target.sendCommand", { targetId: created.targetId, method: "DOM.setFileInputFiles", params: { files: ["/app/.env"], nodeId: 1 } })).rejects.toThrow(/DOM\.setFileInputFiles is blocked/);
    await expect(handleDevtoolsToolCall("Target.sendCommand", { targetId: created.targetId, method: "Target.sendMessageToTarget", params: { message: JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "file:///etc/passwd" } }) } })).rejects.toThrow(/file:\/\/ URLs are blocked/);
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: created.targetId });
  });

  it("§11 last-used backend records are pruned once a target is neither live nor tombstoned", async () => {
    const manager = managerFor([]);
    getBrowserManager.mockResolvedValue(manager);
    const { handleDevtoolsToolCall, getLastUsedBackend, pruneLastUsedBackends, releaseTargetsByBackend } = await import("../src/devtools.js");
    const created = await handleDevtoolsToolCall("Target.createTarget", { browser: "chromium", targetId: "prune-84" });
    await handleDevtoolsToolCall("Page.reload", { targetId: created.targetId });
    expect(getLastUsedBackend("prune-84")).toBe("chromium");
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: "prune-84" });
    pruneLastUsedBackends();
    // Tombstoned (recently closed): still readable for the close call's own record.
    expect(getLastUsedBackend("prune-84")).toBe("chromium");
    // Tombstone expiry (far-future sweep) drops the record too.
    const { runInactivityTick } = await import("../src/devtools.js");
    runInactivityTick(Date.now() + 3_600_000);
    expect(getLastUsedBackend("prune-84")).toBeNull();
    releaseTargetsByBackend("none");
  });
});

describe("plan 88: stuck tabs — steps that time out are stopped, closed tabs, honest getTargets", () => {
  let getBrowserManager;

  beforeEach(async () => {
    vi.clearAllMocks();
    getBrowserManager = (await import("../src/browser.js")).getBrowserManager;
    (await import("../src/devtools.js")).runInactivityTick(Date.now() + 3_600_000);
  });

  function cdpSession() {
    return { send: vi.fn().mockResolvedValue({}), detach: vi.fn().mockResolvedValue(undefined) };
  }

  function page({ realId = null, ...overrides } = {}) {
    const session = cdpSession();
    const p = {
      on: vi.fn(),
      url: vi.fn().mockReturnValue("https://example.com/"),
      title: vi.fn().mockResolvedValue("Example"),
      isClosed: vi.fn().mockReturnValue(false),
      goto: vi.fn().mockResolvedValue(undefined),
      reload: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
      evaluate: vi.fn().mockResolvedValue(undefined),
      createCDPSession: vi.fn().mockResolvedValue(session),
      target: () => ({ _targetId: realId }),
      browser: () => ({ target: () => ({ createCDPSession: vi.fn().mockResolvedValue(session) }) }),
      ...overrides,
    };
    p.session = session;
    return p;
  }

  function manager(p, { opMs = 2000, addOns = [] } = {}) {
    return {
      config: { enableDevtoolsMcp: true, devtoolsBackend: "chromium", defaultBackend: "chromium", navWaitUntil: "load", browserOpTimeoutMs: opMs },
      _effectiveAddOns: vi.fn().mockReturnValue(addOns),
      newPage: vi.fn().mockResolvedValue(p),
    };
  }

  const sent = (p) => p.session.send.mock.calls.map((c) => c[0]);

  /**
   * Script the page session's Runtime.evaluate replies, in order: a value is
   * returned as the result, a function is called with the params (to model a
   * reply that is late, never comes, or fails). Other commands resolve {}.
   */
  function evalReplies(p, ...replies) {
    p.session.send.mockImplementation(async (method, params) => {
      if (method !== "Runtime.evaluate") return {};
      const reply = replies.shift();
      return typeof reply === "function" ? reply(params) : { result: { value: reply } };
    });
  }

  it("case 6: an evaluate that outlives its step is stopped by V8 at its deadline, and the next call runs at once", async () => {
    const p = page();
    let v8Timeout = null;
    evalReplies(p,
      // A busy loop: V8's own `timeout` stops it, and Chrome answers with a
      // protocol "Internal error" at the deadline (puppeteer prefixes it).
      (params) => {
        v8Timeout = params.timeout;
        return new Promise((_, reject) => setTimeout(() => reject(new Error("Protocol error (Runtime.evaluate): Internal error")), params.timeout));
      },
      2);
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-spin" });

    const error = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-spin", expression: "while(true){}" }).catch((e) => e);
    expect(v8Timeout).toBeGreaterThan(0);
    expect(error.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(error.message).toMatch(/while running the expression in the page/);
    expect(error.message).toMatch(/expression was stopped at its deadline/);
    expect(error.message).not.toMatch(/write may already/);

    const started = Date.now();
    const next = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-spin", expression: "1+1" });
    expect(next.result).toBe(2);
    expect(Date.now() - started).toBeLessThan(500);
  }, 15000);

  it("case 6b: a promise that never settles is reported as unsettled, not as a stopped script", async () => {
    const p = page();
    evalReplies(p, () => new Promise(() => {}), 2);
    // The reply is waited for a grace period past V8's timeout, which the call
    // budget covers once it is above the cancel reserve.
    getBrowserManager.mockResolvedValue(manager(p, { opMs: 6000 }));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-unsettled" });
    const error = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-unsettled", expression: "new Promise(() => {})" }).catch((e) => e);
    expect(error.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(error.message).toMatch(/promise it returned never settled/);
    expect(error.message).not.toMatch(/stopped at its deadline/);
    expect((await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-unsettled", expression: "1+1" })).result).toBe(2);
  }, 15000);

  it("a thrown error comes back as the expression's own message, without evaluator stack frames", async () => {
    const p = page();
    evalReplies(p, () => ({ exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom\n    at eval (eval at <anonymous> (:152:24), <anonymous>:1:7)" } } }));
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-throw" });
    const error = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-throw", expression: "throw new Error('boom')" }).catch((e) => e);
    expect(error.message).toBe("boom");
  });

  it("case 2: a navigation whose load never finishes is stopped and names the load wait", async () => {
    const p = page();
    p.goto.mockImplementation(async (_url, { timeout }) => {
      const e = new Error(`Navigation timeout of ${timeout} ms exceeded`);
      e.name = "TimeoutError";
      throw e;
    });
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-slow" });

    const error = await handleDevtoolsToolCall("Page.navigate", { targetId: "p88-slow", url: "https://slow.example/" }).catch((e) => e);
    expect(error.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(error.message).toMatch(/while waiting for the page to load \(waitUntil: load\)/);
    expect(error.message).toMatch(/Loading was stopped \(Page\.stopLoading\)/);
    expect(error.timeoutMs).toBeLessThan(2000); // a step budget, below the call's
    expect(sent(p)).toContain("Page.stopLoading");

    const listed = await handleDevtoolsToolCall("Target.getTargets", {});
    const row = listed.targets.find((t) => t.targetId === "p88-slow");
    expect(row.navigation.status).toBe("error");
    expect(row.busy).toBeUndefined();
  }, 15000);

  it("case 1: a refused connection is returned as that error and recorded on the target", async () => {
    const p = page();
    p.goto.mockRejectedValue(new Error("net::ERR_CONNECTION_REFUSED at http://10.0.0.1:1/x"));
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-refused" });
    await expect(handleDevtoolsToolCall("Page.navigate", { targetId: "p88-refused", url: "http://10.0.0.1:1/x" }))
      .rejects.toThrow(/ERR_CONNECTION_REFUSED/);
    expect(sent(p)).not.toContain("Page.stopLoading");
    const listed = await handleDevtoolsToolCall("Target.getTargets", {});
    expect(listed.targets.find((t) => t.targetId === "p88-refused").navigation).toMatchObject({ status: "error" });
  });

  it("case 4: a navigation replaced by another one says so and where the tab is", async () => {
    const p = page();
    p.goto.mockRejectedValue(new Error("net::ERR_ABORTED at https://slow.example/"));
    p.url.mockReturnValue("https://user.example/");
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-replaced" });
    const error = await handleDevtoolsToolCall("Page.navigate", { targetId: "p88-replaced", url: "https://slow.example/" }).catch((e) => e);
    expect(error.code).toBe("NAVIGATION_REPLACED");
    expect(error.message).toMatch(/replaced by another one .* it is at https:\/\/user\.example\//);
  });

  it("B4: a tab closed while an expression ran is reported as closed, not as a navigation", async () => {
    let closed = false;
    const p = page({ isClosed: vi.fn(() => closed) });
    evalReplies(p, async () => {
      closed = true;
      throw new Error("Protocol error (Runtime.evaluate): Inspected target navigated or closed");
    });
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-closed" });
    const error = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-closed", expression: "new Promise(() => {})" }).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("TARGET_CLOSED");
    expect(error.message).toMatch(/was closed while Runtime\.evaluate ran/);
  });

  it("a timed-out call names the step it was stuck on and shows the target as busy meanwhile", async () => {
    const p = page();
    p.evaluate.mockImplementation(() => new Promise(() => {}));
    p.createCDPSession.mockResolvedValue({ send: vi.fn(() => new Promise(() => {})), detach: vi.fn() });
    getBrowserManager.mockResolvedValue(manager(p, { opMs: 1000 }));
    const { handleDevtoolsToolCall, formatDevtoolsToolResponse } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-busy" });
    const pending = handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-busy", expression: "x" }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 100));
    const listed = await handleDevtoolsToolCall("Target.getTargets", {});
    const row = listed.targets.find((t) => t.targetId === "p88-busy");
    expect(row.busy).toMatchObject({ operation: "Runtime.evaluate", step: "running the expression in the page" });
    expect(formatDevtoolsToolResponse("Target.getTargets", listed).content[0].text).toMatch(/⏳ busy: Runtime\.evaluate — running the expression in the page/);
    const error = await pending;
    expect(error.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(error.message).toMatch(/running the expression in the page|stopping the expression/);
  }, 15000);

  it("plan 90 B2: a tool result never reports its own call as busy", async () => {
    const p = page();
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "b2-self" });
    p.keyboard = { down: vi.fn(), up: vi.fn(), press: vi.fn(), type: vi.fn(), sendCharacter: vi.fn() };
    const result = await handleDevtoolsToolCall("Input.dispatchKeyEvent", { targetId: "b2-self", key: "Enter" }).catch((e) => ({ error: e }));
    if (!result.error) expect(result.busy).toBeUndefined();
    const reloaded = await handleDevtoolsToolCall("Page.reload", { targetId: "b2-self" }).catch(() => ({}));
    expect(reloaded.busy).toBeUndefined();
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: "b2-self" });
  });

  it("plan 90 B2: a quick read beside a long write does not hide the write in getTargets", async () => {
    const p = page();
    p.evaluate.mockImplementation(() => new Promise(() => {}));
    p.createCDPSession.mockResolvedValue({ send: vi.fn(() => new Promise(() => {})), detach: vi.fn() });
    getBrowserManager.mockResolvedValue(manager(p, { opMs: 1500 }));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "b2-pair" });
    const write = handleDevtoolsToolCall("Runtime.evaluate", { targetId: "b2-pair", expression: "x" }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 100));
    // A read on the same tab starts and finishes (or fails) while the write is still running.
    await handleDevtoolsToolCall("Network.getRequests", { targetId: "b2-pair" }).catch(() => {});
    const listed = await handleDevtoolsToolCall("Target.getTargets", {});
    const row = listed.targets.find((t) => t.targetId === "b2-pair");
    expect(row.busy).toMatchObject({ operation: "Runtime.evaluate" });
    await write;
    await handleDevtoolsToolCall("Target.closeTarget", { targetId: "b2-pair" }).catch(() => {});
  }, 15000);

  it("B3: a relay tab opened under navigator's own id is listed once, with the url and title the browser shows", async () => {
    const { relayServer } = await import("../src/relay-server.js");
    relayServer._entries.set("R88", {
      name: "R88",
      status: "connected",
      ws: { readyState: 1, OPEN: 1 },
      tabsAt: Date.now(),
      tabs: [
        { targetId: "REAL-88", type: "page", url: "chrome-error://chromewebdata/", title: "10.0.0.1" },
        { targetId: "OTHER-88", type: "page", url: "https://other/", title: "Other" },
      ],
      clients: new Map(),
    });
    try {
      const p = page({ realId: "REAL-88", url: vi.fn().mockReturnValue("http://10.0.0.1:1/stale") });
      const m = manager(p, { addOns: [{ name: "R88", type: "navigator-cdp", status: "connected" }] });
      getBrowserManager.mockResolvedValue(m);
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-alias", browser: "R88" });
      const listed = await handleDevtoolsToolCall("Target.getTargets", {});
      const ids = listed.targets.map((t) => t.targetId);
      expect(ids).toContain("p88-alias");
      expect(ids).not.toContain("REAL-88");
      expect(ids).toContain("OTHER-88");
      const row = listed.targets.find((t) => t.targetId === "p88-alias");
      expect(row).toMatchObject({ realTargetId: "REAL-88", url: "chrome-error://chromewebdata/", title: "10.0.0.1" });
    } finally {
      relayServer._entries.delete("R88");
    }
  });

  it("case 5: a queued navigate sizes its load wait from what is left of its call, so it cannot outlive it", async () => {
    const p = page();
    const timeouts = [];
    p.goto.mockImplementation((_url, { timeout }) => {
      timeouts.push(timeout);
      return new Promise((_, reject) => setTimeout(() => {
        const e = new Error(`Navigation timeout of ${timeout} ms exceeded`);
        e.name = "TimeoutError";
        reject(e);
      }, timeout));
    });
    getBrowserManager.mockResolvedValue(manager(p, { opMs: 6000 }));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-queue" });
    const first = handleDevtoolsToolCall("Page.navigate", { targetId: "p88-queue", url: "https://a.example/" }).catch((e) => e);
    await new Promise((r) => setTimeout(r, 50));
    const second = handleDevtoolsToolCall("Page.navigate", { targetId: "p88-queue", url: "https://b.example/" }).catch((e) => e);
    const [e1, e2] = await Promise.all([first, second]);
    expect(e1.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(e2.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
    expect(timeouts[0]).toBeLessThanOrEqual(2500);   // 6000 budget − 3500 cancel reserve
    expect(timeouts[0]).toBeGreaterThan(2400);
    expect(timeouts[1]).toBeLessThan(timeouts[0]); // the queued one got only what was left
    const started = Date.now();
    evalReplies(p, 2);
    expect((await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-queue", expression: "1+1" })).result).toBe(2);
    expect(Date.now() - started).toBeLessThan(500);
  }, 20000);

  it("case 8: a load started by Target.createTarget that times out is stopped", async () => {
    const p = page();
    p.goto.mockImplementation(async () => {
      const e = new Error("Navigation timeout of 100 ms exceeded");
      e.name = "TimeoutError";
      throw e;
    });
    getBrowserManager.mockResolvedValue(manager(p));
    const { handleDevtoolsToolCall } = await import("../src/devtools.js");
    await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-create-slow", url: "https://slow.example/" });
    await new Promise((r) => setTimeout(r, 50));
    expect(sent(p)).toContain("Page.stopLoading");
  });

  describe("on a relay (user) browser", () => {
    const addOns = [{ name: "R88r", type: "navigator-cdp", status: "connected" }];
    let relayServer;
    beforeEach(async () => {
      relayServer = (await import("../src/relay-server.js")).relayServer;
      relayServer._entries.set("R88r", { name: "R88r", status: "connected", ws: { readyState: 1, OPEN: 1 }, tabsAt: Date.now(), tabs: [{ targetId: "REAL-R", type: "page", url: "https://r/", title: "R" }], clients: new Map() });
    });
    afterEach(() => {
      relayServer._entries.delete("R88r");
      vi.restoreAllMocks();
    });

    it("case 6: a busy loop runs with V8's own timeout (terminateExecution is refused by the extension)", async () => {
      const p = page({ realId: "REAL-R" });
      const cdp = vi.spyOn(relayServer, "sendCdpCommand").mockResolvedValueOnce({
        result: { exceptionDetails: { text: "Uncaught", exception: { description: "Error: Execution was terminated" } } }
      }).mockResolvedValueOnce({ result: { result: { type: "number", value: 2 } } });
      getBrowserManager.mockResolvedValue(manager(p, { addOns }));
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-r-spin", browser: "R88r" });
      const error = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-r-spin", expression: "while(true){}" }).catch((e) => e);
      expect(error.code).toBe("DEVTOOLS_OPERATION_TIMEOUT");
      expect(error.message).toMatch(/expression was stopped at its deadline/);
      const sentCall = cdp.mock.calls[0][1];
      expect(sentCall).toMatchObject({ method: "Runtime.evaluate", targetId: "REAL-R" });
      expect(sentCall.params.timeout).toBe(error.timeoutMs);
      expect(sentCall.params.timeout).toBeLessThanOrEqual(58000); // capped under the relay's 60 s reply deadline
      expect(cdp.mock.calls.map((c) => c[1].method)).not.toContain("Runtime.terminateExecution");
      const next = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-r-spin", expression: "1+1" });
      expect(next.result).toBe(2);
    });

    it("a thrown error comes back as the expression's message", async () => {
      const p = page({ realId: "REAL-R" });
      vi.spyOn(relayServer, "sendCdpCommand").mockResolvedValueOnce({
        result: { exceptionDetails: { text: "Uncaught", exception: { description: "ReferenceError: nope is not defined  [evaluated: nope]\n    at <anonymous>:1:1" } } }
      });
      getBrowserManager.mockResolvedValue(manager(p, { addOns }));
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-r-throw", browser: "R88r" });
      await expect(handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-r-throw", expression: "nope" }))
        .rejects.toThrow(/^nope is not defined  \[evaluated: nope\]$/);
    });

    it("case 9: after the browser link drops and comes back, the same id drives the same tab on the new connection", async () => {
      const oldBrowser = { connected: true };
      const oldPage = page({ realId: "REAL-R" });
      oldPage.browser = () => oldBrowser;
      const newPage = page({ realId: "REAL-R" });
      newPage.browser = () => ({ connected: true });
      newPage.title.mockResolvedValue("After");
      const m = manager(oldPage, { addOns });
      m.attachToExistingTarget = vi.fn().mockResolvedValue({ page: newPage, backend: "R88r" });
      getBrowserManager.mockResolvedValue(m);
      vi.spyOn(relayServer, "sendCdpCommand").mockResolvedValue({ result: { result: { type: "string", value: "new" } } });
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-r-reconnect", browser: "R88r" });
      oldBrowser.connected = false; // the link dropped; navigator reconnected
      const r = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-r-reconnect", expression: "1" });
      expect(r.result).toBe("new");
      expect(m.attachToExistingTarget).toHaveBeenCalledWith("REAL-R", expect.anything());
    });

    it("case 9: a navigation cut off by the drop is stopped over the relay before re-attaching", async () => {
      const oldBrowser = { connected: true };
      const oldPage = page({ realId: "REAL-R" });
      oldPage.browser = () => oldBrowser;
      oldPage.goto.mockImplementation(async () => { oldBrowser.connected = false; throw new Error("Protocol error (Page.navigate): browser disconnected"); });
      const newPage = page({ realId: "REAL-R" });
      newPage.browser = () => ({ connected: true });
      const m = manager(oldPage, { addOns });
      const order = [];
      m.attachToExistingTarget = vi.fn(async () => { order.push("attach"); return { page: newPage, backend: "R88r" }; });
      getBrowserManager.mockResolvedValue(m);
      vi.spyOn(relayServer, "sendCdpCommand").mockImplementation(async (_name, cmd) => {
        order.push(cmd.method);
        return { result: cmd.method === "Runtime.evaluate" ? { result: { value: 1 } } : {} };
      });
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-r-cut", browser: "R88r" });
      const cut = await handleDevtoolsToolCall("Page.navigate", { targetId: "p88-r-cut", url: "https://slow.example/" }).catch((e) => e);
      expect(cut.code).toBe("CONNECTION_LOST");
      expect(cut.message).toMatch(/connection to R88r dropped while it ran \(Protocol error \(Page\.navigate\): browser disconnected\)/);
      expect(cut.message).toMatch(/next call on this target re-attaches/);
      await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-r-cut", expression: "1" });
      expect(order.slice(0, 2)).toEqual(["Page.stopLoading", "attach"]);
    });

    it("case 9: a tab that is gone after the reconnect is reported as lost, not hung", async () => {
      const oldBrowser = { connected: true };
      const oldPage = page({ realId: "REAL-GONE" });
      oldPage.browser = () => oldBrowser;
      const m = manager(oldPage, { addOns });
      m.attachToExistingTarget = vi.fn().mockResolvedValue({ notFound: true, failure: "no such target" });
      getBrowserManager.mockResolvedValue(m);
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-r-gone", browser: "R88r" });
      oldBrowser.connected = false;
      await expect(handleDevtoolsToolCall("Runtime.evaluate", { targetId: "p88-r-gone", expression: "1" }))
        .rejects.toThrow(/connection to its browser dropped and the tab was not there/);
    });

    it("case 8: a screenshot of a background tab fails at once with what to do", async () => {
      const p = page({ realId: "REAL-R" });
      p.evaluate.mockResolvedValue("hidden");
      p.screenshot = vi.fn(() => new Promise(() => {}));
      getBrowserManager.mockResolvedValue(manager(p, { addOns }));
      const { handleDevtoolsToolCall, captureTargetScreenshot } = await import("../src/devtools.js");
      await handleDevtoolsToolCall("Target.createTarget", { targetId: "p88-r-shot", browser: "R88r" });
      const started = Date.now();
      const error = await captureTargetScreenshot({ targetId: "p88-r-shot" }).catch((e) => e);
      expect(error.code).toBe("TARGET_NOT_VISIBLE");
      expect(error.message).toMatch(/Run Target\.activateTarget/);
      expect(p.screenshot).not.toHaveBeenCalled();
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });

  it("B5: the first call on a not-yet-adopted user tab gets the user-browser budget", async () => {
    const { relayServer } = await import("../src/relay-server.js");
    relayServer._entries.set("R88b", { name: "R88b", status: "connected", ws: { readyState: 1, OPEN: 1 }, tabsAt: Date.now(), tabs: [{ targetId: "USER-TAB-88", type: "page", url: "https://u/", title: "U" }], clients: new Map() });
    try {
      getBrowserManager.mockResolvedValue({
        ...manager(page(), { opMs: 300 }),
        attachToExistingTarget: vi.fn(() => new Promise(() => {})),
      });
      const { handleDevtoolsToolCall } = await import("../src/devtools.js");
      const error = await handleDevtoolsToolCall("Runtime.evaluate", { targetId: "USER-TAB-88", expression: "1" }).catch((e) => e);
      expect(error.timeoutMs).toBe(900); // 3 × 300
      expect(error.message).toMatch(/while attaching to the tab/);
    } finally {
      relayServer._entries.delete("R88b");
    }
  }, 10000);
});
