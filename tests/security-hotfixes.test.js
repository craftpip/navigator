// Plan 90 WP0 — security hotfixes found by the whole-project review.
import { describe, expect, it } from "vitest";

import { stripPairingPins } from "../src/secret-redaction.js";
import { ConsoleAccessPolicy } from "../src/console-access.js";
import { issueConsoleToken, consoleCookieHeader } from "../src/console-auth.js";
import { HttpRequestGuard, hostnameOf } from "../src/http-guard.js";
import { assertAllowedUrl, isNavigatorSelfUrl, assertTabScopedCdpCommand } from "../src/url-policy.js";

describe("R1 — pairing PINs are admin secrets in status payloads", () => {
  const health = () => ({
    ok: true,
    browsers: [
      { name: "maclap2", status: "auth_pending", pin: "482913", pinExpiresAt: 1234, cdpUrl: "ws://h/browser/maclap2?key=nvg_internal" },
      { name: "chromium", status: "connected", pin: undefined }
    ],
    relay: { pending: [{ name: "maclap2", pin: "482913", pinExpiresAt: 1234 }] }
  });
  const config = (extra = {}) => ({ mcpApiKeys: ["nvg_admin", "nvg_narrow"], ...extra });
  const policy = (password = "") => new ConsoleAccessPolicy({
    consoleKey: "nvg_console_internal",
    getPassword: () => password,
    isPrivilegedKey: (key) => key === "nvg_admin"
  });
  const req = (headers = {}) => ({ headers, socket: { remoteAddress: "10.0.0.9" } });

  it("stripPairingPins blanks every pin at any depth and keeps the expiry", () => {
    const out = stripPairingPins(health());
    expect(out.browsers[0]).toMatchObject({ name: "maclap2", pin: null, pinExpiresAt: 1234 });
    expect(out.browsers[1].pin).toBeUndefined();
    expect(out.relay.pending[0]).toMatchObject({ pin: null, pinExpiresAt: 1234 });
    expect(JSON.stringify(out)).not.toContain("482913");
  });

  it("anonymous caller on a password-protected server sees neither PIN nor gateway key", () => {
    const out = policy("pw").projectStatus(req(), config(), health());
    const text = JSON.stringify(out);
    expect(text).not.toContain("482913");
    expect(text).not.toContain("nvg_internal");
  });

  it("anonymous caller when MCP requires keys and no password: no PIN", () => {
    const out = policy("").projectStatus(req(), config({ mcpAllowUnauthenticated: false }), health());
    expect(JSON.stringify(out)).not.toContain("482913");
  });

  it("a restricted (non-admin) key sees gateway keys but never a PIN", () => {
    const cfg = config({ mcpAllowUnauthenticated: false });
    const out = policy("").projectStatus(req({ authorization: "Bearer nvg_narrow" }), cfg, health());
    expect(JSON.stringify(out)).not.toContain("482913");
    expect(JSON.stringify(out)).toContain("nvg_internal");
  });

  it("a signed-in console and an admin key see the PIN (they are the ones pairing)", () => {
    const pw = "pw";
    const cookie = consoleCookieHeader(issueConsoleToken(pw)).split(";")[0];
    expect(JSON.stringify(policy(pw).projectStatus(req({ cookie }), config(), health()))).toContain("482913");
    const cfg = config({ mcpAllowUnauthenticated: false });
    expect(JSON.stringify(policy("").projectStatus(req({ authorization: "Bearer nvg_admin" }), cfg, health()))).toContain("482913");
  });

  it("documented open mode (no password, MCP open) keeps showing the PIN to the console", () => {
    const out = policy("").projectStatus(req(), config({ mcpAllowUnauthenticated: true }), health());
    expect(JSON.stringify(out)).toContain("482913");
    expect(JSON.stringify(out)).not.toContain("nvg_internal");
  });
});

