#!/usr/bin/env node
/**
 * Standalone unit tests for the Firefox extension (background-bridge layer).
 *
 * Loads every extension script into a node:vm context with mocked Firefox
 * (chrome.* namespace) APIs, a paired FakeWebSocket for the relay, and a
 * FakeBiDi "Remote Agent" WebSocket that responds to the session.new dance and
 * echoes commands. No real Firefox needed.
 *
 * What's verified:
 *   1. modules load                                13. remote-value deserialization
 *   2. Config round-trip (Firefox defaults)         14. Input.dispatchMouseEvent -> input.performActions
 *   3. BiDi session.new + subscribe handshake       15. session token reuse on reconnect
 *   4. relay navigator-hello                        16. TabList over tabs.query (no getTargets)
 *   5. PIN round-trip                               17. BidiUrl persisted after session.new
 *   6. Browser.getVersion is Firefox-branded LOCAL
 *   7. Page.navigate -> browsingContext.navigate (translated + transformed)
 *   8. Runtime.evaluate remote value -> CDP result
 *   9. Runtime.evaluate exception -> exceptionDetails (full routed path)
 *  10. Target.createTarget -> browsingContext.create + navigate
 *  11. BiDi events -> CDP events (load / detached via real contextDestroyed)
 *  12. unmapped CDP method -> -32601 UnsupportedOperation
 *  18. durable pending-connecting flag survives suspension + clears on connected
 *  19. disconnect clears the pending-connecting flag
 *  31. browser description: storage, hello carriage, live update
 *  32. live description update over a connected channel
 *  33. pending-connecting carries the description
 *  34. empty description is sent explicitly (clear is a real edit)
 *  60-71. plan 87 regressions — real background.js wiring (BiDi events, tab
 *     pairing, badge/popup), -32001 for stale sessions, BiDi-drop reset,
 *     valid input.performActions, insertText as an argument, BidiClient
 *     socket identity, per-server tokens + migration, no-downgrade
 *     candidates, contextDestroyed -> tab_detached, guarded FIFO pairing,
 *     Browser.close never closes the user's window.
 *
 * The harness runs the REAL background.js in every env (loadExtension) and a
 * fake Remote Agent is wired to any socket dialing a BiDi URL.
 *
 * Usage: node test/unit-ff.mjs
 */
import { readFileSync } from 'fs';
import vm from 'vm';

const ROOT = new URL('..', import.meta.url).pathname;

// ---------------------------------------------------------------- mocks

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.other = null;
    this._sent = [];
    FakeWebSocket.created.push(this);
    // A socket dialing the Remote Agent gets a FakeBiDi server wired in at
    // construction, so background.js's own boot-time BidiClient.connect()
    // completes the session.new handshake like it does in real Firefox.
    if (FakeWebSocket.isBidiUrl(url)) {
      const server = new FakeWebSocket('fake-bidi-server');
      server.readyState = FakeWebSocket.OPEN;
      server.onmessage = e => bidiServerOnMessage(server, e.data);
      server.other = this;
      this.other = server;
    }
    if (url === 'fake-bidi-server') return;
    setTimeout(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      if (this.onopen) this.onopen();
    }, 5);
  }
  static created = [];
  static isBidiUrl(url) { return /\/session$/.test(String(url || '')); }
  send(data) {
    if (this.readyState !== FakeWebSocket.OPEN) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    this._sent.push(msg);
    if (this.other && this.other.onmessage) {
      setTimeout(() => this.other.onmessage({ data: JSON.stringify(msg) }), 5);
    }
  }
  close(code, reason) {
    this.readyState = FakeWebSocket.CLOSED;
    if (this.onclose) this.onclose({ code, reason });
  }
}

/** A chrome.events.Event stand-in: records listeners, fire() calls them. */
function chromeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => { const i = listeners.indexOf(fn); if (i !== -1) listeners.splice(i, 1); },
    fire: (...args) => listeners.forEach((fn) => fn(...args))
  };
}

function makeChromeMock() {
  const storage = new Map();
  const chrome = {
    action: { setBadgeText: (o) => chrome._badges.push(o && o.text), setBadgeBackgroundColor: () => {} },
    runtime: {
      id: 'navigator-browser-relay@navigator.local',
      getManifest: () => ({ version: '0.1.0' }),
      getURL: p => 'moz-extension://abc/' + p,
      lastError: null,
      onMessage: chromeEvent(),
      onInstalled: chromeEvent(),
      onStartup: chromeEvent(),
      sendMessage: (msg) => { chrome._broadcasts.push(msg); return Promise.resolve({}); }
    },
    tabs: {
      query: (opts, cb) => cb([
        { id: 1, title: 'Example', url: 'https://example.com', active: true, windowId: 1, index: 0 },
        { id: 2, title: 'GitHub', url: 'https://github.com', active: false, windowId: 1, index: 1 }
      ]),
      get: (id, cb) => cb({ id, title: 'Tab ' + id, url: id === 2 ? 'https://github.com' : 'https://example.com', windowId: 1, index: id === 2 ? 1 : 0 }),
      create: (opts, cb) => cb && cb({ id: 99, url: opts.url, active: false, windowId: 1, index: 2 }),
      update: (id, opts, cb) => cb && cb(),
      remove: (id, cb) => cb && cb(),
      // Real Firefox shape: promise-only; a callback argument throws synchronously.
      hide: (...args) => { if (args.length > 1) throw new Error('Incorrect argument types for tabs.hide.'); return Promise.resolve([]); },
      show: (...args) => { if (args.length > 1) throw new Error('Incorrect argument types for tabs.show.'); return Promise.resolve(); },
      onCreated: chromeEvent(),
      onRemoved: chromeEvent(),
      onReplaced: chromeEvent(),
      onUpdated: chromeEvent()
    },
    windows: {
      getCurrent: cb => cb({ id: 1 }),
      get: (id, cb) => cb({ id, left: 0, top: 0, width: 1920, height: 1080, state: 'normal', focused: false }),
      update: (id, opts, cb) => {
        const merged = Object.assign({ id, left: 0, top: 0, width: 1920, height: 1080, state: 'normal', focused: false }, opts || {});
        cb && cb(merged);
      },
      remove: (id, cb) => cb && cb()
    },
    alarms: { create: () => {}, onAlarm: chromeEvent() },
    storage: {
      local: {
        get: (keys, cb) => {
          if (typeof keys === 'string') keys = [keys];
          const result = {};
          (Array.isArray(keys) ? keys : Object.keys(keys || {})).forEach(k => {
            if (storage.has(k)) result[k] = storage.get(k);
          });
          cb(result);
        },
        set: (obj, cb) => { Object.keys(obj).forEach(k => storage.set(k, obj[k])); cb && cb(); },
        remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach(k => storage.delete(k)); cb && cb(); }
      }
    }
  };
  chrome._storage = storage;   // expose for tests that simulate suspend/shared storage
  chrome._broadcasts = [];     // runtime.sendMessage payloads (popup pushes)
  chrome._badges = [];         // badge texts set, in order
  return chrome;
}

/** Build a fresh extension env from an explicitly provided chrome mock. */
function buildEnvFromChrome(chrome) {
  const sandbox = {
    chrome,
    console,
    WebSocket: FakeWebSocket,
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:129.0) Gecko/20100101 Firefox/129.0' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, String, Number, Array, Object, Map, Set,
    parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    requestAnimationFrame: () => {},
    Blob: globalThis.Blob
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  sandbox._ctx = ctx;
  return sandbox;
}

/** Open a relay websocket pair for an existing env. */
function wireRelay(env, url) {
  const client = env.State.getWs();
  const server = new FakeWebSocket(url || 'ws://relay');
  server.readyState = FakeWebSocket.OPEN;
  server.other = client; client.other = server;
  return [server, client, env];
}

// ---------------------------------------------------------------- harness

let pass = 0, fail = 0;
function report(name, ok, err) {
  if (ok) { pass++; process.stdout.write('  ✅ ' + name + '\n'); }
  else { fail++; process.stdout.write('  ❌ ' + name + (err ? ': ' + err.message : '') + '\n'); }
}
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') r.then(ok => report(name, !!ok)).catch(e => report(name, false, e));
    else report(name, !!r);
  } catch (e) {
    report(name, false, e);
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const LOAD_ORDER = [
  'utils/config.js', 'utils/logger.js', 'utils/helpers.js', 'utils/probe.js',
  'core/state.js',
  'cdp/bidi/remote-value.js', 'cdp/bidi/mapper.js', 'cdp/bidi/bidi-client.js',
  'core/session-manager.js', 'core/connection-manager.js',
  'cdp/response.js', 'cdp/handler/local.js', 'cdp/handler/special.js',
  'cdp/handler/forward.js', 'cdp/index.js',
  'features/tab-list.js', 'features/tab-isolation.js', 'features/badge.js'
];

function buildEnv() {
  return buildEnvFromChrome(makeChromeMock());
}

/**
 * Load the modules in background.html order, then (by default) run the REAL
 * background.js — exactly what Firefox's event page does. The harness used
 * to wire BidiClient -> Mapper itself, which hid that background.js had lost
 * that wiring (no CDP events, no tab pairing, no badge in real Firefox).
 * Pass { background: false } only for tests that set up storage/listener
 * mocks first and then run background.js themselves.
 */
function loadExtension(sandbox, opts = {}) {
  LOAD_ORDER.forEach(rel => {
    vm.runInContext(readFileSync(`${ROOT}${rel}`, 'utf8'), sandbox, { filename: rel });
  });
  if (opts.background !== false) {
    vm.runInContext(readFileSync(`${ROOT}background.js`, 'utf8'), sandbox, { filename: 'background.js' });
  }
}

/** Start a relay session: extension connects; returns [serverWs, clientWs, env]. */
function startRelay() {
  const env = buildEnv();
  loadExtension(env);
  env.Config.saveServerUrl('ws://relay', () => {});
  env.ConnectionManager.connect();
  return new Promise(resolve => {
    setTimeout(() => {
      const client = env.State.getWs();
      const server = new FakeWebSocket('ws://relay');
      server.readyState = FakeWebSocket.OPEN;
      server.other = client;
      client.other = server;
      resolve([server, client, env]);
    }, 30);
  });
}

// FakeBiDi "Remote Agent" — auto-answers the handshake + echoes commands.
let bidiSeed = 0;
let replyOverrides = {};   // method -> reply `result` to force (test injection)
function setBidiReply(method, result) {
  if (result === null) delete replyOverrides[method];
  else replyOverrides[method] = result;
}

function attachBidi(env, url) {
  const client = env.BidiClient.getSocket();
  // Already wired at construction (see FakeWebSocket) — reuse that server.
  if (client && client.other) return [client.other, client, env];
  const server = new FakeWebSocket(url || 'ws://127.0.0.1:9222/session');
  server.readyState = FakeWebSocket.OPEN;
  server.onmessage = e => bidiServerOnMessage(server, e.data);
  client.other = server;
  server.other = client;
  return [server, client, env];
}

function bidiServerOnMessage(server, data) {
  let msg;
  try { msg = JSON.parse(data); } catch { return; }
  if (msg.id == null) return;
  setTimeout(() => {
    const id = msg.id;
    const sendResult = (result) => server.send(JSON.stringify({ id, type: 'success', result }));
    const sendEvent = (method, params) => server.send(JSON.stringify({ method, type: 'event', params }));

    switch (msg.method) {
      case 'session.new':
        sendResult({ sessionId: 'mock-sess-' + (++bidiSeed), capabilities: { browserName: 'firefox', browserVersion: '129.0' } });
        break;
      case 'session.subscribe':
        sendResult({});
        break;
      case 'browsingContext.getTree':
        sendResult({ contexts: [
          { context: 'ctx-1', parent: null, url: 'about:blank', children: [], clientWindow: 'w1' },
          { context: 'ctx-2', parent: null, url: 'https://example.com', children: [], clientWindow: 'w1' }
        ] });
        break;
      case 'browsingContext.create': {
        const ctx = 'ctx-new-' + (++bidiSeed);
        sendResult({ context: ctx });
        sendEvent('browsingContext.contextCreated', { context: ctx, url: 'about:blank', children: [], parent: null });
        break;
      }
      case 'browsingContext.navigate': {
        const nav = 'nav-' + (++bidiSeed);
        sendResult({ navigation: nav, url: (msg.params && msg.params.url) || 'about:blank' });
        ['navigationStarted', 'domContentLoaded', 'load'].forEach(ev => {
          sendEvent('browsingContext.' + ev, { context: msg.params && msg.params.context, navigation: nav, url: msg.params && msg.params.url });
        });
        break;
      }
      case 'browsingContext.reload':
        sendResult({ navigation: 'nav-r' + (++bidiSeed) });
        sendEvent('browsingContext.navigationStarted', { context: msg.params && msg.params.context, navigation: 'nav-r' + (bidiSeed), url: msg.params && msg.params.url });
        break;
      case 'browsingContext.captureScreenshot':
        sendResult({ data: 'aGVsbG8tc25hcHNob3Q=' });
        break;
      case 'browsingContext.activate':
        sendResult({});
        break;
      case 'browsingContext.close':
        sendEvent('browsingContext.contextDestroyed', { context: msg.params && msg.params.context });
        sendResult({});
        break;
      case 'script.evaluate': {
        if (replyOverrides['script.evaluate']) {
          sendResult(replyOverrides['script.evaluate']);
          break;
        }
        const expr = (msg.params && msg.params.expression) || '';
        let result;
        if (expr.startsWith('(() => {')) {
          result = { type: 'string', value: JSON.stringify({
            nodeId: 1, backendNodeId: 1, nodeType: 9, nodeName: '#document', childNodeCount: 1, attributes: [],
            children: [{ nodeId: 2, backendNodeId: 2, nodeType: 1, nodeName: 'HTML', localName: 'html', childNodeCount: 0, attributes: [], children: [] }]
          }) };
        } else {
          result = { type: 'string', value: expr.substring(0, 40) };
        }
        // Real Firefox reply: msg.result = { type:'success', result:<RemoteValue>, realm }
        sendResult({ type: 'success', result, realm: 'realm-1' });
        break;
      }
      case 'script.callFunction':
        sendResult({ type: 'success', result: { type: 'number', value: 42 }, realm: 'realm-1' });
        break;
      case 'input.performActions':
        sendResult({});
        break;
      default:
        server.send(JSON.stringify({ id, type: 'error', error: { code: -32601, message: 'Method not found: ' + msg.method } }));
    }
  }, 5);
}

async function bootBidiEnv(relayPair) {
  const [, client, env] = relayPair || (await startRelay());
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  const [bidiServer] = attachBidi(env);
  return [client, env, bidiServer];
}

function relayReply(clientWs, id) {
  return (clientWs._sent || []).find(m => m.id === id) || null;
}

function bidiCommands(clientWs, method) {
  return (clientWs._sent || []).filter(m => m.method === method);
}

// ---------------------------------------------------------------- tests

// 33. background.js startup resume — the description must survive an event-page
// suspension between the popup save and the relay handshake. Mirrors the Chrome
// harness (Chrome test 33) so the two extensions cannot drift on this path.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  const listeners = { installed: [], startup: [], message: [], alarm: [] };
  env.chrome.runtime.onInstalled = { addListener: (f) => listeners.installed.push(f) };
  env.chrome.runtime.onStartup = { addListener: (f) => listeners.startup.push(f) };
  env.chrome.runtime.onMessage = { addListener: (f) => listeners.message.push(f) };
  env.chrome.alarms.onAlarm = { addListener: (f) => listeners.alarm.push(f) };

  await new Promise(res => env.Config.saveBrowserDescription('stale old text', res));
  await new Promise(res => env.Config.setPendingConnecting(
    'ws://relay', 'firefox-mac', 'the description typed before suspension', res));

  let booted = false;
  try {
    vm.runInContext(readFileSync(ROOT + 'background.js', 'utf8'), env, { filename: 'background.js' });
    booted = true;
  } catch (e) { report('33. background.js boots in the harness', false, e); }
  test('33. background.js boots in the harness', () => booted);
  test('33a. it registered a startup listener', () => listeners.startup.length === 1);

  for (const fn of listeners.startup) fn({});
  await sleep(60);

  const stored = await new Promise(res => env.Config.getBrowserDescription(res));
  test('33b. resume committed the pending description to storage', () =>
    stored === 'the description typed before suspension');

  const client = env.State.getWs();
  const server = client && new FakeWebSocket('ws://relay');
  if (client) { server.readyState = FakeWebSocket.OPEN; server.other = client; client.other = server; }
  const hello = client && client._sent.find(m => m.type === 'navigator-hello');
  test('33c. the resumed hello carries the pending description, not the stale one', () =>
    !!hello && hello.browserDescription === 'the description typed before suspension');
  const after = await new Promise(res => env.Config.getPendingConnecting(res));
  test('33d. the pending flag is consumed by the resume', () => after.pending === false);
}

