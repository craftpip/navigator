// Plan 84 §1/§11: one raw-CDP access policy for /cdp/<name> and the relay
// gateway /browser/<name>, periodic re-authorisation of gateway clients, and
// the shared-Chromium slot reservation.
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import {
  authorizeCdpAccess,
  authorizeRelayGateway,
  recheckCdpPipes,
  registerCdpPipe,
  sharedChromiumSlots,
} from "../src/cdp-share.js";
import { initDb, createMcpApiKey, revokeMcpApiKey, closeDb, getDb } from "../src/db.js";

beforeAll(() => initDb());
afterAll(() => closeDb());

const INTERNAL = "nvg_console_internal_key";

function req(headers = {}) {
  return { headers, socket: { remoteAddress: "127.0.0.1" } };
}
const urlOf = (p) => new URL(p, "http://localhost");

function managerWith({ keys = [], enableCdpSharing = true } = {}) {
  return {
    config: {
      enableCdpSharing,
      mcpApiKeys: keys,
      browsers: [
        { name: "chromium", type: "inbuilt", addOn: false },
        { name: "cloakbrowser", type: "cdp", cdpUrl: "http://cloak:9222", addOn: true },
      ],
    },
    _effectiveAddOns: () => [
      { name: "cloakbrowser", type: "cdp", cdpUrl: "http://cloak:9222", status: "available" },
      { name: "maclap2", type: "navigator-cdp", status: "connected", paired: true },
    ],
    _sharedBrowsers: new Map(),
  };
}

class FakeWs extends EventEmitter {
  constructor() { super(); this.readyState = WebSocket.OPEN; this.closedWith = null; }
  close(code, reason) { this.closedWith = { code, reason }; this.readyState = WebSocket.CLOSED; this.emit("close"); }
}

describe("authorizeCdpAccess — the shared raw-CDP policy", () => {
  it("navigator's internal key gets full access even with sharing disabled", () => {
    const manager = managerWith({ enableCdpSharing: false });
    const out = authorizeCdpAccess({ req: req(), url: urlOf(`/browser/maclap2?key=${INTERNAL}`), browserName: "maclap2", manager, internalKey: INTERNAL });
    expect(out.internal).toBe(true);
    expect(out.status).toBeUndefined();
  });

  it("refuses every external key while ENABLE_CDP_SHARING is off", () => {
    const manager = managerWith({ keys: ["k-any"], enableCdpSharing: false });
    const out = authorizeCdpAccess({ req: req({ authorization: "Bearer k-any" }), url: urlOf("/browser/maclap2"), browserName: "maclap2", manager, internalKey: INTERNAL });
    expect(out).toMatchObject({ status: 403 });
  });

  it("enforces allowed_browsers: a cloakbrowser-only key cannot reach the user's relay browser", () => {
    const row = createMcpApiKey({ name: "gw scoped", secret: "nvg_gw_scoped", allowedBrowsers: ["cloakbrowser"] });
    try {
      const manager = managerWith({ keys: ["nvg_gw_scoped"] });
      const relay = authorizeCdpAccess({ req: req(), url: urlOf("/browser/maclap2?key=nvg_gw_scoped"), browserName: "maclap2", manager, internalKey: INTERNAL });
      expect(relay).toMatchObject({ status: 403 });
      const cloak = authorizeCdpAccess({ req: req(), url: urlOf("/cdp/cloakbrowser?key=nvg_gw_scoped"), browserName: "cloakbrowser", manager });
      expect(cloak.status).toBeUndefined();
      expect(cloak.backend.name).toBe("cloakbrowser");
    } finally {
      revokeMcpApiKey(row.id);
    }
  });

  it("401s unknown keys and 404s unknown browsers", () => {
    const manager = managerWith({ keys: ["good"] });
    expect(authorizeCdpAccess({ req: req(), url: urlOf("/browser/maclap2?key=bad"), browserName: "maclap2", manager, internalKey: INTERNAL })).toMatchObject({ status: 401 });
    expect(authorizeCdpAccess({ req: req(), url: urlOf("/browser/nope?key=good"), browserName: "nope", manager, internalKey: INTERNAL })).toMatchObject({ status: 404 });
  });

  it("/cdp takes no internal key (the console key only opens the relay gateway)", () => {
    const manager = managerWith({ keys: [] });
    const out = authorizeCdpAccess({ req: req(), url: urlOf(`/cdp/chromium?key=${INTERNAL}`), browserName: "chromium", manager });
    expect(out).toMatchObject({ status: 401 });
  });
});

