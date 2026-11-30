import { execSync } from "node:child_process";
const [mcp] = process.argv.slice(2);
let id = 1;
async function call(name, args) {
  const t0 = Date.now();
  const res = await fetch(mcp, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: process.env.AUTH }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }) });
  let body = await res.text(); const m = body.match(/^data: (.*)$/m); if (m) body = m[1];
  const j = JSON.parse(body);
  const text = j.result?.content?.map((c) => c.text || "").join(" ") || j.error?.message || "";
  console.log(`${name.padEnd(22)} ${j.result?.isError || j.error ? "ERR" : "ok "} ${String(Date.now() - t0).padStart(6)}ms ${text.replace(/\s+/g, " ").slice(0, 200)}`);
}
const T = `p88o-${Date.now() % 100000}`;
await call("Target.createTarget", { targetId: T, url: "http://127.0.0.1:8788/ok/1", browser: process.argv[3] || "chromium" });
await new Promise((r) => setTimeout(r, 800));
execSync("docker exec navigator pkill -f stuck-tab-serve[r]");
console.log("-- server down");
await call("Target.activateTarget", { targetId: T });
await call("Page.navigate", { targetId: T, url: "http://127.0.0.1:8788/ok/2" });
await call("Runtime.evaluate", { targetId: T, expression: "[1+1, location.href]" });
execSync("docker exec -d navigator node /tmp/stuck-tab-server.mjs 8788"); await new Promise((r) => setTimeout(r, 800));
console.log("-- server up");
await call("Runtime.evaluate", { targetId: T, expression: "[1+1, location.href]" });
await call("Page.navigate", { targetId: T, url: "http://127.0.0.1:8788/ok/3" });
await call("Target.getTargets", { browser: process.argv[3] || "chromium" });
await call("Target.closeTarget", { targetId: T });