// 34. An explicitly cleared description in the pending flag must not fall back
// to the stale stored value — "no owner description" is a meaningful choice.
{
  const env = buildEnv();
  loadExtension(env);
  await new Promise(res => env.Config.saveBrowserDescription('stale old text', res));
  await new Promise(res => env.Config.setPendingConnecting('ws://relay', 'firefox-mac', '', res));
  const restored = await new Promise(res => env.Config.getPendingConnecting(res));
  test('34. a pending clear keeps the empty string instead of the stale value', () =>
    restored.pending === true && restored.browserDescription === '');
}

console.log('Navigator Browser Relay — Firefox (BiDi) standalone unit tests\n');

// 1. modules load
{
  const env = buildEnv();
  try {
    loadExtension(env);
    test('1. All Firefox extension modules load (globals exposed)', () =>
      typeof env.routeCDPCommand === 'function' &&
      typeof env.BidiClient.connect === 'function' &&
      typeof env.Mapper.translateCommand === 'function' &&
      typeof env.CDPSessionManager.attachToTarget === 'function');
  } catch (e) { report('1. All Firefox extension modules load', false, e); }
}

// 2. Config storage round-trip (Firefox defaults)
{
  const env = buildEnv();
  loadExtension(env);
  await new Promise(resolve => {
    env.Config.getBrowserName(name => {
      env.Config.saveServerUrl('ws://x:1/relay', () => {
        env.Config.getServerUrl(u => resolve(
          /^[a-z]+-[a-z]+$/.test(name) && // random two-word default (see test 36)
          env.Config.defaultBidiUrl === 'ws://127.0.0.1:9222/session' &&
          u === 'ws://x:1/relay'));
      });
    });
  }).then(ok => report('2. Config round-trip + Firefox defaults', ok));
}

// 3. BiDi handshake: session.new -> subscribe
{
  const [client, env] = await bootBidiEnv();
  await sleep(80);
  const sent = env.BidiClient.getSocket()._sent;
  const handshake = sent.filter(m => m.method === 'session.new' || m.method === 'session.subscribe');
  test('3. BiDi session.new + subscribe handshake', () =>
    handshake.length === 2 &&
    handshake[0].method === 'session.new' &&
    handshake[1].method === 'session.subscribe' &&
    env.BidiClient.isConnected() &&
    env.BidiClient.getBrowserVersion() === '129.0');
}

// 4. relay connect sends navigator-hello
{
  const [server, client, env] = await startRelay();
  const hello = client._sent.find(m => m.type === 'navigator-hello');
  test('4. connect() sends navigator-hello with browserName', () =>
    !!hello && /^[a-z]+-[a-z]+$/.test(hello.browserName) && !!hello.extensionVersion);
}

// 5. PIN round-trip
{
  const [server, client, env] = await startRelay();
  server.send(JSON.stringify({ type: 'pin_required' }));
  await sleep(30);
  env.ConnectionManager.send({ type: 'pin', pin: '123456' });
  await sleep(30);
  const pinMsg = client._sent.find(m => m.type === 'pin');
  server.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-secret' }));
  await sleep(30);
  test('5. PIN round-trip: sends pin, stores session token', () =>
    !!pinMsg && pinMsg.pin === '123456' && env.State.getSessionToken() === 'tok-secret');
}

// 5a. Auth contract: isConnected() is the AUTH flag, not socket-open
{
  const env = buildEnv();
  loadExtension(env);
  env.State.setConnected(false);
  env.State.setConnecting(false);
  env.State.setPinRequired(true);
  // A bare socket-open must NOT report connected before auth round-trip
  const socketOpenButNotAuthed = env.State.isConnected();
  env.State.setConnected(true);
  const authed = env.State.isConnected();
  test('5a. isConnected() = auth flag, not socket-open', () =>
    socketOpenButNotAuthed === false && authed === true);
  env.State.setConnected(false);
}

// 5b. Auth contract: pending PIN stash / take
{
  const env = buildEnv();
  loadExtension(env);
  env.State.setPendingPin('654321');
  const took = env.State.takePendingPin();
  const afterTake = env.State.takePendingPin();
  test('5b. setPendingPin/takePendingPin stash and clear once', () =>
    took === '654321' && afterTake === null);
}

// 5c. Auth contract: pin_required auto-submits a pending PIN
{
  const [server, client, env] = await startRelay();
  env.State.setPendingPin('111222');
  server.send(JSON.stringify({ type: 'pin_required' }));
  await sleep(30);
  const autoPin = client._sent.find(m => m.type === 'pin');
  test('5c. pin_required auto-submits stashed PIN and clears it', () =>
    autoPin && autoPin.pin === '111222' && env.State.takePendingPin() === null);
}

// 5d. Auth contract: ConnectionManager.send returns false with no live socket
//     (this is the guard the background `send-pin` handler keys on to stash the PIN)
{
  const env = buildEnv();
  loadExtension(env);
  const sent = env.ConnectionManager.send({ type: 'pin', pin: '222333' });
  test('5d. ConnectionManager.send returns false with no live socket', () =>
    sent === false);
}

// 5e. Server-initiated forget (close code 4004) is NOT the PIN-expiry case:
//     the extension must drop its stored token and stop, with no reconnect
//     attempt — otherwise a forgotten browser reconnects with stale material
//     (plan 60 B2).
{
  const [server, client, env] = await startRelay();
  env.Config.saveSessionToken('tok-forgotten', () => {});
  env.State.setSessionToken('tok-forgotten');
  env.State.setConnected(true);
  await sleep(20);

  let reconnects = 0;
  const originalConnect = env.ConnectionManager.connect;
  env.ConnectionManager.connect = function() { reconnects++; return originalConnect.apply(this, arguments); };

  client.onclose({ code: 4004, reason: 'forget' });
  await sleep(40);

  test('5e. Forgot-browser (4004) clears token, no auto-reconnect, forgotten error', () =>
    env.State.getSessionToken() === null &&
    !env.State.isConnected() &&
    reconnects === 0 &&
    /forgotten/i.test(String(env.State.getLastError())));
}

// 5f. Server-initiated remove (close code 4005) is the tombstone case: the
//     name was removed from navigator and re-pairing stays rejected until it is
//     re-added in the console. Same handling as 4004, but the error says so
//     (plan 60 B6).
{
  const [server, client, env] = await startRelay();
  env.Config.saveSessionToken('tok-removed', () => {});
  env.State.setSessionToken('tok-removed');
  env.State.setConnected(true);
  await sleep(20);

  let reconnects = 0;
  const originalConnect = env.ConnectionManager.connect;
  env.ConnectionManager.connect = function() { reconnects++; return originalConnect.apply(this, arguments); };

  client.onclose({ code: 4005, reason: 'removed by navigator' });
  await sleep(40);

  test('5f. Removed-browser (4005) clears token, no auto-reconnect, removed error', () =>
    env.State.getSessionToken() === null &&
    !env.State.isConnected() &&
    reconnects === 0 &&
    /removed/i.test(String(env.State.getLastError())));
}

// 5g. Server-initiated collision (close code 4006): the name is configured as
//     a direct-CDP browser in BROWSERS, so the relay is refused (plan 60 B7).
{
  const [server, client, env] = await startRelay();
  env.Config.saveSessionToken('tok-collision', () => {});
  env.State.setSessionToken('tok-collision');
  env.State.setConnected(true);
  await sleep(20);

  let reconnects = 0;
  const originalConnect = env.ConnectionManager.connect;
  env.ConnectionManager.connect = function() { reconnects++; return originalConnect.apply(this, arguments); };

  client.onclose({ code: 4006, reason: 'configured as direct browser' });
  await sleep(40);

  test('5g. Collision-name (4006) clears token, no auto-reconnect, direct-browser error', () =>
    env.State.getSessionToken() === null &&
    !env.State.isConnected() &&
    reconnects === 0 &&
    /direct browser/i.test(String(env.State.getLastError())));
}

// 6. Browser.getVersion is Firefox-branded LOCAL
{
  const env = buildEnv();
  loadExtension(env);
  env.ConnectionManager.connect();
  await sleep(30);
  const client = env.State.getWs();
  const server = new FakeWebSocket('ws://relay');
  server.readyState = FakeWebSocket.OPEN;
  server.other = client; client.other = server;
  server.send(JSON.stringify({ id: 6, method: 'Browser.getVersion', params: {} }));
  await sleep(50);
  const reply = relayReply(client, 6);
  test('6. Browser.getVersion answered locally, Firefox-branded', () =>
    !!reply && reply.result && /Firefox/.test(reply.result.product) && !reply.error && reply.result.protocolVersion === '1.3');
}

