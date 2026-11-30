#!/usr/bin/env node
// Dev browsers for the navigator relay extensions (meridian, host side).
//
// Runs a dedicated Google Chrome and a dedicated Firefox — own profiles under
// ~/.cache/navigator-dev, never your everyday browsers — with the repo's
// chrome-extension/ and firefox-extension/ loaded from disk, and pairs each
// with the dev navigator (http://localhost:1994) automatically.
//
//   node testing/dev-browsers/dev-browsers.mjs start   [chrome|firefox|all] [--visible] [--server URL]
//   node testing/dev-browsers/dev-browsers.mjs stop    [chrome|firefox|all]
//   node testing/dev-browsers/dev-browsers.mjs restart [chrome|firefox|all] [--visible]
//   node testing/dev-browsers/dev-browsers.mjs reload  [chrome|firefox|all]   # pick up extension code edits
//   node testing/dev-browsers/dev-browsers.mjs status
//   node testing/dev-browsers/dev-browsers.mjs logs    <chrome|firefox>
//
// Each browser is a systemd user unit (navdev-chrome / navdev-firefox), so it
// outlives the shell that started it. By default they run on a private Xvfb
// display (:97, unit navdev-xvfb) and never appear on your screen; --visible
// puts them on your Wayland desktop instead. See README.md in this folder.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const STATE_DIR = join(homedir(), ".cache/navigator-dev");
const XVFB_DISPLAY = ":97";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- transport

/** Minimal JSON-RPC over WebSocket — shared by the CDP and BiDi clients. */
class RpcSocket {
  constructor(url) { this.url = url; this.nextId = 1; this.pending = new Map(); this.ws = null; }

  async open(timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    let lastError;
    while (Date.now() < deadline) {
      try { await this._connect(); return this; } catch (e) { lastError = e; await sleep(400); }
    }
    throw new Error(`could not open ${this.url}: ${lastError?.message}`);
  }

  _connect() {
    return new Promise((res, rej) => {
      const ws = new WebSocket(this.url);
      ws.onopen = () => { this.ws = ws; res(); };
      ws.onerror = () => rej(new Error("connection refused"));
      ws.onmessage = (ev) => this._onMessage(JSON.parse(ev.data));
      ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error("socket closed")); this.pending.clear(); };
    });
  }

  _onMessage(msg) {
    const p = msg.id && this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(typeof msg.error === "string" ? `${msg.error}: ${msg.message}` : msg.error.message));
    else p.resolve(msg.result);
  }

  send(method, params = {}, extra = {}, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params, ...extra }));
    });
  }

  close() { try { this.ws?.close(); } catch {} }
}

// ---------------------------------------------------------------- processes

/** A systemd --user transient unit. */
class Unit {
  constructor(name) { this.name = name; }
  get active() { return spawnSync("systemctl", ["--user", "is-active", "--quiet", this.name]).status === 0; }
  start(argv, env = {}) {
    spawnSync("systemctl", ["--user", "reset-failed", this.name], { stdio: "ignore" });
    const setenv = Object.entries(env).flatMap(([k, v]) => [`--setenv=${k}=${v}`]);
    execFileSync("systemd-run", ["--user", `--unit=${this.name}`, "--quiet", "--collect", ...setenv, ...argv], { stdio: "inherit" });
  }
  stop() { if (this.active) spawnSync("systemctl", ["--user", "stop", this.name], { stdio: "inherit" }); }
  logs(lines = 80) { spawnSync("journalctl", ["--user", "-u", this.name, "-o", "cat", "--no-pager", "-n", String(lines)], { stdio: "inherit" }); }
}

/** Where the browsers draw: the private Xvfb display, or the user's desktop. */
class Display {
  constructor(visible) { this.visible = visible; this.xvfb = new Unit("navdev-xvfb"); }
  async ensure() {
    if (this.visible || this.xvfb.active) return;
    this.xvfb.start(["/usr/bin/Xvfb", XVFB_DISPLAY, "-screen", "0", "1600x1000x24", "-nolisten", "tcp"]);
    await sleep(800);
  }
  env() {
    if (!this.visible) return { DISPLAY: XVFB_DISPLAY };
    const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
    return { WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "wayland-0", XDG_RUNTIME_DIR: runtime, MOZ_ENABLE_WAYLAND: "1" };
  }
}

