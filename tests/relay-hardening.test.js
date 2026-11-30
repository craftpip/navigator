// Plan 84 §1, §5, §6, §7 — relay gateway auth hook, PIN throttling, name
// validation, known-row-after-auth, pending-pairing protection, token
// revocation on re-pair, and shared extension sessions (refcounted detach,
// -32001 re-attach, tab_detached echo).
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { PairingThrottle, RelayAdmission, RelayServer, RelayCloseCode, validateBrowserName } from "../src/relay-server.js";

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()(); } catch {}
  }
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function freshRelay({ gatewayAuth } = {}) {
  const db = await import("../src/db.js");
  for (const k of db.loadKnownRelayBrowsers()) db.deleteKnownRelayBrowser(k.name);
  for (const s of db.loadRelaySessions()) db.deleteRelaySession(s.name);
  for (const t of db.loadRelayTombstones()) db.deleteRelayTombstone(t.name);
  db.deleteAppState("relay_configured_names");
  const server = http.createServer(() => {});
  server.on("error", () => {});
  const port = await listen(server);
  server.unref?.();
  const relay = new RelayServer();
  relay.init({ server, host: "127.0.0.1", port, navigatorGatewayKey: "internal-k", gatewayAuth });
  cleanups.push(() => new Promise((res) => {
    for (const entry of relay._entries.values()) { try { entry.ws?.close(); } catch {} }
    relay._entries.clear();
    const g = setTimeout(res, 800);
    server.close(() => { clearTimeout(g); res(); });
  }));
  return { relay, wsBase: `ws://127.0.0.1:${port}` };
}

function open(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    cleanups.push(() => { try { ws.close(); } catch {} });
  });
}

function inbox(ws) {
  if (ws._inbox) return ws._inbox;
  const box = { queue: [], waiters: [] };
  ws.on("message", (data) => {
    let msg; try { msg = JSON.parse(String(data)); } catch { return; }
    const i = box.waiters.findIndex((w) => w.pred(msg));
    if (i !== -1) { const w = box.waiters.splice(i, 1)[0]; clearTimeout(w.t); w.res(msg); } else box.queue.push(msg);
  });
  ws._inbox = box;
  return box;
}

function next(ws, pred = () => true, ms = 3000) {
  const box = inbox(ws);
  const i = box.queue.findIndex(pred);
  if (i !== -1) return Promise.resolve(box.queue.splice(i, 1)[0]);
  return new Promise((res, rej) => {
    const w = { pred, res, t: setTimeout(() => { box.waiters.splice(box.waiters.indexOf(w), 1); rej(new Error("message timeout")); }, ms) };
    box.waiters.push(w);
  });
}

function closeCode(ws, ms = 3000) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("close timeout")), ms);
    ws.once("close", (code) => { clearTimeout(t); res(code); });
  });
}

async function hello(wsBase, browserName, extra = {}) {
  const ws = await open(`${wsBase}/relay`);
  inbox(ws);
  ws.send(JSON.stringify({ type: "navigator-hello", browserName, platform: "chrome", ...extra }));
  return ws;
}

async function pair(relay, wsBase, name) {
  const ws = await hello(wsBase, name);
  await next(ws, (m) => m.type === "pin_required");
  ws.send(JSON.stringify({ type: "pin", pin: relay._pairings.get(name).pin.pin }));
  const connected = await next(ws, (m) => m.type === "connected");
  return { ws, token: connected.sessionToken };
}

const wrongPinFor = (relay, name) => (relay._pairings.get(name).pin.pin === "000000" ? "000001" : "000000");