// 7. Page.navigate -> browsingContext.navigate (translated + transformed)
{
  const [client, env] = await bootBidiEnv();
  await sleep(80);
  const sess = await env.CDPSessionManager.attachToTarget('ctx-1');
  await env.routeCDPCommand({ id: 7, method: 'Page.navigate', params: { url: 'https://example.com/foo' }, sessionId: sess.sessionId });
  await sleep(120);
  const navs = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.navigate');
  const reply = relayReply(client, 7);
  test('7. Page.navigate translated to browsingContext.navigate', () =>
    !!navs.length &&
    navs[0].params.context === 'ctx-1' &&
    navs[0].params.url === 'https://example.com/foo' &&
    !!reply && reply.result && reply.result.frameId && reply.result.errorText === null && !reply.error);
}

// 8. Runtime.evaluate remote value -> CDP result
{
  const [client, env] = await bootBidiEnv();
  await sleep(80);
  const sess = await env.CDPSessionManager.attachToTarget('ctx-1');
  await env.routeCDPCommand({ id: 8, method: 'Runtime.evaluate', params: { expression: '1+1' }, sessionId: sess.sessionId });
  await sleep(120);
  const evals = bidiCommands(env.BidiClient.getSocket(), 'script.evaluate');
  const reply = relayReply(client, 8);
  test('8. Runtime.evaluate -> script.evaluate, remote value deserialized', () =>
    !!evals.length &&
    evals[0].params.target.context === 'ctx-1' &&
    evals[0].params.expression === '1+1' &&
    !!reply && reply.result && reply.result.result &&
    reply.result.result.type === 'string' && !reply.error);
}

// 9. Runtime.evaluate exception -> exceptionDetails (full routed path)
{
  const [client, env] = await bootBidiEnv();
  await sleep(80);
  const sess = await env.CDPSessionManager.attachToTarget('ctx-9');
  setBidiReply('script.evaluate', {
    type: 'exception',
    exceptionDetails: { text: 'boom', lineNumber: 1, columnNumber: 2, exception: { type: 'string', value: 'boom' } }
  });
  await env.routeCDPCommand({ id: 9, method: 'Runtime.evaluate', params: { expression: 'throw new Error("boom")' }, sessionId: sess.sessionId });
  await sleep(120);
  setBidiReply('script.evaluate', null);
  const reply = relayReply(client, 9);
  test('9. Runtime.evaluate exception maps to CDP exceptionDetails', () =>
    !!reply && reply.result && reply.result.exceptionDetails &&
    reply.result.exceptionDetails.text === 'boom' &&
    reply.result.exceptionDetails.exception.value === 'boom' &&
    reply.result.result.type === 'undefined' && !reply.error);
}

// 10. Target.createTarget -> browsingContext.create + navigate
{
  const env = buildEnv();
  loadExtension(env);
  const serverWs = new env.WebSocket('relay://');
  serverWs.readyState = env.WebSocket.OPEN;
  env.State.setWs(serverWs);
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env);
  await sleep(80);
  await env.routeCDPCommand({ id: 10, method: 'Target.createTarget', params: { url: 'https://example.com' }, sessionId: null });
  await sleep(120);
  const creates = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.create');
  const navs = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.navigate');
  const reply = serverWs._sent.find(m => m.id === 10);
  test('10. Target.createTarget -> browsingContext.create + navigate', () =>
    !!creates.length && creates[0].params.type === 'tab' &&
    !!navs.length && navs[0].params.url === 'https://example.com' && navs[0].params.context === reply.result.targetId &&
    !!reply && reply.result && /^ctx-new-/.test(reply.result.targetId));
}

// 11. BiDi events -> CDP events (load + detached via real contextDestroyed)
{
  const [client, env, bidiServer] = await bootBidiEnv();
  await sleep(80);
  const sess = await env.CDPSessionManager.attachToTarget('ctx-1');
  const sid = sess.sessionId;
  await env.routeCDPCommand({ id: 11, method: 'Page.navigate', params: { url: 'https://example.com/foo' }, sessionId: sid });
  await sleep(150);
  const loads = client._sent.filter(m => m.type === 'cdp_event' && m.method === 'Page.loadEventFired');
  // A real contextDestroyed event from the BiDi side -> Target.detachedFromTarget
  bidiServer.send(JSON.stringify({ method: 'browsingContext.contextDestroyed', type: 'event', params: { context: 'ctx-1' } }));
  await sleep(80);
  const detaches = client._sent.filter(m => m.type === 'cdp_event' && m.method === 'Target.detachedFromTarget');
  test('11. BiDi load + contextDestroyed -> CDP events with session', () =>
    loads.length === 1 && loads[0].sessionId === sid &&
    detaches.length === 1 && detaches[0].sessionId === sid && detaches[0].params.sessionId === sid);
}

// 12. unmapped CDP method -> -32601 UnsupportedOperation
{
  const [client, env] = await bootBidiEnv();
  await sleep(80);
  const sess = await env.CDPSessionManager.attachToTarget('ctx-1');
  await env.routeCDPCommand({ id: 12, method: 'Emulation.setDeviceMetricsOverride', params: {}, sessionId: sess.sessionId });
  await sleep(100);
  const reply = relayReply(client, 12);
  test('12. Unmapped CDP method errors with -32601', () =>
    !!reply && reply.error && reply.error.code === -32601 && /UnsupportedOperation/.test(reply.error.message));
}

// 13. remote-value deserializer (pure)
{
  const env = buildEnv();
  loadExtension(env);
  const R = env.RuntimeResult;
  const arr = R.deserialize({ type: 'array', value: [
    { type: 'string', value: 'a' },
    { type: 'number', value: 2 },
    { type: 'object', value: [['k', { type: 'boolean', value: true }]] }
  ] });
  const cdpRem = R.toCdp({ type: 'object', value: [['a', { type: 'number', value: 1 }]] });
  // map/set must NOT recurse into toCdp (regression: used to stack-overflow)
  const cdpMap = R.toCdp({ type: 'map', value: [['k', { type: 'number', value: 7 }]] });
  test('13. remote-value deserialization + CDP shapes (incl. map)', () =>
    JSON.stringify(arr) === '["a",2,{"k":true}]' &&
    cdpRem.type === 'object' && cdpRem.value.a === 1 &&
    cdpMap.type === 'object' && cdpMap.subtype === 'map' && cdpMap.value.k === 7);
}

// 14. Input.dispatchMouseEvent -> input.performActions pointer chain
{
  const [client, env] = await bootBidiEnv();
  await sleep(80);
  const sess = await env.CDPSessionManager.attachToTarget('ctx-1');
  await env.routeCDPCommand({ id: 14, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 }, sessionId: sess.sessionId });
  await sleep(120);
  const acts = bidiCommands(env.BidiClient.getSocket(), 'input.performActions');
  test('14. mousePressed maps to pointer performActions', () =>
    !!acts.length &&
    acts[0].params.actions[0].type === 'pointer' &&
    acts[0].params.actions[0].parameters.pointerType === 'mouse' &&
    acts[0].params.actions[0].actions.some(a => a.type === 'pointerDown'));
}

// 15. session token included on reconnect
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.saveServerUrl('ws://relay', () => {});
  env.Config.saveSessionToken('tok-stored', () => {});
  env.ConnectionManager.connect();
  await sleep(30);
  const client = env.State.getWs();
  const server = new FakeWebSocket('ws://relay');
  server.readyState = FakeWebSocket.OPEN;
  server.other = client; client.other = server;
  const hello = client._sent.find(m => m.type === 'navigator-hello');
  test('15. Session token reused on reconnect', () => !!hello && hello.sessionToken === 'tok-stored');
}

// 16. TabList over tabs.query (no chrome.debugger.getTargets)
{
  const env = buildEnv();
  loadExtension(env);
  const targets = await new Promise(res => env.TabList.getAllAsTargets(t => res(t)));
  const info = await env.TabList.getTargetInfoById('tab-1');
  test('16. TabList returns tab targets', () =>
    Array.isArray(targets) && targets.length >= 2 &&
    targets.some(t => t.tabId === 1 && t.url === 'https://example.com') &&
    !!info && info.targetId === 'tab-1');
}

// 17. BidiUrl persisted after session.new (auto-remember)
{
  const env = buildEnv();
  loadExtension(env);
  env.State.clearBidiError();
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env, 'ws://127.0.0.1:9222/session');
  await sleep(80);
  test('17. Bidi session established -> isConnected + bidiUrl remembered', () =>
    env.BidiClient.isConnected() &&
    env.State.isBidiConnected() === true &&
    env.State.getBidiUrl() === 'ws://127.0.0.1:9222/session');
}

// 18. Durable "connecting intent" flag survives a simulated event-page
// suspension (fresh extension context rebuilt from the SAME storage).
{
  const chrome1 = makeChromeMock();
  const storage = chrome1._storage;          // shared across "contexts"
  const chrome2 = makeChromeMock();
  chrome2._storage = storage;                // reuse the same storage
  chrome2.storage.local.get = chrome1.storage.local.get;
  chrome2.storage.local.set = chrome1.storage.local.set;
  chrome2.storage.local.remove = chrome1.storage.local.remove;

  const env1 = buildEnvFromChrome(chrome1);
  loadExtension(env1);
  const env2 = buildEnvFromChrome(chrome2);
  loadExtension(env2);

  // "User clicks Connect then the popup closes / background suspends mid-connect"
  env1.Config.setPendingConnecting('10.69.1.164:1994', 'Firefox', () => {});

  const pending = await new Promise(res => env2.Config.getPendingConnecting(x => res(x)));
  test('18. Pending-connecting flag survives suspension (storage-backed)', () =>
    pending.pending === true &&
    pending.serverUrl === '10.69.1.164:1994' &&
    pending.browserName === 'Firefox');

  // Once connect() reaches `connected`, the flag must clear so the popup
  // no longer shows Connecting… / empty-state forever.
  env2.Config.saveServerUrl('10.69.1.164:1994', () => {});
  env2.ConnectionManager.connect();
  await sleep(30);
  const [, cli] = wireRelay(env2, '10.69.1.164:1994');
  cli.other.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-x' }));
  await sleep(40);
  const after = await new Promise(res => env2.Config.getPendingConnecting(x => res(x)));
  test('18b. connected resolves -> pending-connecting flag cleared', () =>
    after.pending === false && env2.State.isConnected());
}

// 19. Disconnect clears the pending flag too (paired browser, clean drop)
{
  const chrome = makeChromeMock();
  const env = buildEnvFromChrome(chrome);
  loadExtension(env);
  env.Config.setPendingConnecting('ws://relay', 'Firefox', () => {});
  env.ConnectionManager.disconnect();
  const after = await new Promise(res => env.Config.getPendingConnecting(x => res(x)));
  test('19. disconnect clears the pending-connecting flag', () => after.pending === false);
}

// 31. Browser description (plan 45) — storage, hello carriage, live update.
{
  const chrome = makeChromeMock();
  const env = buildEnvFromChrome(chrome);
  loadExtension(env);

  // 21a. Storage round-trips, defaulting to "".
  const empty = await new Promise(res => env.Config.getBrowserDescription(x => res(x)));
  test('31a. browserDescription defaults to empty string', () => empty === '');

  await new Promise(res => env.Config.saveBrowserDescription("my daily driver for gmail", res));
  const stored = await new Promise(res => env.Config.getBrowserDescription(x => res(x)));
  test('31b. browserDescription round-trips through storage.local', () =>
    stored === 'my daily driver for gmail');

  // 21c. The hello carries it, so a navigator that restarted still learns it.
  env.Config.saveServerUrl('10.69.1.164:1994', () => {});
  env.ConnectionManager.connect();
  await sleep(30);
  const [, client] = wireRelay(env, '10.69.1.164:1994');
  const hello = client._sent.find(m => m.type === 'navigator-hello');
  test('31c. navigator-hello carries browserDescription', () =>
    !!hello && hello.browserDescription === 'my daily driver for gmail' && hello.platform === 'firefox');

  // 21d. The extension gates the live update on the SOCKET, not on auth — the
  //      server enforces auth (and rejects pre-auth updates; see
  //      tests/relay-server.test.js). A value edited while merely socket-open
  //      is still sent; the server decides.
  const before = client._sent.filter(m => m.type === 'update_description').length;
  await new Promise(res => env.ConnectionManager.updateDescription('edited', res));
  const sentCount = client._sent.filter(m => m.type === 'update_description').length;
  test('31d. updateDescription is sent whenever the socket is open', () =>
    sentCount === before + 1);

  // 21e. With NO socket at all, nothing is sent but the value still persists,
  //      so it rides the next hello instead.
  env.ConnectionManager.disconnect();
  const afterDisconnect = client._sent.filter(m => m.type === 'update_description').length;
  await new Promise(res => env.ConnectionManager.updateDescription('while fully offline', res));
  const offlineStored = await new Promise(res => env.Config.getBrowserDescription(x => res(x)));
  test('31e. disconnected: no frame sent, but the value is stored for the next hello', () =>
    client._sent.filter(m => m.type === 'update_description').length === afterDisconnect &&
    offlineStored === 'while fully offline');
}