describe("authorizeRelayGateway + recheck", () => {
  it("internal key → accept untracked; external key → onAccept registers the socket for recheck", () => {
    const row = createMcpApiKey({ name: "gw full", secret: "nvg_gw_full", allowedBrowsers: ["maclap2"] });
    try {
      const manager = managerWith({ keys: ["nvg_gw_full"] });
      expect(authorizeRelayGateway({ req: req(), url: urlOf(`/browser/maclap2?key=${INTERNAL}`), browserName: "maclap2", manager, internalKey: INTERNAL })).toBeNull();
      const verdict = authorizeRelayGateway({ req: req(), url: urlOf("/browser/maclap2?key=nvg_gw_full"), browserName: "maclap2", manager, internalKey: INTERNAL });
      expect(typeof verdict.onAccept).toBe("function");
      const ws = new FakeWs();
      verdict.onAccept(ws);
      // Still allowed → kept open.
      recheckCdpPipes(manager);
      expect(ws.closedWith).toBeNull();
      // Revoked from the live mirror → the next sweep closes it.
      manager.config.mcpApiKeys = [];
      recheckCdpPipes(manager);
      expect(ws.closedWith).toMatchObject({ code: 4003 });
    } finally {
      revokeMcpApiKey(row.id);
    }
  });

  it("a narrowed allow-list, or sharing switched off, closes a live gateway client", () => {
    const row = createMcpApiKey({ name: "gw narrow", secret: "nvg_gw_narrow", allowedBrowsers: null });
    try {
      const manager = managerWith({ keys: ["nvg_gw_narrow"] });
      const ws1 = new FakeWs();
      registerCdpPipe(ws1, "nvg_gw_narrow", "maclap2", "127.0.0.1");
      const ws2 = new FakeWs();
      registerCdpPipe(ws2, "nvg_gw_narrow", "maclap2", "127.0.0.1");
      // narrow: grant only cloakbrowser
      getDb().prepare("UPDATE api_keys SET allowed_browsers = ? WHERE id = ?").run(JSON.stringify(["cloakbrowser"]), row.id);
      recheckCdpPipes(manager);
      expect(ws1.closedWith?.reason).toMatch(/revoked/);
      manager.config.enableCdpSharing = false;
      recheckCdpPipes(manager);
      expect(ws2.closedWith?.reason).toMatch(/revoked|disabled/);
    } finally {
      revokeMcpApiKey(row.id);
    }
  });

  it("refusals carry status + error for the relay to write", () => {
    const manager = managerWith({ keys: [] });
    expect(authorizeRelayGateway({ req: req(), url: urlOf("/browser/maclap2"), browserName: "maclap2", manager, internalKey: INTERNAL })).toMatchObject({ status: 401 });
  });
});

describe("sharedChromiumSlots (plan 84 §11)", () => {
  it("reserves synchronously so concurrent upgrades cannot exceed the cap", () => {
    const manager = { _sharedBrowsers: new Map() };
    const slots = [1, 2, 3, 4, 5].map(() => sharedChromiumSlots.reserve(manager));
    expect(slots.filter(Boolean)).toHaveLength(3);
    for (const slot of slots) slot?.release();
    slots[0]?.release(); // idempotent
    expect(sharedChromiumSlots.launching).toBe(0);
  });

  it("counts launched browsers plus in-flight launches", () => {
    const manager = { _sharedBrowsers: new Map([[{}, "a"], [{}, "b"]]) };
    const one = sharedChromiumSlots.reserve(manager);
    expect(one).toBeTruthy();
    expect(sharedChromiumSlots.reserve(manager)).toBeNull();
    one.release();
  });
});

import { pipeSockets } from "../src/cdp-share.js";
import { inspectCdpClientFrame } from "../src/url-policy.js";

describe("/cdp/chromium pipe filtering (plan 84 §2a)", () => {
  class PipeEnd extends EventEmitter {
    constructor() { super(); this.readyState = WebSocket.OPEN; this.sent = []; }
    send(data) { this.sent.push(String(data)); }
    close() { this.readyState = WebSocket.CLOSED; }
  }

  it("blocked client frames never reach the browser and get a CDP error reply", () => {
    const external = new PipeEnd();
    const backend = new PipeEnd();
    pipeSockets(external, backend, "chromium", null, { inspectInbound: (d) => inspectCdpClientFrame(d) });
    external.emit("message", Buffer.from(JSON.stringify({ id: 1, method: "Page.navigate", params: { url: "file:///app/.env" } })), false);
    external.emit("message", Buffer.from(JSON.stringify({ id: 2, method: "Target.sendMessageToTarget", params: { message: JSON.stringify({ id: 9, method: "DOM.setFileInputFiles", params: { files: ["/app/.env"] } }) } })), false);
    expect(backend.sent).toHaveLength(0);
    expect(external.sent.map((m) => JSON.parse(m).id)).toEqual([1, 2]);
    external.emit("message", Buffer.from(JSON.stringify({ id: 3, method: "Page.navigate", params: { url: "https://example.com" } })), false);
    expect(backend.sent).toHaveLength(1);
    // Browser → client traffic is untouched.
    backend.emit("message", Buffer.from('{"id":3,"result":{}}'), false);
    expect(external.sent.at(-1)).toBe('{"id":3,"result":{}}');
  });
});