describe("PairingThrottle", () => {
  it("locks after maxFailures in the window, with exponential backoff, and resets", () => {
    let now = 1_000_000;
    const t = new PairingThrottle({ maxFailures: 3, windowMs: 1000, baseLockMs: 100, maxLockMs: 250, now: () => now });
    expect(t.recordFailure("k")).toBe(0);
    expect(t.recordFailure("k")).toBe(0);
    expect(t.recordFailure("k")).toBe(100);
    expect(t.lockedFor("k")).toBe(100);
    now += 100;
    expect(t.lockedFor("k")).toBe(0);
    t.recordFailure("k"); t.recordFailure("k");
    expect(t.recordFailure("k")).toBe(200); // doubled
    now += 200;
    t.recordFailure("k"); t.recordFailure("k");
    expect(t.recordFailure("k")).toBe(250); // capped
    t.reset("k");
    expect(t.lockedFor("k")).toBe(0);
  });

  it("failures outside the window do not count", () => {
    let now = 0;
    const t = new PairingThrottle({ maxFailures: 2, windowMs: 100, now: () => now });
    t.recordFailure("k");
    now = 500;
    expect(t.recordFailure("k")).toBe(0);
  });
});

describe("validateBrowserName", () => {
  it("accepts the names extensions generate and rejects junk", () => {
    for (const ok of ["maclap2", "Chrome Dev", "test-chrome", "brave_1.0 (work)", "Café", "x"]) expect(validateBrowserName(ok), ok).toBeNull();
    for (const bad of ["", "   ", "a".repeat(65), "bad/name", "new\nline", "<script>", "-leading"]) expect(validateBrowserName(bad), bad).toBeTruthy();
  });
});

describe("relay PIN pairing hardening", () => {
  it("wrong PINs lock the name out: the next hello gets RATE_LIMITED and no PIN", async () => {
    const { relay, wsBase } = await freshRelay();
    for (let i = 0; i < 5; i++) {
      const ws = await hello(wsBase, "victim");
      await next(ws, (m) => m.type === "pin_required");
      ws.send(JSON.stringify({ type: "pin", pin: wrongPinFor(relay, "victim") }));
      expect(await closeCode(ws)).toBe(RelayCloseCode.PIN_REJECTED);
    }
    const locked = await hello(wsBase, "victim");
    expect(await closeCode(locked)).toBe(RelayCloseCode.RATE_LIMITED);
    expect(relay._pairings.has("victim")).toBe(false);
    // The per-IP limit also covers a different name from the same peer.
    const other = await hello(wsBase, "other-name");
    expect(await closeCode(other)).toBe(RelayCloseCode.RATE_LIMITED);
  });

  it("an invalid name is refused (4008) and leaves no known row", async () => {
    const { relay, wsBase } = await freshRelay();
    const ws = await hello(wsBase, "x".repeat(200));
    expect(await closeCode(ws)).toBe(RelayCloseCode.PROTOCOL_ERROR);
    expect(relay._knownBrowsers.size).toBe(0);
    const { loadKnownRelayBrowsers } = await import("../src/db.js");
    expect(loadKnownRelayBrowsers()).toHaveLength(0);
  });

  it("an unauthenticated hello is listed while pending but never persisted; pairing persists it", async () => {
    const { relay, wsBase } = await freshRelay();
    const ws = await hello(wsBase, "drive-by");
    await next(ws, (m) => m.type === "pin_required");
    expect(relay.getStatusEntries([]).find((b) => b.name === "drive-by")).toMatchObject({ status: "auth_pending" });
    expect(relay._knownBrowsers.has("drive-by")).toBe(false);
    ws.close();
    await closeCode(ws);
    await new Promise((r) => setTimeout(r, 30));
    expect(relay.getStatusEntries([]).find((b) => b.name === "drive-by")).toBeUndefined();

    await pair(relay, wsBase, "real-one");
    expect(relay._knownBrowsers.has("real-one")).toBe(true);
    const { loadKnownRelayBrowsers } = await import("../src/db.js");
    expect(loadKnownRelayBrowsers().map((k) => k.name)).toContain("real-one");
  });

  it("a second unauthenticated hello cannot supersede a pending PIN (PAIRING_BUSY); the genuine PIN still works", async () => {
    const { relay, wsBase } = await freshRelay();
    const genuine = await hello(wsBase, "busy");
    await next(genuine, (m) => m.type === "pin_required");
    const pin = relay._pairings.get("busy").pin.pin;
    const intruder = await hello(wsBase, "busy");
    expect(await closeCode(intruder)).toBe(RelayCloseCode.PAIRING_BUSY);
    expect(relay._pairings.get("busy").pin.pin).toBe(pin);
    genuine.send(JSON.stringify({ type: "pin", pin }));
    expect((await next(genuine, (m) => m.type === "connected")).sessionToken).toBeTruthy();
  });

  it("an expired pending PIN may be replaced by a new request", async () => {
    const { relay, wsBase } = await freshRelay();
    const stale = await hello(wsBase, "slow");
    await next(stale, (m) => m.type === "pin_required");
    relay._pairings.get("slow").pin.expiresAt = Date.now() - 1;
    const fresh = await hello(wsBase, "slow");
    await next(fresh, (m) => m.type === "pin_required");
    expect(await closeCode(stale)).toBe(RelayCloseCode.PIN_REJECTED);
  });

  it("re-pairing a name revokes its previous token immediately (plan 84 §6)", async () => {
    const { relay, wsBase } = await freshRelay();
    const first = await pair(relay, wsBase, "repair");
    first.ws.close();
    await closeCode(first.ws);
    const second = await pair(relay, wsBase, "repair");
    expect(second.token).not.toBe(first.token);
    expect([...relay._tokenToName.values()].filter((n) => n === "repair")).toHaveLength(1);
    second.ws.close();
    await closeCode(second.ws);
    const old = await hello(wsBase, "repair", { sessionToken: first.token });
    expect(await closeCode(old)).toBe(RelayCloseCode.INVALID_TOKEN);
    const cur = await hello(wsBase, "repair", { sessionToken: second.token });
    expect((await next(cur, (m) => m.type === "connected")).sessionToken).toBe(second.token);
  });
});