// 32. Live update over an authenticated, already-connected channel.
{
  const chrome = makeChromeMock();
  const env = buildEnvFromChrome(chrome);
  loadExtension(env);
  await new Promise(res => env.Config.saveBrowserDescription('first take', res));
  env.Config.saveServerUrl('10.69.1.164:1994', () => {});
  env.ConnectionManager.connect();
  await sleep(30);
  const [, client] = wireRelay(env, '10.69.1.164:1994');
  client.other.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-live' }));
  await sleep(40);
  test('37a. connected before the live update', () => env.State.isConnected());

  const res = await new Promise(r => env.ConnectionManager.updateDescription('second take', r));
  const sent = client._sent.find(m => m.type === 'update_description');
  test('37b. updateDescription sends update_description while connected', () =>
    res.success === true && !!sent && sent.description === 'second take');

  // The local copy is authoritative for the next hello too.
  const persisted = await new Promise(r => env.Config.getBrowserDescription(x => r(x)));
  test('37c. updateDescription also persists locally', () => persisted === 'second take');
}

// 33. The pending-connecting flag carries the description so a popup that
//     reopens mid-connect restores what the user typed.
{
  const chrome = makeChromeMock();
  const env = buildEnvFromChrome(chrome);
  loadExtension(env);
  env.Config.setPendingConnecting('10.69.1.164:1994', 'Firefox', 'restored description', () => {});
  const pending = await new Promise(res => env.Config.getPendingConnecting(x => res(x)));
  test('35. pending-connecting carries browserDescription across event-page suspend', () =>
    pending.pending === true && pending.browserDescription === 'restored description');

  // 3-arg legacy form (older caller passing a callback) must still work.
  env.Config.setPendingConnecting('10.69.1.164:1994', 'Firefox', () => {});
  const legacy = await new Promise(res => env.Config.getPendingConnecting(x => res(x)));
  test('35b. 3-arg setPendingConnecting (callback 3rd) stays back-compatible', () =>
    legacy.browserName === 'Firefox' && legacy.browserDescription === '');
}

// 34. Emptying the field is a real edit, not a no-op. The server treats an
//     ABSENT browserDescription as "old extension, keep what's stored" (see
//     tests/relay-server.test.js), so the hello must carry an explicit "" to
//     clear it. Gating the field on truthiness would strand the old value for
//     anyone who empties it while offline.
{
  const chrome = makeChromeMock();
  const env = buildEnvFromChrome(chrome);
  loadExtension(env);
  await new Promise(res => env.Config.saveBrowserDescription('to be removed', res));
  env.Config.saveServerUrl('10.69.1.164:1994', () => {});
  env.ConnectionManager.connect();
  await sleep(30);
  const [, client] = wireRelay(env, '10.69.1.164:1994');
  const before = client._sent.find(m => m.type === 'navigator-hello');
  test('31a. hello carries the saved description first', () =>
    !!before && before.browserDescription === 'to be removed');

  // User empties the field while disconnected, then reconnects.
  env.ConnectionManager.disconnect();
  await new Promise(res => env.Config.saveBrowserDescription('', res));
  env.ConnectionManager.connect();
  await sleep(30);
  const [, client2] = wireRelay(env, '10.69.1.164:1994');
  const cleared = client2._sent.find(m => m.type === 'navigator-hello');
  test('31b. empty description is sent explicitly so the server clears it', () =>
    !!cleared && cleared.browserDescription === '');
}

// 20. Probe — reachability diagnostics (parse + fetch-backed HTTP probe)
{
  const chrome = makeChromeMock();
  const sandbox = {
    chrome, console,
    WebSocket: FakeWebSocket,
    navigator: { userAgent: 'Mozilla/5.0' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Promise, String, Number, Array, Object, Map, Set,
    parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    requestAnimationFrame: () => {},
    AbortController: globalThis.AbortController,
    fetch: (url, opts) => {
      const u = String(url);
      if (u.indexOf('https://10.0.0.5:1994/health') === 0) return Promise.resolve({ status: 200, text: () => Promise.resolve('{"ok":true}') });
      if (u.indexOf('http://10.0.0.5:1994/health') === 0) return Promise.resolve({ status: 200, text: () => Promise.resolve('{"ok":true}') });
      if (u.indexOf('https://10.0.0.6:1994/health') === 0) return Promise.reject(new Error('Failed to fetch: connection refused at 10.0.0.6:1994'));
      if (u.indexOf('http://10.0.0.6:1994/health') === 0) return Promise.reject(new Error('Failed to fetch: connection refused at 10.0.0.6:1994'));
      // https fails generically, http names the DNS failure: the probe must
      // report the specific cause from either attempt, not 'unknown'.
      if (u.indexOf('https://fail.dns.test:1994/health') === 0) return Promise.reject(new TypeError('Failed to fetch'));
      if (u.indexOf('http://fail.dns.test:1994/health') === 0) return Promise.reject(new TypeError('Failed to fetch: DNS lookup failed for fail.dns.test'));
      return Promise.reject(new Error('Failed to fetch'));
    }
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox._ctx = vm.createContext(sandbox);
  loadExtension(sandbox);

  const P = () => sandbox.Probe;

  test('20a. parseHostPort defaults missing port to 1994', () =>
    P().parseHostPort('10.0.0.5') === '10.0.0.5:1994');

  test('20b. parseHostPort strips scheme + trailing slash', () =>
    P().parseHostPort('https://10.0.0.5:1994/relay') === '10.0.0.5:1994');

  test('20c. probe returns ok on reachable host', async () => {
    const r = await sandbox.Probe.probe('10.0.0.5:1994');
    return r.ok === true && r.status === 200 && r.mode === 'http';
  });

  test('20d. probe reports refused after both schemes fail', async () => {
    const r = await sandbox.Probe.probe('10.0.0.6:1994');
    return r.ok === false && r.mode === 'refused' && /https: .*refused.*; http: .*refused/.test(r.error);
  });

  test('20e. probe reports dns on failed resolution', async () => {
    const r = await sandbox.Probe.probe('fail.dns.test:1994');
    return r.ok === false && r.mode === 'dns';
  });
}

// 21. Browser window commands resolve REAL window geometry via
//     CDPSessionManager.resolveContext + chrome.tabs.get + chrome.windows
//     (not the old hardcoded 1920x1080 stub).
{
  const env = buildEnv();
  loadExtension(env);
  env.CDPSessionManager.addContextMapping('ctx-window', 5);
  let updated = null;
  env.chrome.tabs.get = (id, cb) => cb({ id, title: 'T', url: 'https://x.test', windowId: 3 });
  env.chrome.windows.update = (id, opts, cb) => {
    updated = { id, opts };
    cb({ id, left: 0, top: 0, width: opts.width || 1920, height: opts.height || 1080, state: opts.state || 'normal', focused: !!opts.focused });
  };
  const out = [];
  const run = (id, method, params) => env.routeCDPCommand({ id, method, params, sessionId: null }).then(r => out.push(r));
  await run(21, 'Browser.getWindowForTarget', { targetId: 'ctx-window' });
  await run(22, 'Browser.setWindowBounds', { targetId: 'ctx-window', bounds: { height: 760, windowState: 'minimized' } });
  await sleep(80);

  const got = (out[0] && (out[0].result || out[0].error)) || {};
  const setRes = (out[1] && (out[1].result || {})) || {};
  const okGet = got.windowId === 3 && got.bounds && got.bounds.width === 1920 && got.bounds.windowState === 'normal';
  const okSet = updated && updated.id === 3 && updated.opts.height === 760 && updated.opts.state === 'minimized';
  const okBounds = setRes.bounds && setRes.bounds.windowState === 'minimized';
  test('21. Firefox window commands resolve real window geometry', () => okGet && okSet && okBounds);
}

// 22-27. "Open windows instead of tabs" (plan 56) — Firefox window mode.
// Flag ON forces browsingContext.create type:'window'; window-created
// contexts are never tab-hidden. Context handlers return real window-<ts>
// ids under the flag, mock otherwise.

// 22. flag ON -> browsingContext.create gets type:'window'
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.setOpenInWindow(true, () => {});
  const serverWs = new env.WebSocket('relay://');
  serverWs.readyState = env.WebSocket.OPEN;
  env.State.setWs(serverWs);
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env);
  await sleep(80);
  await env.routeCDPCommand({ id: 22, method: 'Target.createTarget', params: { url: 'https://example.com' }, sessionId: null });
  await sleep(120);
  const creates = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.create');
  test('22. flag ON -> createTarget creates a window context', () =>
    !!creates.length && creates[0].params.type === 'window');
}

// 23. flag OFF -> tab (today's behavior); newWindow still forces a window
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.setOpenInWindow(false, () => {});
  const serverWs = new env.WebSocket('relay://');
  serverWs.readyState = env.WebSocket.OPEN;
  env.State.setWs(serverWs);
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env);
  await sleep(80);
  await env.routeCDPCommand({ id: 23, method: 'Target.createTarget', params: { url: 'https://example.com' }, sessionId: null });
  await sleep(120);
  const tabCreates = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.create');
  await env.routeCDPCommand({ id: 231, method: 'Target.createTarget', params: { url: 'https://example.com', newWindow: true }, sessionId: null });
  await sleep(120);
  const winCreates = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.create');
  test('23. flag OFF -> tab; explicit newWindow still -> window', () =>
    tabCreates.length === 1 && tabCreates[0].params.type === 'tab' &&
    winCreates.length === 2 && winCreates[1].params.type === 'window');
}

// 24. A non-default browserContextId on createTarget forces a window too
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.setOpenInWindow(false, () => {});
  const serverWs = new env.WebSocket('relay://');
  serverWs.readyState = env.WebSocket.OPEN;
  env.State.setWs(serverWs);
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env);
  await sleep(80);
  await env.routeCDPCommand({ id: 24, method: 'Target.createTarget', params: { url: 'https://example.com', browserContextId: 'window-lazy-1' }, sessionId: null });
  await sleep(120);
  const creates = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.create');
  test('24. non-default browserContextId -> window context', () =>
    creates.length === 1 && creates[0].params.type === 'window');
}

// 25. Window-created contexts are never tab-hidden; plain ones still are
{
  const env = buildEnv();
  loadExtension(env);
  const hidden = [];
  env.chrome.tabs.hide = (...args) => { if (args.length > 1) throw new Error('Incorrect argument types for tabs.hide.'); hidden.push(args[0]); return Promise.resolve([]); };
  env.CDPSessionManager.noteContextCreated('ctx-win-1', { window: true });
  env.CDPSessionManager.noteContextCreated('ctx-tab-1');
  env.CDPSessionManager.handleTabCreated({ id: 30 }); // pairs ctx-win-1
  env.CDPSessionManager.handleTabCreated({ id: 31 }); // pairs ctx-tab-1
  test('25. window contexts skip TabIsolation.isolate', () =>
    hidden.length === 1 && JSON.stringify(hidden[0]) === '[31]' &&
    env.CDPSessionManager.isWindowContext('ctx-win-1') === true &&
    env.CDPSessionManager.isWindowContext('ctx-tab-1') === false);
}

// 26. Context handlers: flag ON real window-<ts> contexts, flag OFF mock
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.setOpenInWindow(true, () => {});
  const r1 = await env.routeCDPCommand({ id: 26, method: 'Target.createBrowserContext', params: {}, sessionId: null });
  const r2 = await env.routeCDPCommand({ id: 261, method: 'Target.getBrowserContexts', params: {}, sessionId: null });
  const ctx1 = r1 && r1.result && r1.result.browserContextId;
  const okOn = !!ctx1 && /^window-/.test(ctx1) && !r1.result._mock &&
    r2.result.browserContextIds.join() === 'default,' + ctx1;
  await env.routeCDPCommand({ id: 262, method: 'Target.disposeBrowserContext', params: { browserContextId: ctx1 }, sessionId: null });
  const r4 = await env.routeCDPCommand({ id: 263, method: 'Target.getBrowserContexts', params: {}, sessionId: null });
  test('26. flag ON -> window context listed; dispose drops it', () =>
    okOn && r4.result.browserContextIds.join() === 'default');
}

