// Plan 85 — unit tests for the server auth / hardening fixes.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import http from "node:http";

import {
  redactArgs,
  redactSecretText,
  isSecretConfigKey,
  maskConsoleConfigPayload,
  dropMaskedSecretUpdates,
  SECRET_MASK,
} from "../src/secret-redaction.js";
import { ConsoleAccessPolicy, CONSOLE_UNPROTECTED_ERROR } from "../src/console-access.js";
import { parseJsonRpcText, dispatchJsonRpc, MAX_JSONRPC_BATCH } from "../src/jsonrpc.js";
import { ExtractHtmlCache } from "../src/extract-html-cache.js";
import { parseViewportArg, MAX_VIEWPORT_DIMENSION } from "../src/viewport.js";
import { availableOutputModes, resolveOutputMode } from "../src/page-responses.js";
import { VncManager } from "../src/vnc-manager.js";
import { issueConsoleToken, consoleCookieHeader } from "../src/console-auth.js";

describe("secret-redaction (fix 2)", () => {
  it("keeps the tool-errors.log contract: sensitive keys, typed text, scripts, long strings", () => {
    const out = redactArgs({ apiKey: "abc", text: "hunter2", script: "return 1", url: "https://e.com", long: "x".repeat(300) });
    expect(out.apiKey).toBe("[REDACTED]");
    expect(out.text).toBe("<7 chars>");
    expect(out.script).toBe("<8 chars>");
    expect(out.url).toBe("https://e.com");
    expect(out.long).toHaveLength(203);
  });

  it("redacts nested raw CDP params and headers", () => {
    const out = redactArgs({
      method: "Input.insertText",
      params: { text: "s3cret-pass", headers: { Authorization: "Bearer zzz" } },
      hint: { script: "abc" },
    });
    expect(out.params.text).toBe("<11 chars>");
    expect(out.params.headers.Authorization).toBe("[REDACTED]");
    expect(out.hint.script).toBe("<3 chars>");
    expect(JSON.stringify(out)).not.toContain("s3cret-pass");
  });

  it("is idempotent for length markers (re-redacting a stored row)", () => {
    expect(redactArgs(redactArgs({ text: "hunter2" })).text).toBe("<7 chars>");
  });

  it("masks key= params, Bearer tokens and nvg_ keys in free text", () => {
    const text = redactSecretText("ws://h/browser/x?key=topsecret&a=1 Authorization: Bearer abcdefghijkl nvg_" + "A".repeat(30));
    expect(text).not.toContain("topsecret");
    expect(text).not.toContain("abcdefghijkl");
    expect(text).not.toContain("A".repeat(30));
    expect(text).toContain("key=<redacted>&a=1");
  });

  it("masks secret config keys in config/env/configValues but keeps other values", () => {
    expect(isSecretConfigKey("EXA_API_KEY")).toBe(true);
    expect(isSecretConfigKey("MCP_API_KEYS")).toBe(true);
    expect(isSecretConfigKey("BROWSER_USER_AGENT")).toBe(false);
    const masked = maskConsoleConfigPayload({
      config: { mcpApiKeys: ["k1", "k2"], exaApiKey: "exa-secret", linkupApiKey: "", headless: true, nested: { token: "t" } },
      env: { EXA_API_KEY: "exa-secret", HEADLESS: "true" },
      configValues: { EXA_API_KEY: "exa-secret", TAVILY_API_KEY: "", HEADLESS: true },
      schema: [1],
    });
    expect(masked.config.mcpApiKeys).toEqual([SECRET_MASK, SECRET_MASK]);
    expect(masked.config.exaApiKey).toBe(SECRET_MASK);
    expect(masked.config.linkupApiKey).toBe("");
    expect(masked.config.nested.token).toBe(SECRET_MASK);
    expect(masked.config.headless).toBe(true);
    expect(masked.env).toEqual({ EXA_API_KEY: SECRET_MASK, HEADLESS: "true" });
    expect(masked.configValues).toEqual({ EXA_API_KEY: SECRET_MASK, TAVILY_API_KEY: "", HEADLESS: true });
    expect(masked.schema).toEqual([1]);
    expect(JSON.stringify(masked)).not.toContain("exa-secret");
  });

  it("drops a mask echoed back unchanged, keeps real edits", () => {
    expect(dropMaskedSecretUpdates({ EXA_API_KEY: SECRET_MASK, TAVILY_API_KEY: "new", HEADLESS: SECRET_MASK }))
      .toEqual({ TAVILY_API_KEY: "new", HEADLESS: SECRET_MASK });
  });
});