describe("S2 — HttpRequestGuard: DNS rebinding and cross-site state changes", () => {
  const guard = (extra = {}) => new HttpRequestGuard({
    getApiHost: () => "http://10.69.1.164",
    getAllowedHosts: () => "",
    isAllowedCorsOrigin: (o) => o === "https://inspector.example",
    ...extra
  });
  const req = (method, headers) => ({ method, headers });
  const url = (path) => new URL(path, "http://x");

  it("accepts IP literals, localhost, Docker service names and host aliases", () => {
    for (const host of ["10.69.1.164:1994", "127.0.0.1:1994", "[::1]:1994", "localhost:1994", "navigator:1994", "host.docker.internal:1994", "app.localhost"]) {
      expect(guard().check(req("GET", { host }), url("/health")), host).toBeNull();
    }
  });

  it("refuses a dotted name nobody configured (DNS rebinding) with 421", () => {
    const verdict = guard().check(req("GET", { host: "rebind.attacker.example:1994" }), url("/stats"));
    expect(verdict).toMatchObject({ status: 421 });
    expect(verdict.error).toMatch(/MCP_ALLOWED_HOSTS/);
  });

  it("accepts MCP_API_HOST's name and MCP_ALLOWED_HOSTS entries; '*' disables the check", () => {
    const named = guard({ getApiHost: () => "https://nav.example.com" });
    expect(named.check(req("GET", { host: "nav.example.com" }), url("/health"))).toBeNull();
    const listed = guard({ getAllowedHosts: () => "a.example, b.example:8443" });
    expect(listed.check(req("GET", { host: "b.example:8443" }), url("/health"))).toBeNull();
    const any = guard({ getAllowedHosts: () => "*" });
    expect(any.check(req("GET", { host: "whatever.example" }), url("/health"))).toBeNull();
  });

  it("refuses a cross-site POST to /mcp (text/plain simple request from a web page)", () => {
    const verdict = guard().check(req("POST", { host: "10.69.1.164:1994", origin: "https://evil.example", "content-type": "text/plain" }), url("/mcp"));
    expect(verdict).toMatchObject({ status: 403 });
  });

  it("refuses cross-site state-changing GETs (/debug/*, /engines/reset, /extract?targetId)", () => {
    const h = { host: "10.69.1.164:1994", "sec-fetch-site": "cross-site" };
    for (const path of ["/debug/detach_all", "/engines/reset", "/extract?url=https://a.b&targetId=t1"]) {
      expect(guard().check(req("GET", h), url(path)), path).toMatchObject({ status: 403 });
    }
    // A cross-site link to a read-only page is just navigation.
    expect(guard().check(req("GET", h), url("/console"))).toBeNull();
  });

  it("lets same-origin console requests, non-browser clients and allowed CORS origins through", () => {
    expect(guard().check(req("POST", { host: "10.69.1.164:1994", origin: "http://10.69.1.164:1994", "sec-fetch-site": "same-origin" }), url("/console/config"))).toBeNull();
    expect(guard().check(req("POST", { host: "10.69.1.164:1994", "content-type": "application/json" }), url("/mcp"))).toBeNull();
    expect(guard().check(req("POST", { host: "10.69.1.164:1994", origin: "https://inspector.example" }), url("/mcp"))).toBeNull();
  });

  it("treats an opaque 'null' origin and a same-site sibling port as cross-site", () => {
    expect(guard().check(req("POST", { host: "10.69.1.164:1994", origin: "null" }), url("/mcp"))).toMatchObject({ status: 403 });
    expect(guard().check(req("POST", { host: "10.69.1.164:1994", origin: "http://10.69.1.164:5431" }), url("/mcp"))).toMatchObject({ status: 403 });
  });

  it("hostnameOf normalises headers, URLs and IPv6", () => {
    expect(hostnameOf("Nav.Example.com:1994")).toBe("nav.example.com");
    expect(hostnameOf("http://10.69.1.164")).toBe("10.69.1.164");
    expect(hostnameOf("[::1]:1994")).toBe("::1");
  });
});