// 27. Context handlers: flag OFF keeps exactly today's mock
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.setOpenInWindow(false, () => {});
  const r1 = await env.routeCDPCommand({ id: 27, method: 'Target.createBrowserContext', params: {}, sessionId: null });
  const r2 = await env.routeCDPCommand({ id: 271, method: 'Target.getBrowserContexts', params: {}, sessionId: null });
  test('27. flag OFF -> contexts stay mock', () =>
    !!r1.result.browserContextId && /^context-/.test(r1.result.browserContextId) &&
    !!r1.result._mock && r2.result.browserContextIds.join() === 'default');
}

// 28. TabList reports the real windowId + window-<id> context for a
//     window-created tab, 'default' otherwise (tab-list threads the tab).
{
  const env = buildEnv();
  loadExtension(env);
  env.CDPSessionManager.noteContextCreated('ctx-win-real', { window: true });
  env.CDPSessionManager.addContextMapping('ctx-win-real', 40);
  env.CDPSessionManager.addContextMapping('ctx-plain-real', 41);
  env.chrome.tabs.query = (opts, cb) => cb([
    { id: 40, title: 'Win', url: 'https://win.test', active: false, windowId: 9, index: 0 },
    { id: 41, title: 'Plain', url: 'https://plain.test', active: false, windowId: 1, index: 1 }
  ]);
  const targets = await new Promise(res => env.TabList.getAllAsTargets(t => res(t)));
  const win = targets.find(t => t.tabId === 40);
  const plain = targets.find(t => t.tabId === 41);
  test('28. TabList: window target emits windowId + window-<id> context', () =>
    !!win && win.browserContextId === 'window-9' && win.windowId === 9 &&
    !!plain && plain.browserContextId === 'default' && plain.windowId === 1);
}

// 29. The real puppeteer multi-context flow: createBrowserContext returns a
//     lazy window-<ts> id, the next createTarget carrying it opens that window
//     (browsingContext.create type:'window' + navigate), the context stays
//     listed until disposeBrowserContext drops it.
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.setOpenInWindow(true, () => {});
  const serverWs = new env.WebSocket('relay://');
  serverWs.readyState = env.WebSocket.OPEN;
  env.State.setWs(serverWs);
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env);
  await sleep(80);

  const r1 = await env.routeCDPCommand({ id: 29, method: 'Target.createBrowserContext', params: {}, sessionId: null });
  const ctx = r1 && r1.result && r1.result.browserContextId;
  await env.routeCDPCommand({ id: 291, method: 'Target.createTarget', params: { url: 'https://example.com', browserContextId: ctx }, sessionId: null });
  await sleep(120);
  const creates = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.create');
  const navigates = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.navigate');
  const r2 = await env.routeCDPCommand({ id: 292, method: 'Target.getBrowserContexts', params: {}, sessionId: null });
  await env.routeCDPCommand({ id: 293, method: 'Target.disposeBrowserContext', params: { browserContextId: ctx }, sessionId: null });
  const r3 = await env.routeCDPCommand({ id: 294, method: 'Target.getBrowserContexts', params: {}, sessionId: null });
  test('29. context.newPage flow: window-<id> forces type:window, listed until dispose', () =>
    !!ctx && /^window-/.test(ctx) && !r1.result._mock &&
    creates.length === 1 && creates[0].params.type === 'window' &&
    navigates.length === 1 &&
    r2.result.browserContextIds.join() === 'default,' + ctx &&
    r3.result.browserContextIds.join() === 'default');
}

// 30. A window-mode-created target activates (browsingContext.activate) and
//     closes (browsingContext.close) via its own BiDi window context.
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.setOpenInWindow(true, () => {});
  const serverWs = new env.WebSocket('relay://');
  serverWs.readyState = env.WebSocket.OPEN;
  env.State.setWs(serverWs);
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env);
  await sleep(80);

  const c1 = await env.routeCDPCommand({ id: 30, method: 'Target.createTarget', params: { url: 'about:blank' }, sessionId: null });
  await sleep(100);
  const targetId = c1 && c1.result && c1.result.targetId;
  await env.routeCDPCommand({ id: 301, method: 'Target.activateTarget', params: { targetId }, sessionId: null });
  await sleep(60);
  await env.routeCDPCommand({ id: 302, method: 'Target.closeTarget', params: { targetId }, sessionId: null });
  await sleep(60);
  const socket = env.BidiClient.getSocket();
  const activates = bidiCommands(socket, 'browsingContext.activate');
  const closes = bidiCommands(socket, 'browsingContext.close');
  test('30. activate/close on a window target hit browsingContext.activate/close', () =>
    !!targetId && activates.length === 1 && activates[0].params.context === targetId &&
    closes.length === 1 && closes[0].params.context === targetId && closes[0].params.promptUnload === false);
}

// 59. discoverContextForTab must never guess. A guessed context binding is
//     PERSISTED, so the agent would silently drive a different tab than the one
//     the target names — for the rest of the session. It used to fall back to
//     "first free top-level context" whenever the URL filter came up empty or
//     ambiguous, which is exactly the two-tabs-on-the-same-URL case.
{
  const env = buildEnv();
  loadExtension(env);
  env.BidiClient.connect(env.Config.defaultBidiUrl);
  attachBidi(env);
  await sleep(80); // the fake socket only answers after the event loop settles
  const SM = env.CDPSessionManager;

  // Guard against a vacuous block: if getTree never round-trips, every
  // "returns null" assertion below would pass for the wrong reason.
  const tree = await env.BidiClient.send('browsingContext.getTree', {});
  const treeLive = !!(tree && Array.isArray(tree.contexts) && tree.contexts.length === 2);
  test('59z. the fake getTree round-trips (block is not vacuous)', () => treeLive);

  // The fake getTree above serves ctx-1=about:blank, ctx-2=example.com.
  // No URL match at all -> must return null instead of grabbing ctx-1.
  const noMatch = await SM.discoverContextForTab({ id: 90, url: 'https://elsewhere.test/page' });
  test('59a. no URL match resolves to null, never a guessed context', () =>
    noMatch === null && SM.contextIdForTab(90) === null);

  // Two contexts on the same URL -> ambiguous -> refuse to bind either.
  env.BidiClient.send = async () => ({
    contexts: [
      { context: 'ctx-dup-1', parent: null, url: 'https://dup.test', children: [] },
      { context: 'ctx-dup-2', parent: null, url: 'https://dup.test', children: [] }
    ]
  });
  const ambiguous = await SM.discoverContextForTab({ id: 91, url: 'https://dup.test' });
  test('59b. ambiguous same-URL match is refused, nothing is bound', () =>
    ambiguous === null && SM.contextIdForTab(91) === null);

  // A missing tab URL gives no correlation evidence at all.
  env.BidiClient.send = async () => ({
    contexts: [{ context: 'ctx-x', parent: null, url: 'https://a.test', children: [] }]
  });
  const noUrl = await SM.discoverContextForTab({ id: 92, url: '' });
  test('59c. tab without a URL is never bound to a context', () =>
    noUrl === null && SM.contextIdForTab(92) === null);

  // The happy path still works: one unique free match binds.
  env.BidiClient.send = async () => ({
    contexts: [
      { context: 'ctx-ok-1', parent: null, url: 'https://one.test', children: [] },
      { context: 'ctx-ok-2', parent: null, url: 'https://two.test', children: [] }
    ]
  });
  const unique = await SM.discoverContextForTab({ id: 93, url: 'https://two.test' });
  test('59d. a unique unclaimed URL match still binds', () =>
    unique === 'ctx-ok-2' && SM.contextIdForTab(93) === 'ctx-ok-2' && SM.tabIdForContext('ctx-ok-2') === 93);

  // Once claimed, the same URL cannot be stolen by a second tab.
  env.BidiClient.send = async () => ({
    contexts: [{ context: 'ctx-ok-2', parent: null, url: 'https://two.test', children: [] }]
  });
  const steal = await SM.discoverContextForTab({ id: 94, url: 'https://two.test' });
  test('59e. an already-claimed context is never re-bound to another tab', () =>
    steal === null && SM.tabIdForContext('ctx-ok-2') === 93 && SM.contextIdForTab(94) === null);

  // Fragments are ignored when correlating (same document, different #hash).
  env.BidiClient.send = async () => ({
    contexts: [{ context: 'ctx-frag', parent: null, url: 'https://frag.test/page', children: [] }]
  });
  const frag = await SM.discoverContextForTab({ id: 95, url: 'https://frag.test/page#section-2' });
  test('59f. a fragment-only URL difference still correlates', () =>
    frag === 'ctx-frag' && SM.contextIdForTab(95) === 'ctx-frag');
}

// 36. The browser name persists across disconnect + worker restart, and a fresh
// install gets a random two-word default instead of a fixed "Firefox". The
// in-memory State used to start as "Firefox", so the popup's "use the saved
// name if the in-memory one is empty" fallback never ran: after a disconnect or
// a worker restart the field showed "Firefox" again and the next Connect
// saved it over the user's name.
{
  const bootBackground = (env) => {
    const listeners = { installed: [], startup: [], message: [], alarm: [] };
    env.chrome.runtime.onInstalled = { addListener: (f) => listeners.installed.push(f) };
    env.chrome.runtime.onStartup = { addListener: (f) => listeners.startup.push(f) };
    env.chrome.runtime.onMessage = { addListener: (f) => listeners.message.push(f) };
    env.chrome.alarms.onAlarm = { addListener: (f) => listeners.alarm.push(f) };
    vm.runInContext(readFileSync(ROOT + 'background.js', 'utf8'), env, { filename: 'background.js' });
    return (message) => new Promise((resolve) => {
      let done = false;
      const reply = (r) => { if (!done) { done = true; resolve(r); } };
      for (const fn of listeners.message) fn(message, {}, reply);
      setTimeout(() => reply(undefined), 500);
    });
  };
  const sharedChrome = () => {
    const base = makeChromeMock();
    return (into) => {
      into.storage.local.get = base.storage.local.get;
      into.storage.local.set = base.storage.local.set;
      into.storage.local.remove = base.storage.local.remove;
      into._storage = base._storage;
      return into;
    };
  };
  const share = sharedChrome();

  // Fresh install: no stored name.
  const env1 = buildEnvFromChrome(share(makeChromeMock()));
  loadExtension(env1, { background: false });
  const send1 = bootBackground(env1);
  const snap1 = await send1({ type: 'popup-query' });
  const generated = snap1 && snap1.browserName;
  test('36a. a fresh install defaults to a random two-word name, not "Firefox"', () =>
    typeof generated === 'string' && /^[a-z]+-[a-z]+$/.test(generated) && generated !== 'Firefox');
  // Resolve before moving on: test() does not await async checks, and the
  // connect below would otherwise race the storage read.
  const again1 = await send1({ type: 'popup-query' });
  const stored1 = await new Promise((res) => env1.Config.getBrowserName(res));
  test('36b. the generated default is saved and stable across queries', () =>
    again1 && again1.browserName === generated && stored1 === generated);

  // User renames it, connects, then disconnects.
  await send1({ type: 'connect', serverUrl: 'ws://relay', browserName: 'ChromeLinux', browserDescription: '' });
  await sleep(40);
  await send1({ type: 'disconnect' });
  await sleep(20);
  const snapAfterDisconnect = await send1({ type: 'popup-query' });
  test('36c. after disconnect the popup still shows the typed name', () =>
    snapAfterDisconnect && snapAfterDisconnect.browserName === 'ChromeLinux');

  // Worker / event page is killed and restarted from the same storage.
  const env2 = buildEnvFromChrome(share(makeChromeMock()));
  loadExtension(env2, { background: false });
  const send2 = bootBackground(env2);
  const snapAfterRestart = await send2({ type: 'popup-query' });
  test('36d. after a worker restart the popup still shows the typed name (was "Firefox")', () =>
    snapAfterRestart && snapAfterRestart.browserName === 'ChromeLinux');

  // Reconnecting uses the saved name in the hello.
  await send2({ type: 'connect', serverUrl: 'ws://relay', browserName: snapAfterRestart.browserName, browserDescription: '' });
  await sleep(60);
  const client = env2.State.getWs();
  const hello = client && client._sent.find((m) => m.type === 'navigator-hello');
  test('36e. the reconnect hello carries the persisted name', () => !!hello && hello.browserName === 'ChromeLinux');
}