describe("ConsoleAccessPolicy (fix 1 / 10)", () => {
  const config = (extra = {}) => ({ mcpApiKeys: ["nvg_admin", "nvg_narrow"], ...extra });
  const policy = (password = "") => new ConsoleAccessPolicy({
    consoleKey: "nvg_console_internal",
    getPassword: () => password,
    isPrivilegedKey: (key) => key === "nvg_admin",
  });
  const req = (headers = {}) => ({ headers, socket: { remoteAddress: "127.0.0.1" } });

  it("no password + MCP open → open (documented no-login mode)", () => {
    expect(policy().authorizeAdmin(req(), config({ mcpAllowUnauthenticated: true }))).toMatchObject({ ok: true, via: "open" });
    expect(policy().authorizeAdmin(req(), config())).toMatchObject({ ok: true, via: "open" });
  });

  it("no password + MCP keys required → 403 with the CONSOLE_PASSWORD hint", () => {
    const verdict = policy().authorizeAdmin(req(), config({ mcpAllowUnauthenticated: false }));
    expect(verdict).toMatchObject({ ok: false, status: 403, error: CONSOLE_UNPROTECTED_ERROR });
    expect(verdict.error).toMatch(/CONSOLE_PASSWORD/);
  });

  it("no password + MCP keys required → privileged key passes, restricted or unknown key does not", () => {
    const cfg = config({ mcpAllowUnauthenticated: false });
    expect(policy().authorizeAdmin(req({ authorization: "Bearer nvg_admin" }), cfg)).toMatchObject({ ok: true, via: "key" });
    expect(policy().authorizeAdmin(req({ authorization: "Bearer nvg_narrow" }), cfg).ok).toBe(false);
    expect(policy().authorizeAdmin(req({ authorization: "Bearer nvg_unknown" }), cfg).ok).toBe(false);
    expect(policy().authorizeAdmin(req({ "x-api-key": "nvg_console_internal" }), cfg).ok).toBe(true);
  });

  it("password set → only a signed-in console passes", () => {
    const pw = "pw-123";
    const cookie = consoleCookieHeader(issueConsoleToken(pw)).split(";")[0];
    expect(policy(pw).authorizeAdmin(req({ cookie }), config())).toMatchObject({ ok: true, via: "password" });
    expect(policy(pw).authorizeAdmin(req({ authorization: "Bearer nvg_admin" }), config())).toMatchObject({ ok: false, status: 401 });
  });

  it("canSeeSecrets: console session or any trusted key, never anonymous (even without a password)", () => {
    expect(policy().canSeeSecrets(req(), config())).toBe(false);
    expect(policy().canSeeSecrets(req({ authorization: "Bearer nvg_narrow" }), config())).toBe(true);
    const pw = "pw-123";
    const cookie = consoleCookieHeader(issueConsoleToken(pw)).split(";")[0];
    expect(policy(pw).canSeeSecrets(req({ cookie }), config())).toBe(true);
    expect(policy(pw).canSeeSecrets(req(), config())).toBe(false);
  });
});

describe("jsonrpc envelope (fix 8)", () => {
  it("invalid JSON → -32700, null/scalars → -32600, empty → -32600", () => {
    expect(parseJsonRpcText("{not json").response.error.code).toBe(-32700);
    expect(parseJsonRpcText("null").response.error.code).toBe(-32600);
    expect(parseJsonRpcText("42").response.error.code).toBe(-32600);
    expect(parseJsonRpcText('"x"').response.error.code).toBe(-32600);
    expect(parseJsonRpcText("").response.error.code).toBe(-32600);
    expect(parseJsonRpcText('{"jsonrpc":"2.0","id":1,"method":"x"}')).toMatchObject({ ok: true, body: { id: 1 } });
  });

  it("processes each batch element and drops notification replies", async () => {
    const handle = vi.fn(async (m) => (Object.hasOwn(m, "id") ? { jsonrpc: "2.0", id: m.id, result: m.method } : null));
    const out = await dispatchJsonRpc([
      { jsonrpc: "2.0", id: 1, method: "a" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      7,
      { jsonrpc: "2.0", id: 2, method: "b" },
    ], handle);
    expect(out).toEqual([
      { jsonrpc: "2.0", id: 1, result: "a" },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: expect.any(String) } },
      { jsonrpc: "2.0", id: 2, result: "b" },
    ]);
    expect(handle).toHaveBeenCalledTimes(3);
  });

  it("all-notification batch → null; empty or oversized batch → -32600", async () => {
    expect(await dispatchJsonRpc([{ jsonrpc: "2.0", method: "n" }], async () => null)).toBeNull();
    expect((await dispatchJsonRpc([], async () => null)).error.code).toBe(-32600);
    const big = Array.from({ length: MAX_JSONRPC_BATCH + 1 }, (_, i) => ({ id: i }));
    expect((await dispatchJsonRpc(big, async () => null)).error.code).toBe(-32600);
  });
});