/** Fresh pairing PINs are printed by the dev navigator container. */
class PinSource {
  constructor(container = "navigator") { this.container = container; }
  async waitFor(browserName, sinceIso, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    const marker = `"${browserName}" wants to connect`;
    while (Date.now() < deadline) {
      const out = spawnSync("docker", ["logs", "--since", sinceIso, this.container], { encoding: "utf8" });
      const lines = `${out.stdout}\n${out.stderr}`.split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes(marker)) continue;
        const m = (lines[i + 1] || "").match(/PIN:\s*(\d{4,8})/);
        if (m) return m[1];
      }
      await sleep(700);
    }
    throw new Error(`no PIN for "${browserName}" in \`docker logs ${this.container}\` — is the dev navigator running?`);
  }
}

// ---------------------------------------------------------------- browsers

/**
 * One dev browser. Subclasses supply the launch command and a way to open the
 * extension's popup.html in a tab and run code in it; pairing is shared, because
 * both extensions answer the same popup messages (connect / send-pin / popup-query).
 */
class DevBrowser {
  constructor({ key, label, port, defaultName, extensionDir }) {
    Object.assign(this, { key, label, port, defaultName, extensionDir });
    this.unit = new Unit(`navdev-${key}`);
    this.profileDir = join(STATE_DIR, "profiles", key);
  }

  async start({ display, server, name }) {
    if (this.unit.active) { console.log(`${this.label}: already running (${this.unit.name})`); }
    else {
      await display.ensure();
      mkdirSync(this.profileDir, { recursive: true });
      this.prepareProfile();
      this.unit.start(this.launchArgv(display), display.env());
      console.log(`${this.label}: started ${this.unit.name} (${display.visible ? "on your desktop" : `hidden, Xvfb ${XVFB_DISPLAY}`})`);
    }
    const page = await this.openExtensionPage();
    try {
      await this.ensurePaired(page, server, name);
      await this.afterPair(page);
    } finally { await page.close(); }
  }

  async ensurePaired(page, server, name) {
    const ask = async (msg) => JSON.parse(await page.eval(`new Promise(r => chrome.runtime.sendMessage(${JSON.stringify(msg)}, x => r(JSON.stringify(x ?? null))))`));
    // Right after launch the extension's background may not be listening yet
    // ("Receiving end does not exist"): retry the first query briefly.
    let st;
    for (let attempt = 0; ; attempt++) {
      try {
        st = await ask({ type: "popup-query" });
        break;
      } catch (error) {
        if (attempt >= 10) throw error;
        await sleep(500);
      }
    }
    if (st?.hasToken && !st.connected) {
      // Already paired once: the extension reconnects by itself with its token.
      for (let i = 0; i < 12 && !st.connected; i++) { await sleep(1000); st = await ask({ type: "popup-query" }); }
    }
    const sameTarget = st?.connected && st.serverUrl?.replace(/\/+$/, "") === server && st.browserName === name;
    if (sameTarget) { console.log(`${this.label}: connected to ${server} as "${name}"`); return; }

    console.log(`${this.label}: pairing with ${server} as "${name}"…`);
    const since = new Date(Date.now() - 2000).toISOString();
    await ask({ type: "connect", serverUrl: server, browserName: name });
    const pin = await new PinSource().waitFor(name, since);
    await ask({ type: "send-pin", pin });
    for (let i = 0; i < 15; i++) {
      await sleep(1000);
      st = await ask({ type: "popup-query" });
      if (st?.connected) { console.log(`${this.label}: paired and connected (PIN ${pin})`); return; }
    }
    throw new Error(`${this.label}: not connected after PIN — last state ${JSON.stringify(st)?.slice(0, 300)}`);
  }

  async afterPair() {}
  stop() { this.unit.stop(); console.log(`${this.label}: stopped`); }
}

class ChromeDevBrowser extends DevBrowser {
  constructor() {
    super({ key: "chrome", label: "Chrome", port: 9333, defaultName: "dev-chrome", extensionDir: join(REPO, "chrome-extension") });
    this.bin = "/usr/bin/google-chrome";
  }

  prepareProfile() {}

  launchArgv(display) {
    // chrome-host.mjs owns the DevTools pipe that Extensions.loadUnpacked needs
    // (branded Chrome ignores --load-extension since 137).
    const argv = [process.execPath, join(HERE, "chrome-host.mjs"), this.bin, this.profileDir, String(this.port), this.extensionDir];
    if (display.visible) argv.push("--ozone-platform=wayland");
    return argv;
  }