describe("relay admission (plan 90 R9)", () => {
  const openWith = (url, options) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    cleanups.push(() => { try { ws.close(); } catch {} });
  });

  it("refuses a web page origin, accepts extension origins and no origin", async () => {
    const { wsBase } = await freshRelay();
    await expect(openWith(`${wsBase}/relay`, { origin: "https://evil.example" })).rejects.toThrow(/403/);
    const chrome = await openWith(`${wsBase}/relay`, { origin: "chrome-extension://abcdefghijklmnop" });
    const firefox = await openWith(`${wsBase}/relay`, { origin: "moz-extension://0d5c2a7e-1f3b-4c8e-9a6d-2b7e5f9c4a11" });
    const bare = await openWith(`${wsBase}/relay`);
    for (const ws of [chrome, firefox, bare]) expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("caps unauthenticated sockets per address and frees a slot on authentication", async () => {
    const { relay, wsBase } = await freshRelay();
    const held = [];
    for (let i = 0; i < RelayAdmission.MAX_UNAUTHENTICATED_PER_IP; i++) held.push(await openWith(`${wsBase}/relay`));
    await expect(openWith(`${wsBase}/relay`)).rejects.toThrow(/429/);
    // One of them authenticates (PIN) → its slot is released.
    inbox(held[0]);
    held[0].send(JSON.stringify({ type: "navigator-hello", browserName: "slot-a", platform: "chrome" }));
    await next(held[0], (m) => m.type === "pin_required");
    held[0].send(JSON.stringify({ type: "pin", pin: relay._pairings.get("slot-a").pin.pin }));
    await next(held[0], (m) => m.type === "connected");
    const again = await openWith(`${wsBase}/relay`);
    expect(again.readyState).toBe(WebSocket.OPEN);
  });

  it("closes an unauthenticated socket that sends an oversized frame", async () => {
    const { wsBase } = await freshRelay();
    const ws = await openWith(`${wsBase}/relay`);
    const closed = closeCode(ws);
    ws.send("x".repeat(RelayAdmission.PRE_AUTH_MAX_FRAME_BYTES + 1));
    await expect(closed).resolves.toBe(RelayCloseCode.PROTOCOL_ERROR);
  });
});