// ---------------------------------------------------------------- tab-list watch + reconnect resilience
//
// 40. TabList.watch() pushes a debounced tab_list on create / remove / replace
//     and on url / title changes, and stays quiet on other onUpdated changes.
// 41. background init survives a TabList.watch() that throws.
// 42. All candidates failed -> reconnect with capped exponential backoff.
// 43. A disconnect during backoff stops the retries.
// 44. Transient handshake codes (4007 hello timeout, 4008 protocol) reconnect.
// 45. SUPERSEDED (4009) stops and turns auto-connect off.
// 46. The server's {type:"ping"} is answered with a pong.
// 47. A silent open socket (no inbound traffic) is abandoned and redialled.
// 48. The keepalive alarm re-dials an idle, paired, auto-connect browser.

/** A WebSocket that never opens: error, then close 1006 (navigator is down). */
class RefusedWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static created = [];
  constructor(url) {
    this.url = url;
    this.readyState = RefusedWebSocket.CONNECTING;
    this._sent = [];
    RefusedWebSocket.created.push({ url, at: Date.now() });
    setTimeout(() => {
      this.readyState = RefusedWebSocket.CLOSED;
      if (this.onerror) this.onerror({ type: 'error' });
      if (this.onclose) this.onclose({ code: 1006, reason: '' });
    }, 2);
  }
  send() {}
  close() { this.readyState = RefusedWebSocket.CLOSED; }
}

/** Run background.js in an env whose modules are already loaded. */
function bootBackground(env) {
  vm.runInContext(readFileSync(ROOT + 'background.js', 'utf8'), env, { filename: 'background.js' });
}

/** Connect `env` and pair it with a fake relay that answers `connected`. */
async function connectedRelay(env) {
  env.Config.saveServerUrl('ws://relay', () => {});
  env.ConnectionManager.connect();
  await sleep(30);
  const [server, client] = wireRelay(env);
  server.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-live' }));
  await sleep(30);
  return { server, client };
}
const tabListPushes = (client) => client._sent.filter((m) => m.type === 'tab_list').length;

// 40. watch()
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  const { client } = await connectedRelay(env);
  env.TabList.watch();
  env.TabList.watch(); // idempotent: listeners registered once
  const tabs = env.chrome.tabs;
  test('40a. watch() registers once on created/removed/replaced/updated', () =>
    tabs.onCreated.listeners.length === 1 && tabs.onRemoved.listeners.length === 1 &&
    tabs.onReplaced.listeners.length === 1 && tabs.onUpdated.listeners.length === 1);
  await sleep(400);
  let base = tabListPushes(client);

  tabs.onCreated.fire({ id: 3 });
  tabs.onCreated.fire({ id: 4 });
  tabs.onRemoved.fire(2, {});
  await sleep(100);
  const beforeDebounce = tabListPushes(client) - base;
  await sleep(400);
  const afterBurst = tabListPushes(client) - base;
  test('40b. a burst of create/remove events -> ONE debounced tab_list push', () =>
    beforeDebounce === 0 && afterBurst === 1);

  base = tabListPushes(client);
  tabs.onReplaced.fire(5, 4);
  await sleep(400);
  test('40c. onReplaced pushes the tab list', () => tabListPushes(client) - base === 1);

  base = tabListPushes(client);
  tabs.onUpdated.fire(1, { url: 'https://example.org' }, {});
  await sleep(400);
  const afterUrl = tabListPushes(client) - base;
  tabs.onUpdated.fire(1, { title: 'New title' }, {});
  await sleep(400);
  const afterTitle = tabListPushes(client) - base;
  test('40d. onUpdated url / title change pushes the tab list', () => afterUrl === 1 && afterTitle === 2);

  base = tabListPushes(client);
  tabs.onUpdated.fire(1, { status: 'loading' }, {});
  tabs.onUpdated.fire(1, { favIconUrl: 'https://example.org/f.ico' }, {});
  tabs.onUpdated.fire(1, { audible: true }, {});
  await sleep(400);
  test('40e. other onUpdated changes (status, favicon, audible) push nothing', () => tabListPushes(client) - base === 0);

  env.State.setConnected(false);
  base = tabListPushes(client);
  tabs.onCreated.fire({ id: 6 });
  await sleep(400);
  test('40f. no push while not connected', () => tabListPushes(client) - base === 0);
  env.ConnectionManager.disconnect();
}

// 41. A throwing watch() must not cost background init its other listeners.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  const listeners = { message: 0, alarm: 0, startup: 0 };
  env.chrome.runtime.onMessage = { addListener: () => { listeners.message++; } };
  env.chrome.runtime.onStartup = { addListener: () => { listeners.startup++; } };
  env.chrome.runtime.onInstalled = { addListener: () => {} };
  env.chrome.alarms.onAlarm = { addListener: () => { listeners.alarm++; } };
  env.TabList.watch = () => { throw new Error('tabs API unavailable'); };
  let threw = null;
  try { bootBackground(env); } catch (e) { threw = e; }
  test('41. background boots and registers its listeners even when TabList.watch() throws', () =>
    !threw && listeners.message >= 1 && listeners.alarm === 1 && listeners.startup === 1);
}

// 42. Reconnect with capped exponential backoff after every candidate failed.
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.RECONNECT_BASE_DELAY = 40;
  env.Config.RECONNECT_MAX_DELAY = 160;
  env.WebSocket = RefusedWebSocket;
  RefusedWebSocket.created = [];
  env.Config.saveServerUrl('ws://relay', () => {});
  let callbackResult = null;
  env.ConnectionManager.connect({}, (r) => { callbackResult = r; });
  await sleep(20);
  test('42a. all candidates failed -> a reconnect is scheduled (not given up)', () =>
    callbackResult && callbackResult.success === false && !!env.State.getReconnectTimer() &&
    /retrying in/.test(String(env.State.getLastError())));
  await sleep(900);
  // A round starts with the first candidate URL (then tries any fallback).
  const firstUrl = RefusedWebSocket.created[0] && RefusedWebSocket.created[0].url;
  const rounds = RefusedWebSocket.created.filter((c) => c.url === firstUrl).map((c) => c.at);
  const gaps = rounds.slice(1).map((t, i) => t - rounds[i]);
  test('42b. retries keep coming with growing delays, capped at the maximum (' + gaps.join(',') + 'ms)', () =>
    gaps.length >= 4 && gaps[1] > gaps[0] && gaps[2] > gaps[1] &&
    gaps.every((g) => g < 160 + 60) && gaps[gaps.length - 1] >= 140);

  // navigator comes back: the next retry connects; acceptance resets the backoff.
  env.WebSocket = FakeWebSocket;
  await sleep(250);
  const ws = env.State.getWs();
  const hello = ws && ws._sent && ws._sent.find((m) => m.type === 'navigator-hello');
  test('42c. once navigator is back, the scheduled retry reconnects and says hello', () => !!hello);
  const [server] = wireRelay(env);
  server.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-back' }));
  await sleep(30);
  env.WebSocket = RefusedWebSocket;
  RefusedWebSocket.created = [];
  const t0 = Date.now();
  env.State.getWs().close(1006, 'navigator restarted');
  await sleep(300);
  const firstRetry = RefusedWebSocket.created[0];
  test('42d. after a successful connect the backoff starts again from the base delay', () =>
    env.State.isConnected() === false && !!firstRetry && firstRetry.at - t0 < 40 + 30);
  env.ConnectionManager.disconnect();
}

// 43. Disconnect during backoff stops the retries.
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.RECONNECT_BASE_DELAY = 40;
  env.WebSocket = RefusedWebSocket;
  RefusedWebSocket.created = [];
  env.Config.saveServerUrl('ws://relay', () => {});
  env.ConnectionManager.connect();
  await sleep(20);
  env.ConnectionManager.disconnect();
  const after = RefusedWebSocket.created.length;
  await sleep(300);
  test('43. an explicit disconnect during backoff cancels the retries', () =>
    RefusedWebSocket.created.length === after && !env.State.getReconnectTimer() && env.ConnectionManager.isIdle() === false);
}

// 44. Transient handshake closes reconnect.
for (const [code, label] of [[4007, 'hello timeout'], [4008, 'protocol error']]) {
  const env = buildEnv();
  loadExtension(env);
  const { client } = await connectedRelay(env);
  client.onclose({ code, reason: label });
  await sleep(10);
  test(`44. close ${code} (${label}) schedules a reconnect instead of stopping`, () =>
    !!env.State.getReconnectTimer() && !env.State.isPairing());
  env.ConnectionManager.disconnect();
}

// 45. SUPERSEDED stops and disables auto-connect.
{
  const env = buildEnv();
  loadExtension(env);
  const { client } = await connectedRelay(env);
  await new Promise((res) => env.Config.setAutoConnect(true, res));
  client.onclose({ code: 4009, reason: 'replaced by a newer connection' });
  await sleep(20);
  const auto = await new Promise((res) => env.Config.getAutoConnect(res));
  test('45. SUPERSEDED (4009): no reconnect, auto-connect off, token kept, explained', () =>
    !env.State.getReconnectTimer() && auto === false && env.State.getSessionToken() === 'tok-live' &&
    /took over/.test(String(env.State.getLastError())));
}

// 46. Server ping -> pong.
{
  const env = buildEnv();
  loadExtension(env);
  const { server, client } = await connectedRelay(env);
  server.send(JSON.stringify({ type: 'ping' }));
  await sleep(30);
  test('46. the server\'s ping is answered with a pong', () => client._sent.some((m) => m.type === 'pong'));
  env.ConnectionManager.disconnect();
}

// 47. Half-dead socket detection.
{
  const env = buildEnv();
  loadExtension(env);
  env.Config.LIVENESS_TIMEOUT = 60;
  const { server, client } = await connectedRelay(env);
  env.ConnectionManager.keepalive();
  const pingedWhileFresh = client._sent.some((m) => m.type === 'ping');
  // Inbound traffic keeps it alive...
  await sleep(40);
  server.send(JSON.stringify({ type: 'pong' }));
  await sleep(40);
  env.ConnectionManager.keepalive();
  const aliveAfterTraffic = env.State.getWs() === client && env.State.isConnected();
  // ...silence past the timeout does not.
  await sleep(90);
  env.ConnectionManager.keepalive();
  test('47a. keepalive pings a live socket and keeps it while traffic flows', () => pingedWhileFresh && aliveAfterTraffic);
  test('47b. a silent socket is abandoned and a reconnect scheduled', () =>
    env.State.getWs() !== client && !env.State.isConnected() && !!env.State.getReconnectTimer());
  env.ConnectionManager.disconnect();
}

// 48. Keepalive alarm re-dials an idle paired browser.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  await new Promise((res) => env.Config.saveServerUrl('ws://relay', res));
  await new Promise((res) => env.Config.saveSessionToken('tok-paired', res));
  await new Promise((res) => env.Config.setAutoConnect(true, res));
  const alarms = [];
  env.chrome.alarms.onAlarm = { addListener: (fn) => alarms.push(fn) };
  bootBackground(env);
  await sleep(40);
  // The socket dropped and its reconnect timer died with the worker.
  const dropped = env.State.getWs();
  env.State.setWs(null);
  env.State.clearReconnectTimer();
  env.State.setConnecting(false);
  env.State.setConnected(false);
  test('48a. a dropped socket with no timer left is idle', () => env.ConnectionManager.isIdle());
  alarms.forEach((fn) => fn({ name: 'keepalive' }));
  await sleep(40);
  const ws = env.State.getWs();
  test('48b. the keepalive alarm auto-connects it again', () =>
    !!ws && ws !== dropped && ws._sent.some((m) => m.type === 'navigator-hello' && m.sessionToken === 'tok-paired'));

  env.ConnectionManager.disconnect();
}
{
  // After an explicit disconnect (auto-connect off) a restarted worker's alarm
  // must not dial on its own.
  const env = buildEnv();
  loadExtension(env, { background: false });
  await new Promise((res) => env.Config.saveServerUrl('ws://relay', res));
  await new Promise((res) => env.Config.saveSessionToken('tok-paired', res));
  await new Promise((res) => env.Config.setAutoConnect(false, res));
  const alarms = [];
  env.chrome.alarms.onAlarm = { addListener: (fn) => alarms.push(fn) };
  bootBackground(env);
  await sleep(40);
  alarms.forEach((fn) => fn({ name: 'keepalive' }));
  await sleep(40);
  test('48c. with auto-connect off the alarm leaves it disconnected', () =>
    env.ConnectionManager.isIdle() && env.State.getWs() === null);
}