describe("S13 — tools may not open navigator's own address", () => {
  const env = { MCP_API_PORT: "1994", MCP_API_HOST: "http://10.69.1.164" };

  it("matches navigator's port on loopback, the service name and MCP_API_HOST", () => {
    for (const u of ["http://localhost:1994/stats", "http://127.0.0.1:1994/stats/activity/s-1", "http://[::1]:1994/",
      "http://navigator:1994/console/logs", "http://10.69.1.164:1994/console", "https://localhost:1994/x", "http://app.localhost:1994/"]) {
      expect(isNavigatorSelfUrl(u, env), u).toBe(true);
      expect(() => assertAllowedUrl(u, "urls[]", env), u).toThrow(/navigator's own address is blocked/);
    }
  });

  it("leaves other ports and hosts alone (fixtures, LAN benchmark, sidecars, the web)", () => {
    for (const u of ["http://127.0.0.1:8790/form", "http://10.69.1.164:32768/bench", "http://cloak-browser:9222/json",
      "https://example.com/", "http://10.69.1.131:1994/", "data:text/html,x", "about:blank"]) {
      expect(isNavigatorSelfUrl(u, env), u).toBe(false);
    }
  });

  it("ALLOW_SELF_URLS=1 permits it explicitly", () => {
    expect(assertAllowedUrl("http://localhost:1994/docs/", "url", { ...env, ALLOW_SELF_URLS: "1" })).toBe("http://localhost:1994/docs/");
  });
});

describe("B16 — raw Target.sendCommand acts on its own tab only", () => {
  it("refuses Target.* commands that reach other targets or the whole browser", () => {
    for (const method of ["Target.getTargets", "Target.attachToTarget", "Target.createTarget", "Target.setAutoAttach",
      "Target.setDiscoverTargets", "Target.sendMessageToTarget", "Target.disposeBrowserContext", "Browser.close", "Browser.crash"]) {
      expect(() => assertTabScopedCdpCommand(method, {}, "T-mine"), method).toThrow(/Refused/);
    }
  });

  it("allows tab-scoped Target.* only for the caller's own tab", () => {
    expect(() => assertTabScopedCdpCommand("Target.activateTarget", { targetId: "T-mine" }, "T-mine")).not.toThrow();
    expect(() => assertTabScopedCdpCommand("Target.getTargetInfo", {}, "T-mine")).not.toThrow();
    expect(() => assertTabScopedCdpCommand("Target.closeTarget", { targetId: "T-other" }, "T-mine")).toThrow(/not this tab/);
  });

  it("leaves page-domain commands alone", () => {
    for (const method of ["Page.getLayoutMetrics", "Runtime.getProperties", "Emulation.setDeviceMetricsOverride", "DOM.resolveNode", "Browser.getWindowForTarget"]) {
      expect(() => assertTabScopedCdpCommand(method, {}, "T-mine"), method).not.toThrow();
    }
  });
});

describe("plan 90 S3 — 'BROWSERS unset' means the same thing everywhere", () => {
  it("the reset/reconcile value is the startup default, not the schema's cloakbrowser example", async () => {
    const { CONFIG_SCHEMA, unsetValueFor } = await import("../src/config-schema.js");
    const { DEFAULT_BROWSERS_JSON, parseBrowsersEnv } = await import("../src/config.js");
    const entry = CONFIG_SCHEMA.find((e) => e.key === "BROWSERS");
    expect(unsetValueFor(entry)).toBe(DEFAULT_BROWSERS_JSON);
    const fromUnset = parseBrowsersEnv(unsetValueFor(entry)).map((b) => ({ name: b.name, role: b.role }));
    const atStartup = parseBrowsersEnv("").map((b) => ({ name: b.name, role: b.role }));
    expect(fromUnset).toEqual(atStartup);
    expect(JSON.stringify(fromUnset)).not.toContain("cloakbrowser");
  });

  it("keys without a resetValue still reset to their fallback", async () => {
    const { CONFIG_SCHEMA, unsetValueFor } = await import("../src/config-schema.js");
    const headless = CONFIG_SCHEMA.find((e) => e.key === "HEADLESS");
    expect(unsetValueFor(headless)).toBe(headless.fallback);
  });
});

describe("plan 90 S5 — stdout stays clean for stdio MCP", () => {
  it("routes log/info/debug to stderr", async () => {
    const { routeConsoleToStderr } = await import("../src/stdio-log-guard.js");
    const errors = [];
    const fakeConsole = { error: (...a) => errors.push(a.join(" ")), log: () => { throw new Error("stdout write"); } };
    routeConsoleToStderr(fakeConsole);
    fakeConsole.log("hello", 1);
    fakeConsole.info("info");
    fakeConsole.debug("dbg");
    expect(errors).toEqual(["hello 1", "info", "dbg"]);
  });

  it("recognises ENABLE_STDIO_MCP values, and mcp-server imports the guard first", async () => {
    const { stdioRequestedByEnv } = await import("../src/stdio-log-guard.js");
    expect(stdioRequestedByEnv({ ENABLE_STDIO_MCP: "1" })).toBe(true);
    expect(stdioRequestedByEnv({ ENABLE_STDIO_MCP: "true" })).toBe(true);
    expect(stdioRequestedByEnv({ ENABLE_STDIO_MCP: "0" })).toBe(false);
    const fs = await import("node:fs");
    const source = fs.readFileSync(new URL("../src/mcp-server.js", import.meta.url), "utf8");
    const firstImport = source.split("\n").find((line) => line.startsWith("import "));
    expect(firstImport).toMatch(/stdio-log-guard\.js/);
  });
});
