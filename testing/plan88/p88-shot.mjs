const [mcp, browser] = process.argv.slice(2);
let id = 1;
async function call(name, args) {
  const t0 = Date.now();
  const res = await fetch(mcp, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: process.env.AUTH }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }) });
  let body = await res.text(); const m = body.match(/^data: (.*)$/m); if (m) body = m[1];
  const j = JSON.parse(body);
  const text = j.result?.content?.map((c) => c.text || "").join(" ") || j.error?.message || "";
  console.log(`${name.padEnd(22)} ${j.result?.isError || j.error ? "ERR" : "ok "} ${String(Date.now() - t0).padStart(6)}ms ${text.replace(/\s+/g, " ").slice(0, 260)}`);
}
const A = `p88s-a-${Date.now() % 1e5}`, B = `p88s-b-${Date.now() % 1e5}`;
await call("Target.createTarget", { browser, targetId: A, url: "http://127.0.0.1:8788/ok/a" });
await call("Target.createTarget", { browser, targetId: B, url: "http://127.0.0.1:8788/ok/b" });
await new Promise((r) => setTimeout(r, 1500));
console.log("-- A is in the background");
await call("web_page_screenshot", { targetId: A, quality: "low", fullPage: false });
await call("Target.activateTarget", { targetId: A });
console.log("-- A activated");
await call("web_page_screenshot", { targetId: A, quality: "low", fullPage: false });
await call("Target.closeTarget", { targetId: A });
await call("Target.closeTarget", { targetId: B });