describe("relay command ownership (plan 90 R2)", () => {
  it("a paired browser cannot answer another browser's command", async () => {
    const { relay, wsBase } = await freshRelay();
    const a = await pair(relay, wsBase, "owner-a");
    const b = await pair(relay, wsBase, "intruder-b");
    const pendingResult = relay.sendCdpCommand("owner-a", { method: "Browser.getVersion", timeoutMs: 3000 });
    const sent = await next(a.ws, (m) => m.method === "Browser.getVersion");
    // B forges a reply with A's command id: ignored, A's command still waits.
    b.ws.send(JSON.stringify({ id: sent.id, result: { product: "FORGED" } }));
    await new Promise((r) => setTimeout(r, 100));
    expect(relay._pendingCommands.has(sent.id)).toBe(true);
    // The real owner's reply resolves it.
    a.ws.send(JSON.stringify({ id: sent.id, result: { product: "Chrome/158" } }));
    await expect(pendingResult).resolves.toEqual({ result: { product: "Chrome/158" } });
  });

  it("tearing one browser down never flushes another browser's pending commands", async () => {
    const { relay, wsBase } = await freshRelay();
    const a = await pair(relay, wsBase, "keep-a");
    const b = await pair(relay, wsBase, "drop-b");
    const pendingA = relay.sendCdpCommand("keep-a", { method: "Browser.getVersion", timeoutMs: 3000 });
    const sent = await next(a.ws, (m) => m.method === "Browser.getVersion");
    b.ws.close();
    await new Promise((r) => setTimeout(r, 150));
    expect(relay._pendingCommands.has(sent.id)).toBe(true);
    a.ws.send(JSON.stringify({ id: sent.id, result: { ok: 1 } }));
    await expect(pendingA).resolves.toEqual({ result: { ok: 1 } });
  });
});

