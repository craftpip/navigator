// Plan 90 WP0 — the real HTTP server in the risky configuration the review found:
// no CONSOLE_PASSWORD, MCP_ALLOW_UNAUTHENTICATED=0. Anonymous callers must not read
// operator data, run tools, see pairing PINs, or reach anything from a foreign
// web page / DNS-rebound host name.
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../src/browser.js", () => ({ getBrowserManager: vi.fn() }));
vi.mock("../src/vnc-manager.js", () => {
  const fakeVnc = {
    display: ":99", status: "stopped", steps: [], lastError: null, ownedPids: new Map(),
    start: vi.fn().mockResolvedValue({ ok: true }), stop: vi.fn().mockResolvedValue({ ok: true }),
    getStatus: vi.fn().mockResolvedValue({ running: false })
  };
  return { VncManager: vi.fn(), vncManager: fakeVnc };
});
vi.mock("../src/search.js", () => ({
  browserSearch: vi.fn(),
  browserOpenAndExtract: vi.fn(),
  browserCaptureScreenshot: vi.fn(),
  getSearchBackendHealth: vi.fn().mockReturnValue([]),
  getActivityCounters: vi.fn().mockReturnValue({ searches: 0, searchResults: 0, fetches: 0, screenshots: 0, botBlocks: 0 }),
  getEngineAttemptStats: vi.fn().mockReturnValue({ total: 0, ok: 0, fail: 0, skip: 0, byEngine: {}, recentFailures: [] }),
  getEngineProfiles: vi.fn().mockReturnValue([]),
  reconfigureEngineScheduler: vi.fn()
}));
vi.mock("../src/devtools.js", () => ({
  devtoolsToolDefinitions: [],
  formatDevtoolsToolResponse: vi.fn(),
  handleDevtoolsToolCall: vi.fn(),
  captureTargetScreenshot: vi.fn(),
  getDevtoolsCounters: vi.fn().mockReturnValue({ targetsCreated: 0, targetsClosed: 0, targetsInactivityClosed: 0 })
}));
vi.mock("cloakbrowser", () => ({}));
vi.mock("cloakbrowser/puppeteer", () => ({ launch: vi.fn() }));

const PORT = 18994;
const BASE = `http://127.0.0.1:${PORT}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "security-routes-"));
const hintsPath = path.join(tmpDir, "domain-hints.json");

function makeManager() {
  return {
    config: {
      chromePath: "/usr/bin/chrome", chromeUserDataDir: "/tmp/chrome-test", chromeProfileDir: "Default",
      browserOpTimeoutMs: 60000, headless: true, userAgent: "test-agent", navWaitUntil: "domcontentloaded",
      mcpApiPort: PORT, mcpApiHost: "http://127.0.0.1",
      enableHttpHealth: true, enableHttpMcp: true, enableStdioMcp: false, enableDevtoolsMcp: false,
      mcpAllowUnauthenticated: false, mcpApiKeys: [],
      searchKeepMinWorkingWindows: 2, searchMaxWorkingWindows: 10, searchRouteCircuitOpenMs: 300000,
      openPageMaxParallel: 6, maxConcurrentPageOps: 30, prelaunchBrowser: false, enableHangRestart: false,
      searchRouteWarmupEngines: [], searchEnabledEngines: null, screenshotPathPrefix: null,
      enableScreenshotDownloadLink: false, enableWebConsole: true, domainHintsPath: hintsPath,
      vncEnabled: false, vncPort: 1995, novncPort: 1996, debug: false, logToolErrors: false
    },
    getHealth: vi.fn().mockResolvedValue({
      ok: true,
      browsers: [{ name: "maclap2", status: "auth_pending", pin: "482913", pinExpiresAt: Date.now() + 60000, cdpUrl: "ws://h/browser/maclap2?key=nvg_internal" }],
      pageLimiter: { inUse: 0 }
    }),
    getRelaySummary: vi.fn().mockReturnValue({ pending: [{ name: "maclap2", pin: "482913" }] }),
    getInstanceStats: vi.fn().mockResolvedValue([{ backend: "maclap2", openTabs: [{ url: "https://bank.example/account" }] }]),
    _effectiveAddOns: vi.fn().mockReturnValue([]),
    shutdown: vi.fn().mockResolvedValue(undefined),
    prelaunchIfConfigured: vi.fn().mockResolvedValue(undefined),
    relaunchDefaultBackend: vi.fn().mockResolvedValue({ ok: true })
  };
}

async function waitForServer(url) {
  for (let i = 0; i < 40; i++) {
    try { const res = await fetch(url); if (res.status < 500) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server at ${url} did not become ready`);
}

describe("WP0 route security (no console password, MCP keys required)", () => {
  beforeAll(async () => {
    delete process.env.CONSOLE_PASSWORD;
    fs.writeFileSync(hintsPath, "[]\n");
    const browserMod = await import("../src/browser.js");
    browserMod.getBrowserManager.mockResolvedValue(makeManager());
    await import("../src/mcp-server.js");
    await waitForServer(`${BASE}/health`);
  }, 20000);

  afterAll(() => {
    process.emit("SIGTERM");
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  it("R1: public /health never carries the pending PIN or the gateway key", async () => {
    const res = await fetch(`${BASE}/health`);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain("482913");
    expect(text).not.toContain("nvg_internal");
    expect(JSON.parse(text).browsers[0].pinExpiresAt).toBeGreaterThan(0);
  });

  it("S1: operator data and tool-shaped endpoints are not anonymous", async () => {
    for (const p of ["/stats", "/stats/activity", "/stats/activity-trend", "/console/logs", "/console/api/tabs", "/console/api/hints",
      "/extract?url=https://example.com", "/search?q=x", "/screenshot?url=https://example.com"]) {
      const res = await fetch(`${BASE}${p}`);
      const body = await res.text();
      expect(res.status, p).toBe(403);
      expect(body, p).not.toContain("bank.example");
      expect(body, p).not.toContain("482913");
    }
  });

  it("S2: a cross-site text/plain POST to /mcp is refused before it reaches MCP", async () => {
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "https://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    expect(res.status).toBe(403);
  });

  it("S2: a DNS-rebound host name is refused (421)", async () => {
    const http = await import("node:http");
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: PORT, path: "/health", headers: { host: "rebind.attacker.example:18994" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(421);
  });

  it("a plain non-browser MCP client is still answered (401 for no key, not a guard refusal)", async () => {
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    expect(res.status).toBe(401);
  });
});