  async extensionId() {
    const file = join(this.profileDir, "navigator-extension-id");
    for (let i = 0; i < 40 && !existsSync(file); i++) await sleep(250);
    if (!existsSync(file)) throw new Error("Chrome: extension did not load — see `dev-browsers.mjs logs chrome`");
    return readFileSync(file, "utf8").trim();
  }

  async openExtensionPage() {
    const id = await this.extensionId();
    let version;
    for (let i = 0; i < 40 && !version; i++) {
      try { version = await (await fetch(`http://127.0.0.1:${this.port}/json/version`)).json(); } catch { await sleep(250); }
    }
    const cdp = await new RpcSocket(version.webSocketDebuggerUrl).open();
    const { targetId } = await cdp.send("Target.createTarget", { url: `chrome-extension://${id}/popup.html`, background: true });
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    await sleep(600);
    return {
      eval: async (expression) => {
        const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, { sessionId });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      },
      reloadExtension: () => cdp.send("Runtime.evaluate", { expression: "chrome.runtime.reload()" }, { sessionId }).catch(() => {}),
      close: async () => { await cdp.send("Target.closeTarget", { targetId }).catch(() => {}); cdp.close(); }
    };
  }

  async reload() {
    if (!this.unit.active) throw new Error("Chrome is not running — start it first");
    const page = await this.openExtensionPage();
    await page.reloadExtension();
    await sleep(500);
    await page.close();
    console.log("Chrome: extension reloaded from disk (pairing kept; it reconnects by itself)");
  }
}

class FirefoxDevBrowser extends DevBrowser {
  // Pinned extension UUID, so the moz-extension:// origin is known before launch:
  // Firefox's Remote Agent only accepts the extension's BiDi socket from an
  // exactly allow-listed origin (--remote-allow-origins, no wildcards).
  static UUID = "0d5c2a7e-1f3b-4c8e-9a6d-2b7e5f9c4a11";
  static ADDON_ID = "navigator-browser-relay@navigator.local";

  constructor() {
    super({ key: "firefox", label: "Firefox", port: 9444, defaultName: "dev-firefox", extensionDir: join(REPO, "firefox-extension") });
    this.origin = `moz-extension://${FirefoxDevBrowser.UUID}`;
  }

  prepareProfile() {
    const prefs = {
      "extensions.webextensions.uuids": JSON.stringify({ [FirefoxDevBrowser.ADDON_ID]: FirefoxDevBrowser.UUID }),
      // Temporary add-ons are reinstalled on every launch; keep their storage
      // (the pairing token) and UUID across that.
      "extensions.webextensions.keepStorageOnUninstall": true,
      "extensions.webextensions.keepUuidOnUninstall": true,
      "browser.shell.checkDefaultBrowser": false,
      "browser.aboutwelcome.enabled": false,
      "browser.startup.homepage_override.mstone": "ignore",
      "browser.sessionstore.resume_from_crash": false,
      "browser.tabs.warnOnClose": false,
      "datareporting.policy.dataSubmissionEnabled": false,
      "toolkit.telemetry.reportingpolicy.firstRun": false
    };
    const lines = Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`);
    writeFileSync(join(this.profileDir, "user.js"), `// written by testing/dev-browsers/dev-browsers.mjs\n${lines.join("\n")}\n`);
  }

  launchArgv() {
    return ["/usr/bin/firefox", "--new-instance", "-profile", this.profileDir,
      "--remote-debugging-port", String(this.port), "--remote-allow-origins", this.origin,
      // Test-only: lets this driver use Firefox's privileged (chrome) scope to open
      // the extension's popup.html in a tab — BiDi refuses to navigate to moz-extension://.
      "--remote-allow-system-access", "about:blank"];
  }

  /**
   * Firefox allows one WebDriver session, and the extension needs it for its own
   * CDP→BiDi bridge. So this driver session is short: install the temporary
   * add-on, pair, then hand the Remote Agent over to the extension.
   */
  async openExtensionPage() {
    const bidi = await new RpcSocket(`ws://127.0.0.1:${this.port}/session`).open(20_000);
    await bidi.send("session.new", { capabilities: {} });
    await bidi.send("webExtension.install", { extensionData: { type: "path", path: this.extensionDir } });
    const popupUrl = `${this.origin}/popup.html`;
    const { contexts: windows } = await bidi.send("browsingContext.getTree", { "moz:scope": "chrome" });
    await bidi.send("script.evaluate", {
      target: { context: windows[0].context }, awaitPromise: false,
      expression: `gBrowser.addTab(${JSON.stringify(popupUrl)}, { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }), true`
    });
    let context;
    for (let i = 0; i < 30 && !context; i++) {
      await sleep(300);
      const { contexts } = await bidi.send("browsingContext.getTree", {});
      context = contexts.find((c) => c.url === popupUrl)?.context;
    }
    if (!context) throw new Error("Firefox: extension popup tab did not open — see `dev-browsers.mjs logs firefox`");
    await sleep(600);
    return {
      eval: async (expression) => {
        const r = await bidi.send("script.evaluate", { target: { context }, expression, awaitPromise: true });
        if (r.type !== "success") throw new Error(r.exceptionDetails?.text || "evaluate failed");
        return r.result.value;
      },
      close: async () => {
        await bidi.send("browsingContext.close", { context }).catch(() => {});
        await bidi.send("session.end").catch(() => {});
        bidi.close();
      }
    };
  }