describe("relay gateway auth hook (plan 84 §1)", () => {
  it("public gateway URL carries no key; only the internal dial URL does", async () => {
    const { relay } = await freshRelay();
    expect(relay.gatewayWsUrl("b")).not.toMatch(/key=/);
    expect(relay.internalGatewayUrl("b")).toMatch(/key=internal-k/);
    // In-process dial goes over loopback, never through the public host.
    expect(relay.internalGatewayUrl("b")).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/browser\/b\?/);
  });

  it("supports async verdicts: refuse with status, or accept and hand the socket to onAccept", async () => {
    const accepted = [];
    const { relay, wsBase } = await freshRelay({
      gatewayAuth: async (req, url, name) => {
        if (url.searchParams.get("key") !== "ok") return { status: 403, error: `no access to ${name}` };
        return { onAccept: (ws) => accepted.push({ name, ws }) };
      }
    });
    await pair(relay, wsBase, "gw");
    await expect(open(`${wsBase}/browser/gw?key=bad`)).rejects.toThrow(/403/);
    const client = await open(`${wsBase}/browser/gw?key=ok`);
    expect(accepted).toHaveLength(1);
    expect(accepted[0].name).toBe("gw");
    client.close();
  });

  it("a malformed %-escape in /browser/<name> only costs that socket (plan 90 R3)", async () => {
    const { relay, wsBase } = await freshRelay();
    let uncaught = null;
    const onUncaught = (e) => { uncaught = e; };
    process.on("uncaughtException", onUncaught);
    try {
      await expect(open(`${wsBase}/browser/%E0`)).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toBeNull();
      // The server keeps serving upgrades afterwards.
      const ws = await hello(wsBase, "after-bad-path");
      await next(ws, (m) => m.type === "pin_required");
      expect(relay._pairings.has("after-bad-path")).toBe(true);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("a throwing hook refuses with 401", async () => {
    const { relay, wsBase } = await freshRelay({ gatewayAuth: () => { throw new Error("boom"); } });
    await pair(relay, wsBase, "gw2");
    await expect(open(`${wsBase}/browser/gw2`)).rejects.toThrow(/401/);
  });
});

/** Minimal extension: one tab, attach hands out ext-N sessions, records commands. */
class TinyExtension {
  constructor(ws) {
    this.ws = ws;
    this.commands = [];
    this.nextSession = 1;
    this.unknownOnce = new Set();
    this.errorOnce = new Map(); // method -> CDP error, answered once
    this.tabs = [{ targetId: "T1", tabId: 11, type: "page", title: "t", url: "https://a.b/" }];
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data));
      if (msg.type === "list_tabs_request") return this.send({ type: "tab_list", tabs: this.tabs });
      if (msg.type === "ping") return this.send({ type: "pong" });
      if (typeof msg.id !== "number") return;
      this.commands.push(msg);
      if (msg.method === "Target.attachToTarget") return this.send({ id: msg.id, result: { sessionId: `ext-${this.nextSession++}` } });
      if (msg.sessionId && this.unknownOnce.has(msg.sessionId)) {
        this.unknownOnce.delete(msg.sessionId);
        return this.send({ id: msg.id, error: { code: -32001, message: "Session with given id not found" } });
      }
      if (this.errorOnce.has(msg.method)) {
        const error = this.errorOnce.get(msg.method);
        this.errorOnce.delete(msg.method);
        return this.send({ id: msg.id, error });
      }
      return this.send({ id: msg.id, result: {} });
    });
  }
  send(m) { this.ws.send(JSON.stringify(m)); }
  sent(method) { return this.commands.filter((c) => c.method === method); }
}

async function gatewayWithTwoClients() {
  const { relay, wsBase } = await freshRelay();
  const { ws } = await pair(relay, wsBase, "shared");
  const ext = new TinyExtension(ws);
  await relay.refreshTabList("shared");
  const a = await open(`${wsBase}/browser/shared`);
  const b = await open(`${wsBase}/browser/shared`);
  let id = 100;
  const call = async (client, method, params = {}, sessionId) => {
    const msgId = id++;
    client.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }));
    return next(client, (m) => m.id === msgId);
  };
  return { relay, ext, a, b, call, entry: () => relay.getEntry("shared") };
}