// ---------------------------------------------------------------- plan 87 regressions
//
// 60. background.js wiring (restored after commit 13802c7 dropped it)
// 61. stale / unknown sessionId -> -32001, never the current tab
// 62. BiDi drop resets currentTabId and tells the relay (tab_detached)
// 63. input.performActions is valid BiDi (ids, origin, ints, key code points)
// 64. Input.insertText passes text as an argument (callFunction)
// 65. BidiClient: one in-flight connect, per-socket guards and pending
// 66. session tokens bound to the server + legacy migration (no re-PIN)
// 67. candidate URLs never downgrade; bare host tries wss first
// 68. contextDestroyed removes sessions and sends tab_detached
// 69. tabs.onCreated pairs only while one of our creates is in flight

/** Send a relay-side CDP command and return the extension's reply. */
async function cdp(env, client, msg, wait = 80) {
  await env.routeCDPCommand(msg);
  await sleep(wait);
  return relayReply(client, msg.id);
}

// 60. The real background.js wires BiDi events, tab pairing, badge + popup.
{
  const [client, env, bidiServer] = await bootBidiEnv();
  await sleep(60);
  const chrome = env.chrome;
  test('60a. background.js registered tabs.onCreated pairing (+ TabList watch)', () =>
    chrome.tabs.onCreated.listeners.length === 2);

  // A BiDi event over the wire reaches navigator only through background.js's
  // BidiClient.setListener -> Mapper wiring (the harness no longer wires it).
  const sess = await env.CDPSessionManager.attachToTarget('ctx-1');
  bidiServer.send(JSON.stringify({ type: 'event', method: 'browsingContext.load', params: { context: 'ctx-1', navigation: 'n1', url: 'https://x.test' } }));
  await sleep(40);
  test('60b. a BiDi load event reaches navigator as a session-scoped cdp_event', () =>
    client._sent.some(m => m.type === 'cdp_event' && m.method === 'Page.loadEventFired' && m.sessionId === sess.sessionId));

  // createTarget + the tab Firefox opens for it -> paired and hidden.
  const hidden = [];
  chrome.tabs.hide = (...args) => { if (args.length > 1) throw new Error('Incorrect argument types for tabs.hide.'); hidden.push(args[0]); return Promise.resolve([]); };
  const created = env.routeCDPCommand({ id: 601, method: 'Target.createTarget', params: { url: 'about:blank' }, sessionId: null });
  await sleep(1); // the create is on the wire; Firefox's tab shows up before the reply
  chrome.tabs.onCreated.fire({ id: 77, url: 'about:blank', windowId: 1 });
  const res = await created;
  await sleep(20);
  const ctx = res && res.result && res.result.targetId;
  test('60c. tabs.onCreated pairs the created context with its tab and hides it', () =>
    !!ctx && env.CDPSessionManager.tabIdForContext(ctx) === 77 && hidden.length === 1);

  // Connection state -> badge + popup broadcast.
  chrome._badges.length = 0; chrome._broadcasts.length = 0;
  const server = client.other;
  server.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-60' }));
  await sleep(30);
  test('60d. ConnectionManager listener updates the badge and pushes to the popup', () =>
    chrome._badges.includes('ON') && chrome._broadcasts.some(m => m.type === 'stateUpdate'));

  chrome._broadcasts.length = 0;
  env.BidiClient.getSocket().close(1006, 'gone');
  await sleep(10);
  test('60e. BiDi status changes reach the popup', () =>
    chrome._broadcasts.some(m => m.type === 'bidi-status-changed'));
}

// 61. Unknown / stale sessionId -> -32001; no BiDi command; never the current tab.
{
  const [client, env] = await bootBidiEnv();
  await sleep(60);
  const sess = await env.CDPSessionManager.attachToTarget('tab-1'); // sets currentTabId
  await sleep(20);
  const before = bidiCommands(env.BidiClient.getSocket(), 'script.evaluate').length;
  const reply = await cdp(env, client, { id: 611, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: 'STALE-SESSION' });
  const after = bidiCommands(env.BidiClient.getSocket(), 'script.evaluate').length;
  test('61a. unknown sessionId -> {code:-32001, "Session with given id not found"}', () =>
    !!reply && reply.error && reply.error.code === -32001 &&
    reply.error.message === 'Session with given id not found' && reply.sessionId === 'STALE-SESSION');
  test('61b. ...and nothing was sent to the current tab', () =>
    before === after && env.State.getCurrentTabId() === 1 && !!sess.sessionId);
  await env.CDPSessionManager.detach(sess.sessionId);
  const detached = await cdp(env, client, { id: 612, method: 'Page.navigate', params: { url: 'https://x.test' }, sessionId: sess.sessionId });
  test('61c. a detached session id is stale too', () => detached && detached.error && detached.error.code === -32001);
}

// 62. BiDi drop: sessions die, currentTabId resets, relay hears tab_detached.
{
  const [client, env] = await bootBidiEnv();
  await sleep(60);
  const sess = await env.CDPSessionManager.attachToTarget('tab-1');
  await sleep(20);
  env.BidiClient.getSocket().close(1006, 'firefox quit');
  await sleep(10);
  test('62a. a BiDi drop clears State.currentTabId', () => env.State.getCurrentTabId() === null);
  test('62b. the relay is told the attached tab detached', () =>
    client._sent.some(m => m.type === 'tab_detached' && m.tabId === 1 && m.reason === 'bidi_disconnected'));
  // BiDi comes back (lazily, on the next command); the old session id stays dead.
  const reply = await cdp(env, client, { id: 621, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: sess.sessionId }, 120);
  test('62c. the pre-drop session id is answered -32001 after reconnect', () =>
    reply && reply.error && reply.error.code === -32001);
}

// 63. input.performActions shapes.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  const M = env.Mapper;
  const mouse = M.translateCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10.6, y: 20.2, button: 'right', clickCount: 1 }, 'ctx-m');
  const src = mouse.params.actions[0];
  const mv = src.actions[0], dn = src.actions[1];
  test('63a. mouse: context set, string source id, origin "viewport", integer coords, right=2', () =>
    mouse.params.context === 'ctx-m' && typeof src.id === 'string' && src.type === 'pointer' &&
    mv.origin === 'viewport' && mv.x === 11 && mv.y === 20 && dn.type === 'pointerDown' && dn.button === 2 &&
    !('clickCount' in dn));
  const back = M.translateCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1, y: 1, button: 'back' }, 'c');
  test('63b. mouse back button -> 3', () => back.params.actions[0].actions[1].button === 3);
  const wheel = M.translateCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 5.5, y: 6, deltaX: 0, deltaY: 120.4 }, 'c');
  const sc = wheel.params.actions[0];
  test('63c. mouseWheel -> wheel source scroll with integer deltas', () =>
    sc.type === 'wheel' && typeof sc.id === 'string' && sc.actions[0].type === 'scroll' &&
    sc.actions[0].deltaY === 120 && sc.actions[0].x === 6 && sc.actions[0].origin === 'viewport');

  const key = (p) => M.translateCommand('Input.dispatchKeyEvent', p, 'ctx-k').params;
  const enter = key({ type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r' });
  const ks = enter.actions[0];
  test('63d. key source id is a string distinct from the pointer and wheel ids; context set', () =>
    ks.type === 'key' && typeof ks.id === 'string' && ks.id !== src.id && ks.id !== sc.id && enter.context === 'ctx-k');
  test('63e. Enter (text "\\r") -> U+E007, not the text', () => ks.actions[0].type === 'keyDown' && ks.actions[0].value === '');
  const named = [['Backspace', ''], ['Tab', ''], ['Escape', ''], ['ArrowDown', ''],
    ['ArrowLeft', ''], ['Delete', ''], ['Home', ''], ['End', ''], ['PageUp', ''],
    ['PageDown', ''], ['F1', ''], ['F12', ''], ['Shift', ''], ['Control', ''],
    ['Alt', ''], ['Meta', '']];
  const bad = named.filter(([k, v]) => key({ type: 'rawKeyDown', key: k }).actions[0].actions[0].value !== v);
  test('63f. named keys map to WebDriver code points (' + (bad.map(b => b[0]).join(',') || 'all ok') + ')', () => bad.length === 0);
  test('63g. ShiftRight (by code) -> U+E050', () =>
    key({ type: 'keyDown', key: 'Shift', code: 'ShiftRight' }).actions[0].actions[0].value === '');
  const a = key({ type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' }).actions[0].actions;
  const A = key({ type: 'keyDown', key: 'A', code: 'KeyA', text: 'A' }).actions[0].actions;
  test('63h. printable keys use their text; no `code` field leaks into the action', () =>
    a.length === 1 && a[0].value === 'a' && A[0].value === 'A' && !('code' in a[0]));
  const up = key({ type: 'keyUp', key: 'Enter', code: 'Enter' }).actions[0].actions;
  const upA = key({ type: 'keyUp', key: 'a', code: 'KeyA' }).actions[0].actions;
  test('63i. keyUp (no text) lifts by key name', () =>
    up.length === 1 && up[0].type === 'keyUp' && up[0].value === '' && upA[0].value === 'a');
  const multi = key({ type: 'keyDown', key: 'Unidentified', text: 'ñé' });
  const emoji = key({ type: 'keyDown', key: '😀', text: '😀' }).actions[0].actions;
  test('63j. Unidentified key with text types each code point; astral chars stay whole', () =>
    multi.actions[0].actions[0].value === '' && emoji.length === 1 && emoji[0].value === '😀');
  const unknown = key({ type: 'rawKeyDown', key: 'AudioVolumeUp' }).actions[0].actions;
  test('63k. an unmappable key becomes a pause, never an invalid multi-char value', () =>
    unknown.length === 1 && unknown[0].type === 'pause');
  const chr = key({ type: 'char', text: 'xy' }).actions[0].actions;
  test('63l. char types its text', () => chr.map(x => x.type + x.value).join() === 'keyDownx,keyUpx,keyDowny,keyUpy');
}

// 64. Input.insertText -> script.callFunction with the text as an argument.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  const nasty = "it's \\ a \"test\"\r\nline sep ${x} `t` </script>";
  const t = env.Mapper.translateCommand('Input.insertText', { text: nasty }, 'ctx-i');
  test('64a. insertText uses script.callFunction with a string argument (no source splicing)', () =>
    t.method === 'script.callFunction' && t.params.target.context === 'ctx-i' &&
    t.params.arguments.length === 1 && t.params.arguments[0].type === 'string' &&
    t.params.arguments[0].value === nasty && t.params.functionDeclaration.indexOf('test') === -1);
  test('64b. CDP result is an empty object', () =>
    JSON.stringify(env.Mapper.transformCommandResult('Input.insertText', { type: 'success', result: { type: 'string', value: 'inserted' } })) === '{}');

  // Run the injected function against a tiny fake DOM.
  const run = (active, execOk) => {
    class HTMLInputElement {} class HTMLTextAreaElement {}
    const dom = {
      HTMLInputElement, HTMLTextAreaElement,
      InputEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o); } },
      document: { activeElement: null, execCommand: () => execOk },
      window: { getSelection: () => null }
    };
    const el = active === 'input' ? Object.assign(new HTMLInputElement(), {
      value: 'ab', selectionStart: 1, selectionEnd: 1, events: [],
      setRangeText(txt, s0, e0) { this.value = this.value.slice(0, s0) + txt + this.value.slice(e0); },
      dispatchEvent(e) { this.events.push(e.type); }
    }) : { isContentEditable: false, textContent: 'PAGE', dispatchEvent() {} };
    dom.document.activeElement = el;
    const fn = vm.runInNewContext('(' + env.Mapper.INSERT_TEXT_FUNCTION + ')', dom);
    return { out: fn(nasty), el };
  };
  const field = run('input', false);
  const body = run('body', true);
  test('64c. fallback inserts the exact text at the caret and fires input', () =>
    field.out === 'inserted' && field.el.value === 'a' + nasty + 'b' && field.el.events.includes('input'));
  test('64d. a non-editable focus is left untouched (used to overwrite its textContent)', () =>
    body.out === 'not-editable' && body.el.textContent === 'PAGE');
}