  async afterPair(page) {
    // Once our session has ended, have the extension (re)open its BiDi socket.
    // The timer runs in the extension's background page, which outlives the tab.
    const bidiUrl = `ws://127.0.0.1:${this.port}/session`;
    await page.eval(`chrome.runtime.getBackgroundPage
      ? new Promise(r => chrome.runtime.getBackgroundPage(bg => { bg.setTimeout(() => bg.BidiClient.connect(${JSON.stringify(bidiUrl)}), 1500); bg.Config.saveBidiUrl(${JSON.stringify(bidiUrl)}, () => r(true)); }))
      : false`);
  }

  async reload() {
    // A temporary add-on is read from disk at install, so a restart reinstalls
    // it; storage (and the pairing token) survives via keepStorageOnUninstall.
    this.unit.stop();
    await sleep(800);
  }
}

// ---------------------------------------------------------------- CLI

const BROWSERS = { chrome: new ChromeDevBrowser(), firefox: new FirefoxDevBrowser() };

function parseArgs(argv) {
  const opts = { visible: false, server: "http://localhost:1994", names: {} };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--visible") opts.visible = true;
    else if (a === "--server") opts.server = argv[++i].replace(/\/+$/, "");
    else if (a === "--name") opts.name = argv[++i];
    else rest.push(a);
  }
  const [command = "status", which = "all"] = rest;
  return { command, which, opts };
}

function pick(which) {
  if (which === "all") return Object.values(BROWSERS);
  if (!BROWSERS[which]) throw new Error(`unknown browser "${which}" (chrome | firefox | all)`);
  return [BROWSERS[which]];
}

async function status(server) {
  let relay = {};
  try {
    const health = await (await fetch(`${server}/health`)).json();
    relay = Object.fromEntries((health.browsers || []).map((b) => [b.name, b]));
  } catch { console.log(`(dev navigator at ${server} not reachable)`); }
  const xvfb = new Unit("navdev-xvfb");
  console.log(`Xvfb ${XVFB_DISPLAY}: ${xvfb.active ? "running" : "stopped"}`);
  for (const b of Object.values(BROWSERS)) {
    const r = relay[b.defaultName];
    const nav = r ? `${r.status}${r.connected ? " ✓" : ""}` : "not known to navigator yet";
    console.log(`${b.label.padEnd(8)} ${b.unit.active ? "running" : "stopped"}  port ${b.port}  relay "${b.defaultName}": ${nav}`);
  }
}

async function main() {
  const { command, which, opts } = parseArgs(process.argv.slice(2));
  const display = new Display(opts.visible);
  const nameFor = (b) => (opts.name && which !== "all" ? opts.name : b.defaultName);
  switch (command) {
    case "start":
      for (const b of pick(which)) await b.start({ display, server: opts.server, name: nameFor(b) });
      break;
    case "stop":
      for (const b of pick(which)) b.stop();
      if (which === "all") new Unit("navdev-xvfb").stop();
      break;
    case "restart":
      for (const b of pick(which)) { b.stop(); await sleep(800); await b.start({ display, server: opts.server, name: nameFor(b) }); }
      break;
    case "reload":
      for (const b of pick(which)) {
        await b.reload();
        if (!b.unit.active) await b.start({ display, server: opts.server, name: nameFor(b) });
      }
      break;
    case "logs":
      pick(which)[0].unit.logs();
      break;
    case "status":
      await status(opts.server);
      break;
    default:
      console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 15).join("\n").replace(/^\/\/ ?/gm, ""));
  }
}

main().then(() => process.exit(0), (e) => { console.error(`✗ ${e.message}`); process.exit(1); });