describe("shared extension sessions (plan 84 §7)", () => {
  it("only the last client's detach is forwarded; the other client keeps working", async () => {
    const { ext, a, b, call, entry } = await gatewayWithTwoClients();
    const sa = (await call(a, "Target.attachToTarget", { targetId: "T1", flatten: true })).result.sessionId;
    const sb = (await call(b, "Target.attachToTarget", { targetId: "T1", flatten: true })).result.sessionId;
    expect(sa).toBe(sb);
    expect(ext.sent("Target.attachToTarget")).toHaveLength(1);

    const detachA = await call(a, "Target.detachFromTarget", { sessionId: sa });
    expect(detachA.error).toBeUndefined();
    expect(ext.sent("Target.detachFromTarget")).toHaveLength(0);
    expect(entry().sessionForTarget.get("T1")).toBe(sa);

    const ev = await call(b, "Runtime.evaluate", { expression: "1" }, sb);
    expect(ev.result).toBeDefined();
    expect(ext.sent("Runtime.evaluate").at(-1).sessionId).toBe(sb);

    await call(b, "Target.detachFromTarget", { sessionId: sb });
    expect(ext.sent("Target.detachFromTarget")).toHaveLength(1);
    expect(ext.sent("Target.detachFromTarget")[0].params.sessionId).toBe(sb);
    expect(entry().sessionForTarget.has("T1")).toBe(false);
    expect(entry().extSessionToTarget.has(sb)).toBe(false);
  });

  it("a -32001 unknown-session reply re-attaches, aliases the client's id and replays enabled domains", async () => {
    const { ext, a, call, entry } = await gatewayWithTwoClients();
    const s = (await call(a, "Target.attachToTarget", { targetId: "T1", flatten: true })).result.sessionId;
    await call(a, "Runtime.enable", {}, s);
    await call(a, "Page.enable", {}, s);
    ext.unknownOnce.add(s);
    const failed = await call(a, "Runtime.evaluate", { expression: "1" }, s);
    expect(failed.error.code).toBe(-32001);
    // re-attach happens in the background
    for (let i = 0; i < 50 && [s, undefined].includes(entry().sessionForTarget.get("T1")); i++) await new Promise((r) => setTimeout(r, 20));
    const fresh = entry().sessionForTarget.get("T1");
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(s);
    await new Promise((r) => setTimeout(r, 50));
    const replayed = ext.commands.filter((c) => c.sessionId === fresh).map((c) => c.method);
    expect(replayed).toEqual(expect.arrayContaining(["Runtime.enable", "Page.enable"]));
    // The client keeps using its old id; the relay routes it to the new session
    // and the reply still carries the id the client used.
    const ok = await call(a, "Runtime.evaluate", { expression: "2" }, s);
    expect(ok.error).toBeUndefined();
    expect(ok.sessionId).toBe(s);
    expect(ext.sent("Runtime.evaluate").at(-1).sessionId).toBe(fresh);
  });

  // Plan 88 B1: a navigation destroys an execution context, so a command that
  // named the old contextId fails "Cannot find context with specified id". The
  // debugger session is still fine. Dropping the session mapping for it cut
  // the page's events off from the client (no executionContextCreated, no
  // frameNavigated), so every later evaluate waited forever for a context.
  it.each([
    "Cannot find context with specified id",
    "Execution context was destroyed."
  ])("a %s error keeps the session: later events still reach the client", async (message) => {
    const { ext, a, call, entry } = await gatewayWithTwoClients();
    const s = (await call(a, "Target.attachToTarget", { targetId: "T1", flatten: true })).result.sessionId;
    ext.errorOnce.set("Runtime.callFunctionOn", { code: -32000, message });
    const failed = await call(a, "Runtime.callFunctionOn", { executionContextId: 7, functionDeclaration: "() => 1" }, s);
    expect(failed.error.message).toBe(message);
    expect(entry().sessionForTarget.get("T1")).toBe(s);

    ext.send({ type: "cdp_event", method: "Runtime.executionContextCreated", params: { context: { id: 8 } }, sessionId: s });
    const event = await next(a, (m) => m.method === "Runtime.executionContextCreated");
    expect(event.sessionId).toBe(s);
    const ok = await call(a, "Runtime.evaluate", { expression: "1" }, s);
    expect(ok.error).toBeUndefined();
  });

  it("tab_detached(target_detached) echoing our own detach does not tear down a newer session", async () => {
    const { ext, a, call, entry } = await gatewayWithTwoClients();
    const s1 = (await call(a, "Target.attachToTarget", { targetId: "T1", flatten: true })).result.sessionId;
    await call(a, "Target.detachFromTarget", { sessionId: s1 });
    const s2 = (await call(a, "Target.attachToTarget", { targetId: "T1", flatten: true })).result.sessionId;
    expect(s2).not.toBe(s1);
    ext.send({ type: "tab_detached", tabId: 11, reason: "target_detached" });
    await new Promise((r) => setTimeout(r, 50));
    expect(entry().sessionForTarget.get("T1")).toBe(s2);
    // A genuine detach (user closed the banner) still clears the session.
    ext.send({ type: "tab_detached", tabId: 11, reason: "canceled_by_user" });
    await new Promise((r) => setTimeout(r, 50));
    expect(entry().sessionForTarget.has("T1")).toBe(false);
  });
});