describe("ExtractHtmlCache (fix 7)", () => {
  it("keys each result by its own requested URL, never by the redirect target", () => {
    const cache = new ExtractHtmlCache();
    cache.remember(["https://a.test/", "https://b.test/"], [
      { index: 0, ok: true, url: "https://a.test/final", html: "<p>A</p>" },
      { index: 1, ok: true, url: "https://b.test/", html: "<p>B</p>" },
    ]);
    expect(cache.get("https://a.test/")).toBe("<p>A</p>");
    expect(cache.get("https://b.test/")).toBe("<p>B</p>");
    expect(cache.has("https://a.test/final")).toBe(false);
  });

  it("a redirected result never fills another request's slot", () => {
    const cache = new ExtractHtmlCache();
    cache.remember(["https://a.test/", "https://b.test/"], [
      { index: 0, ok: true, url: "https://elsewhere.test/", html: "<p>A</p>" },
      { index: 1, ok: false, url: "https://b.test/", error: "boom" },
    ]);
    expect(cache.get("https://a.test/")).toBe("<p>A</p>");
    expect(cache.has("https://b.test/")).toBe(false);
  });

  it("skips URLs served from cache and evicts the oldest past maxEntries", () => {
    const cache = new ExtractHtmlCache({ maxEntries: 2 });
    cache.set("u1", "1");
    cache.remember(["u1", "u2"], [{ index: 0, ok: true, html: "new1" }, { index: 1, ok: true, html: "2" }], new Map([["u1", "1"]]));
    expect(cache.get("u1")).toBe("1");
    cache.set("u3", "3");
    expect(cache.has("u1")).toBe(false);
    expect([...cache.lookup(["u2", "u3", "u9"]).keys()]).toEqual(["u2", "u3"]);
  });
});

describe("viewport bounds (fix 9)", () => {
  it("keeps the existing contract", () => {
    expect(parseViewportArg(undefined, true)).toBeNull();
    expect(parseViewportArg({ width: 800 }, true)).toEqual({ width: 800, height: 1080 });
    expect(parseViewportArg({ width: 800.7, height: 600 }, false)).toEqual({ width: 800, height: 600 });
    expect(() => parseViewportArg({ width: 800 }, false)).toThrow(/height is required/);
    expect(() => parseViewportArg({ height: 800 }, true)).toThrow(/width is required/);
    expect(() => parseViewportArg({ width: -1 }, true)).toThrow(/positive/);
  });

  it("rejects dimensions above the cap with a clear error", () => {
    expect(parseViewportArg({ width: MAX_VIEWPORT_DIMENSION, height: MAX_VIEWPORT_DIMENSION }, false))
      .toEqual({ width: MAX_VIEWPORT_DIMENSION, height: MAX_VIEWPORT_DIMENSION });
    expect(() => parseViewportArg({ width: 1e7, height: 1e7 }, false)).toThrow(/at most 16384/);
    expect(() => parseViewportArg({ width: 800, height: 1e7 }, false)).toThrow(/viewport\.height must be at most/);
  });
});

describe("output-mode gating (fix 6)", () => {
  it("advertises file/url only when the server can honor them", () => {
    expect(availableOutputModes({}, "inline")).toEqual(["inline"]);
    expect(availableOutputModes({ screenshotPathPrefix: "/host" }, "inline")).toEqual(["inline", "file"]);
    expect(availableOutputModes({ enableScreenshotDownloadLink: true }, "base64")).toEqual(["base64", "url"]);
  });

  it("falls back to the inline mode with a note naming the missing setting", () => {
    expect(resolveOutputMode("url", {}, "inline")).toMatchObject({ mode: "inline", note: expect.stringMatching(/ENABLE_SCREENSHOT_DOWNLOAD_LINK/) });
    expect(resolveOutputMode("file", {}, "base64")).toMatchObject({ mode: "base64", note: expect.stringMatching(/ENABLE_SCREENSHOT_PATH/) });
    expect(resolveOutputMode("url", { enableScreenshotDownloadLink: true }, "inline")).toEqual({ mode: "url", note: null });
    expect(resolveOutputMode(undefined, {}, "inline")).toEqual({ mode: "inline", note: null });
  });
});

