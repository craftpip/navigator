// Plan 88 live cases against a navigator MCP endpoint (stateless JSON-RPC).
// Usage: AUTH="Bearer …" node p88-cases.mjs http://localhost:1994/mcp http://10.69.1.131:8788 [browser]
const [mcp, site, browser = "chromium"] = process.argv.slice(2);
const AUTH = process.env.AUTH;
let id = 1;
async function call(name, args) {
  const t0 = Date.now();
  const res = await fetch(mcp, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: AUTH },
    body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } })
  });
  let body = await res.text();
  const m = body.match(/^data: (.*)$/m);
  if (m) body = m[1];
  const j = JSON.parse(body);
  const text = j.result?.content?.map((c) => c.text || "").join("\n") || j.error?.message || "";
  return { ms: Date.now() - t0, isError: Boolean(j.result?.isError || j.error), text };
}
const short = (r) => `${r.isError ? "ERR" : "ok "} ${String(r.ms).padStart(6)}ms  ${r.text.replace(/\s+/g, " ").slice(0, 260)}`;
const log = (label, r) => console.log(`${label.padEnd(44)} ${short(r)}`);
const evalOn = (t, e = "[1+1, location.href, document.title]") => call("Runtime.evaluate", { targetId: t, expression: e });
const killServer = (path) => fetch(`${site}${path}`).catch(() => {});

const A = `p88a-${Date.now() % 100000}`, B = `p88b-${Date.now() % 100000}`;
log("create A", await call("Target.createTarget", { browser, targetId: A, url: `${site}/ok/1` }));
log("create B", await call("Target.createTarget", { browser, targetId: B, url: `${site}/ok/b` }));
await new Promise((r) => setTimeout(r, 1500));

// case 2 + 11: slow navigate on A while B is used in parallel
const slow = call("Page.navigate", { targetId: A, url: `${site}/slow` });
await new Promise((r) => setTimeout(r, 1000));
log("11: eval B while A navigates /slow", await evalOn(B));
log("2: navigate A /slow", await slow);
log("2: eval A right after", await evalOn(A));

// case 3: never-finishing page
log("3: navigate A /hang", await call("Page.navigate", { targetId: A, url: `${site}/hang` }));
log("3: eval A after", await evalOn(A, "[document.readyState, location.href]"));
log("8: screenshot A mid-load", await call("web_page_screenshot", { targetId: A, quality: "low", fullPage: false }));

// case 5: two quick navigates
const n1 = call("Page.navigate", { targetId: A, url: `${site}/slow` });
await new Promise((r) => setTimeout(r, 300));
const n2 = call("Page.navigate", { targetId: A, url: `${site}/ok/second` });
log("5: navigate #1 (/slow)", await n1);
log("5: navigate #2 (/ok/second)", await n2);
log("5: eval A", await evalOn(A));

// case 6: runaway script, then next call
log("6: eval A busy loop 120s", await evalOn(A, "(() => { const t = Date.now(); while (Date.now() - t < 120000) {} return 'spun'; })()"));
log("6: eval A next", await evalOn(A));
log("6b: eval A never-settling promise", await evalOn(A, "new Promise(() => {})"));
log("6b: eval A next", await evalOn(A));

// case 10
log("10: getTargets", await call("Target.getTargets", { browser }));

log("close A", await call("Target.closeTarget", { targetId: A }));
log("close B", await call("Target.closeTarget", { targetId: B }));