// 65. BidiClient lifecycle: shared connect, per-socket identity + pending.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  FakeWebSocket.created.length = 0;
  const p1 = env.BidiClient.send('browsingContext.getTree', {});
  const p2 = env.BidiClient.send('browsingContext.getTree', {});
  const p3 = env.BidiClient.send('browsingContext.getTree', {});
  const results = await Promise.allSettled([p1, p2, p3]);
  const bidiSockets = FakeWebSocket.created.filter(w => FakeWebSocket.isBidiUrl(w.url));
  test('65a. concurrent sends while disconnected open ONE socket and all succeed', () =>
    bidiSockets.length === 1 && results.every(r => r.status === 'fulfilled' && r.value.contexts));

  {
    // Replace a still-opening socket (popup "Connect BiDi" with another URL),
    // then let the old socket's close arrive late: the new session survives.
    const e = buildEnv();
    loadExtension(e, { background: false });
    e.BidiClient.connect('ws://127.0.0.1:9222/session');
    const oldWs = e.BidiClient.getSocket();
    const oldOnclose = oldWs.onclose;
    oldWs.onclose = null; // hold its close back
    let connected = null;
    e.BidiClient.connect('ws://127.0.0.1:9333/session', (r) => { connected = r; });
    await sleep(40);
    const newWs = e.BidiClient.getSocket();
    const newSession = e.BidiClient.getSessionId();
    e.CDPSessionManager.addContextMapping('ctx-keep', 5);
    // An in-flight request on the NEW socket that the old close must not reject.
    newWs.other.onmessage = () => {}; // server stops answering
    let pendingRejected = false;
    const inflight = e.BidiClient.send('script.evaluate', {}, 300).catch(() => { pendingRejected = true; });
    await sleep(10);
    oldOnclose.call(oldWs, { code: 1006, reason: 'late' });
    await sleep(20);
    test('65b. a replaced socket\'s late close keeps the new session, its maps and its pending', () =>
      !!connected && connected.success && newWs !== oldWs && !!newSession && e.BidiClient.getSessionId() === newSession &&
      e.BidiClient.isConnected() && e.CDPSessionManager.tabIdForContext('ctx-keep') === 5 && !pendingRejected);
    newWs.close(1000, 'bye');
    await inflight;
    test('65c. the live socket\'s own close rejects its pending requests', () => pendingRejected && !e.BidiClient.isConnected());
  }

  // BiDi spec error shape: { type:'error', error:'<code>', message }.
  const env2 = buildEnv();
  loadExtension(env2);
  await sleep(40);
  const ws2 = env2.BidiClient.getSocket();
  const server2 = ws2.other;
  server2.onmessage = (e) => {
    const m = JSON.parse(e.data);
    setTimeout(() => server2.send(JSON.stringify({ type: 'error', id: m.id, error: 'no such frame', message: 'Browsing context ctx-x not found' })), 2);
  };
  const err = await env2.BidiClient.send('browsingContext.activate', { context: 'ctx-x' }).catch(e => e);
  test('65d. spec-shaped BiDi errors keep their message', () => err && /ctx-x not found/.test(err.message));
}

// 66. Session tokens are bound to their server; legacy installs migrate.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  const K = env.Config.serverKey;
  test('66a. serverKey: scheme-insensitive lowercase host:port identity', () =>
    K('WSS://Relay.Example:1994/relay') === 'relay.example:1994' && K('ws://relay.example:1994') === 'relay.example:1994' &&
    K('http://relay.example:1994/') === 'relay.example:1994' && K('10.69.1.164') === '10.69.1.164:1994' &&
    K('ws://relay') === 'relay:80' && K('wss://relay') === 'relay:443' && K('[::1]:1994') === '[::1]:1994' && K('') === '');

  // A pre-plan-87 install: one legacy token + a saved URL. Booting migrates it
  // under that server and the reconnect presents it — no new PIN.
  const legacy = buildEnv();
  legacy.chrome._storage.set('serverUrl', '10.69.1.164:1994');
  legacy.chrome._storage.set('sessionToken', 'tok-legacy');
  legacy.chrome._storage.set('autoConnect', true);
  loadExtension(legacy);
  await sleep(40);
  const map = legacy.chrome._storage.get('sessionTokens');
  const hello = legacy.State.getWs() && legacy.State.getWs()._sent.find(m => m.type === 'navigator-hello');
  test('66b. legacy sessionToken migrates under the saved server and auto-reconnects with it', () =>
    map && map['10.69.1.164:1994'] === 'tok-legacy' && !legacy.chrome._storage.has('sessionToken') &&
    !!hello && hello.sessionToken === 'tok-legacy');

  // Pair with server A, then point the browser at server B: B never sees A's token.
  const [serverA, clientA, e3] = await startRelay();
  serverA.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-A' }));
  await sleep(30);
  await new Promise(res => e3.Config.saveServerUrl('ws://other-server:1994', res));
  e3.ConnectionManager.connect();
  await sleep(30);
  const helloB = e3.State.getWs()._sent.find(m => m.type === 'navigator-hello');
  test('66c. the token is only sent to the server that issued it', () =>
    !!helloB && !('sessionToken' in helloB) && e3.chrome._storage.get('sessionTokens')['relay:80'] === 'tok-A');
  const [serverB] = wireRelay(e3);
  serverB.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-B' }));
  await sleep(30);
  e3.State.getWs().onclose({ code: 4001, reason: 'bad token' });
  await sleep(20);
  const after = e3.chrome._storage.get('sessionTokens');
  test('66d. 4001 clears only that server\'s token', () =>
    after['relay:80'] === 'tok-A' && !after['other-server:1994']);
  e3.ConnectionManager.disconnect();

  // The popup's paired flag reflects the token of the server it shows.
  const q = (msg) => new Promise(res => { e3.chrome.runtime.onMessage.fire(msg, {}, res); });
  const snapB = await q({ type: 'popup-query' });
  await new Promise(res => e3.Config.saveServerUrl('ws://relay', res));
  e3.State.getState().serverUrl = '';
  const snapA = await q({ type: 'popup-query' });
  test('66e. popup paired = holds a token for the shown server', () =>
    snapB && snapB.paired === false && snapA && snapA.paired === true);
}

// 67. Candidate URLs.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  const C = (raw, secure) => env.ConnectionManager.buildCandidateUrls(raw, secure).join(' ');
  test('67a. wss:// and https:// are dialed as-is, never downgraded to ws://', () =>
    C('wss://h:1994/relay') === 'wss://h:1994/relay' && C('https://h:1994') === 'wss://h:1994/relay');
  test('67b. a bare host tries wss first, then ws (default port 1994)', () =>
    C('10.0.0.5') === 'wss://10.0.0.5:1994/relay ws://10.0.0.5:1994/relay' &&
    C('10.0.0.5:2000') === 'wss://10.0.0.5:2000/relay ws://10.0.0.5:2000/relay');
  test('67c. a bare host once reached over wss never falls back to ws', () =>
    C('10.0.0.5', true) === 'wss://10.0.0.5:1994/relay');
  test('67d. explicit ws:// / http:// may still try wss; path check ignores the host name', () =>
    C('ws://h:1994') === 'ws://h:1994/relay wss://h:1994/relay' &&
    C('http://relay.example.com:1994') === 'ws://relay.example.com:1994/relay wss://relay.example.com:1994/relay' &&
    C('ws://h:1994/relay') === 'ws://h:1994/relay wss://h:1994/relay');

  // Authenticating over wss marks the server secure.
  const [server, client, e2] = await startRelay();
  await new Promise(res => e2.Config.saveServerUrl('10.0.0.9', res));
  e2.ConnectionManager.connect();
  await sleep(30);
  const [srv] = wireRelay(e2);
  const dialed = e2.State.getWs().url;
  srv.send(JSON.stringify({ type: 'connected', sessionToken: 'tok-s' }));
  await sleep(30);
  test('67e. a bare host dials wss first and, once authenticated, is remembered secure', () =>
    dialed === 'wss://10.0.0.9:1994/relay' && (e2.chrome._storage.get('secureServers') || {})['10.0.0.9:1994'] === true);
  e2.ConnectionManager.disconnect();
}

// 68. contextDestroyed removes sessions + mapping and sends tab_detached.
{
  const [client, env, bidiServer] = await bootBidiEnv();
  await sleep(60);
  const sess = await env.CDPSessionManager.attachToTarget('tab-1');
  const other = await env.CDPSessionManager.attachToTarget('ctx-unpaired-a');
  const other2 = await env.CDPSessionManager.attachToTarget('ctx-unpaired-b');
  const ctx = sess.contextId;
  bidiServer.send(JSON.stringify({ type: 'event', method: 'browsingContext.contextDestroyed', params: { context: ctx } }));
  await sleep(40);
  test('68a. the destroyed context\'s session and tab mapping are gone', () =>
    !env.CDPSessionManager.findBySession(sess.sessionId) && env.CDPSessionManager.contextIdForTab(1) === null &&
    env.State.getCurrentTabId() !== 1);
  test('68b. the relay gets tab_detached for the tab (Chrome message shape)', () =>
    client._sent.some(m => m.type === 'tab_detached' && m.tabId === 1 && m.reason === 'target_closed'));
  const reply = await cdp(env, client, { id: 681, method: 'Runtime.evaluate', params: { expression: '1' }, sessionId: sess.sessionId });
  test('68c. commands on the dead session get -32001', () => reply && reply.error && reply.error.code === -32001);
  // Closing one unpaired target must not drop every other unpaired session.
  await env.routeCDPCommand({ id: 682, method: 'Target.closeTarget', params: { targetId: 'ctx-unpaired-a' }, sessionId: null });
  await sleep(40);
  test('68d. closeTarget on an unpaired target keeps the other unpaired sessions', () =>
    !env.CDPSessionManager.findBySession(other.sessionId) && !!env.CDPSessionManager.findBySession(other2.sessionId));
}

// 69. FIFO pairing only for our own creates.
{
  const env = buildEnv();
  loadExtension(env);
  await sleep(40);
  const SM = env.CDPSessionManager;
  // The user opens a tab by hand; nothing of ours is in flight.
  env.chrome.tabs.onCreated.fire({ id: 55, url: 'about:newtab' });
  SM.beginCreate();
  SM.noteContextCreated('ctx-ours');
  SM.endCreate();
  env.chrome.tabs.onCreated.fire({ id: 56, url: 'about:blank' });
  test('69a. a hand-opened tab is never paired with the next created context', () =>
    SM.tabIdForContext('ctx-ours') === 56 && SM.contextIdForTab(55) === null);
  // Tab first, reply second (the other arrival order) still pairs.
  SM.beginCreate();
  env.chrome.tabs.onCreated.fire({ id: 57, url: 'about:blank' });
  SM.noteContextCreated('ctx-ours-2');
  SM.endCreate();
  test('69b. tab-before-reply ordering pairs too', () => SM.tabIdForContext('ctx-ours-2') === 57);
}

// 70. Browser.close never closes the user's window; only agent-created contexts.
{
  const [client, env] = await bootBidiEnv();
  await sleep(60);
  let removedWindows = 0;
  env.chrome.windows.remove = (id, cb) => { removedWindows++; cb && cb(); };
  const refused = await cdp(env, client, { id: 701, method: 'Browser.close', params: {}, sessionId: null });
  test('70a. with nothing agent-created, Browser.close refuses and closes no window', () =>
    refused && refused.error && /refused/.test(refused.error.message) && removedWindows === 0);
  const made = await env.routeCDPCommand({ id: 702, method: 'Target.createTarget', params: { url: 'about:blank' }, sessionId: null });
  await sleep(30);
  const ctx = made.result.targetId;
  const closed = await cdp(env, client, { id: 703, method: 'Browser.close', params: {}, sessionId: null }, 60);
  const closes = bidiCommands(env.BidiClient.getSocket(), 'browsingContext.close');
  test('70b. Browser.close closes only the created context, never a window', () =>
    closed && closed.result && !closed.error && closes.length === 1 && closes[0].params.context === ctx &&
    removedWindows === 0 && env.CDPSessionManager.getCreatedContexts().length === 0);
}

// 71. Window context ids are unique even when created in the same millisecond.
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  env.Config.setOpenInWindow(true, () => {});
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const r = await env.routeCDPCommand({ id: 710 + i, method: 'Target.createBrowserContext', params: {}, sessionId: null });
    ids.push(r.result.browserContextId);
  }
  test('71. createBrowserContext ids never collide', () => new Set(ids).size === 5 && ids.every(i => /^window-/.test(i)));
}

// 72. tabs.hide/show are promise-only in Firefox; isolation must call them that
// way and must never throw into Target.createTarget (found on a real Firefox 158).
{
  const env = buildEnv();
  loadExtension(env, { background: false });
  let threw = null;
  try { env.TabIsolation.isolate(42); env.TabIsolation.unisolate(42); } catch (e) { threw = e; }
  env.chrome.tabs.hide = () => Promise.reject(new Error('tab is not hideable'));
  try { env.TabIsolation.isolate(43); } catch (e) { threw = threw || e; }
  await sleep(10);
  test('72. TabIsolation uses the promise form and swallows hide/show failures', () => threw === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);