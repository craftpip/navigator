// Run INSIDE the navigator container. Drives the extension service worker over
// browser CDP on :9223. Modes: connect <serverUrl> <name> | pin <pin> | status
import wsPkg from "/app/node_modules/ws/index.js";
const { WebSocket } = wsPkg;
const [mode, a, b] = process.argv.slice(2);
const ver = await (await fetch("http://127.0.0.1:9223/json/version")).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
let n = 1; const pend = new Map();
ws.on("message", (d) => { const m = JSON.parse(d); if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result); } });
await new Promise((r) => ws.on("open", r));
const send = (method, params = {}, sessionId) => new Promise((res, rej) => { const id = n++; pend.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); setTimeout(() => pend.has(id) && rej(new Error("timeout " + method)), 15000); });
const { targetInfos } = await send("Target.getTargets");
if (mode === "usernav") {
  // Navigate a real tab directly in the browser, outside navigator (like a user click).
  const tab = targetInfos.find((t) => t.targetId === a);
  if (!tab) { console.log("no such tab"); process.exit(1); }
  const { sessionId: ps } = await send("Target.attachToTarget", { targetId: a, flatten: true });
  await send("Page.navigate", { url: b }, ps);
  console.log("user navigated");
  process.exit(0);
}
const sw = targetInfos.find((t) => t.type === "service_worker" && t.url.startsWith("chrome-extension://"));
const { sessionId } = await send("Target.attachToTarget", { targetId: sw.targetId, flatten: true });
const ev = async (e) => { const r = await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true }, sessionId); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result?.value; };
const msg = (o) => ev(`new Promise(r => chrome.runtime.sendMessage(${JSON.stringify(o)}, x => r(JSON.stringify(x ?? null))))`);
if (mode === "connect") console.log(await ev(`new Promise(r => Config.saveServerUrl(${JSON.stringify(a)}, () => Config.saveBrowserName(${JSON.stringify(b)}, () => Config.setAutoConnect(true, () => { ConnectionManager.connect(); r("connecting"); }))))`));
else if (mode === "pin") console.log(await ev(`String(ConnectionManager.send({ type: "pin", pin: ${JSON.stringify(a)} }))`));
else if (mode === "drop") console.log(await ev(`(ConnectionManager.disconnect(), "dropped")`));
else if (mode === "reconnect") console.log(await ev(`(ConnectionManager.connect(), "reconnecting")`));
else console.log(await ev(`JSON.stringify({ connected: State.isConnected(), pinRequired: State.isPinRequired?.() })`));
process.exit(0);
