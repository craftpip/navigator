import { execSync } from "node:child_process";
const [mcp, browser] = process.argv.slice(2);
let id = 1;
async function call(name, args) {
  const t0 = Date.now();
  const res = await fetch(mcp, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: process.env.AUTH }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }) });
  let body = await res.text(); const m = body.match(/^data: (.*)$/m); if (m) body = m[1];
  const j = JSON.parse(body);
  const text = j.result?.content?.map((c) => c.text || "").join(" ") || j.error?.message || "";
  return `${name.padEnd(22)} ${j.result?.isError || j.error ? "ERR" : "ok "} ${String(Date.now() - t0).padStart(6)}ms ${text.replace(/\s+/g, " ").slice(0, 300)}`;
}
const sh = (c) => execSync(c).toString().trim();
const A = `p88r-${Date.now() % 1e5}`;
console.log(await call("Target.createTarget", { browser, targetId: A, url: "http://127.0.0.1:8788/ok/9" }));
await new Promise((r) => setTimeout(r, 1500));
const nav = call("Page.navigate", { targetId: A, url: "http://127.0.0.1:8788/slow" });
await new Promise((r) => setTimeout(r, 1500));
console.log("drop:", sh("docker exec navigator node /tmp/p88-pair.mjs drop"));
await new Promise((r) => setTimeout(r, 3000));
console.log("reconnect:", sh("docker exec navigator node /tmp/p88-pair.mjs reconnect"));
console.log(await nav);
await new Promise((r) => setTimeout(r, 3000));
console.log(await call("Runtime.evaluate", { targetId: A, expression: "[1+1, location.href]" }));
console.log(await call("Page.navigate", { targetId: A, url: "http://127.0.0.1:8788/ok/after" }));
console.log(await call("Target.closeTarget", { targetId: A }));