describe("VncManager x11vnc args (fix 5)", () => {
  it("binds loopback only without a password", () => {
    const args = new VncManager({ vncPassword: "" }).buildX11vncArgs();
    expect(args).toContain("-localhost");
    expect(args).toContain("-nopw");
  });

  it("uses a self-deleting password file with VNC_PASSWORD (never argv)", () => {
    const vnc = new VncManager({ vncPassword: "s3cret" });
    const args = vnc.buildX11vncArgs({ writePasswordFile: () => "/tmp/x/passwd" });
    expect(args).not.toContain("-nopw");
    expect(args).not.toContain("-localhost");
    expect(args).toEqual(expect.arrayContaining(["-passwdfile", "rm:/tmp/x/passwd"]));
    expect(args.join(" ")).not.toContain("s3cret");
  });

  it("writes the password file 0600", () => {
    const file = new VncManager({ vncPassword: "s3cret" }).writePasswordFile("s3cret");
    try {
      expect(fs.readFileSync(file, "utf8")).toBe("s3cret\n");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it("reads VNC_PASSWORD from the environment by default", () => {
    process.env.VNC_PASSWORD = "from-env";
    try {
      expect(new VncManager().vncPassword).toBe("from-env");
    } finally {
      delete process.env.VNC_PASSWORD;
    }
  });
});

describe("activity DB (fix 2 / fix 3)", () => {
  const dirs = [];
  afterEach(async () => {
    const { closeDb } = await import("../src/db.js");
    closeDb();
    vi.resetModules();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function load() {
    const db = await import("../src/db.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "navigator-plan85-"));
    dirs.push(dir);
    db.initDb(dir);
    const activity = await import("../src/activity.js");
    return { db, activity };
  }

  it("recordMcpCall stores redacted args, preview and error", async () => {
    const { db, activity } = await load();
    const id = activity.recordMcpCall({
      tool: "Input.insertText",
      args: { targetId: "t1", text: "hunter2", apiKey: "k" },
      responsePreview: "connected to ws://x/?key=gatewaysecret",
      ok: false,
      error: "Bearer abcdefghijklmnop rejected",
      durationMs: 3,
    });
    const row = db.getDb().prepare("SELECT * FROM mcp_calls WHERE id = ?").get(id);
    expect(row.args_json).not.toContain("hunter2");
    expect(JSON.parse(row.args_json)).toMatchObject({ targetId: "t1", text: "<7 chars>", apiKey: "[REDACTED]" });
    expect(row.response_preview).not.toContain("gatewaysecret");
    expect(row.error).not.toContain("abcdefghijklmnop");
  });

  it("getMcpCallForActivity re-redacts rows written before the fix", async () => {
    const { db, activity } = await load();
    const database = db.getDb();
    const now = Date.now();
    const op = database.prepare("INSERT INTO page_ops (ts, tool, url, ok, status) VALUES (?, 'Input.insertText', 't1', 1, 'ok')").run(now);
    database.prepare("INSERT INTO mcp_calls (ts, tool, args_json, response_preview, ok, error, source, page_op_id) VALUES (?, 'Input.insertText', ?, ?, 1, '', 'mcp', ?)")
      .run(now, JSON.stringify({ text: "legacy-password" }), "ok", Number(op.lastInsertRowid));
    const call = activity.getMcpCallForActivity(`p-${op.lastInsertRowid}`);
    expect(call.args_json).not.toContain("legacy-password");
    expect(JSON.parse(call.args_json).text).toBe("<15 chars>");
  });

  it("pruneActivity removes mcp_calls older than the retention window", async () => {
    const { db } = await load();
    const database = db.getDb();
    const old = Date.now() - 8 * 86400_000;
    const insert = database.prepare("INSERT INTO mcp_calls (ts, tool, args_json, ok, error, source) VALUES (?, 'web_search', '{}', 1, '', 'mcp')");
    insert.run(old);
    insert.run(Date.now());
    db.pruneActivity(true);
    expect(database.prepare("SELECT COUNT(*) AS c FROM mcp_calls").get().c).toBe(1);
  });
});

describe("navigator.js CLI (fix 9)", () => {
  it("accepts a scheme-less MCP_API_HOST from .env like the server does", async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "navigator-cli-"));
    fs.writeFileSync(path.join(dir, ".env"), `MCP_API_HOST=127.0.0.1\nMCP_API_PORT=${port}\n`);
    try {
      await new Promise((resolve) => {
        const child = spawn(process.execPath, [path.resolve("navigator.js"), "stats", "--json"], {
          cwd: dir,
          env: { PATH: process.env.PATH, HOME: dir },
          stdio: "ignore",
        });
        const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
        child.on("exit", () => { clearTimeout(timer); resolve(); });
      });
      expect(seen).toContain("/health");
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
