// Fixture pages for testing the relay extensions in the dev browsers.
// Served on the host (the dev browsers run on the host too):
//   node testing/dev-browsers/fixture-server.mjs [port=8790]
// Pages:
//   /form     inputs, textarea, contenteditable, button, keyboard log, console + fetch on load
//   /page/N   simple numbered pages that link to each other (history tests)
//   /slow     responds after 8 s;  /api       small JSON (network log target)
//   /tall     a long page (scrolling, full-page screenshots)
import { createServer } from "node:http";

const port = Number(process.argv[2] || 8790);

const FORM = `<!doctype html><html><head><meta charset="utf-8"><title>Fixture form</title>
<style>body{font:16px sans-serif;margin:24px} #out{white-space:pre;background:#eee;padding:8px;min-height:60px}
#ce{border:1px solid #888;min-height:40px;padding:4px} button{padding:8px 16px}</style></head><body>
<h1 id="title">Fixture form</h1>
<p><label>Name <input id="name" autocomplete="off"></label></p>
<p><label>Notes <textarea id="notes" rows="3" cols="40"></textarea></label></p>
<div id="ce" contenteditable="true"></div>
<p><button id="btn" onclick="clicks++;document.getElementById('count').textContent=clicks">Click me</button>
<span id="count">0</span> · <button id="dbl" ondblclick="this.textContent='double-clicked'">Double-click me</button></p>
<p><a id="next" href="/page/1">to page 1</a></p>
<div id="out"></div>
<script>
var clicks = 0, keys = [];
document.addEventListener('keydown', e => { keys.push((e.ctrlKey?'Ctrl+':'')+(e.shiftKey?'Shift+':'')+(e.altKey?'Alt+':'')+e.key); document.getElementById('out').textContent = keys.join(' '); });
console.log('fixture form loaded');
console.warn('fixture warning');
fetch('/api?from=form').then(r => r.json()).then(j => console.log('api says', j.ok));
</script></body></html>`;

const page = (n) => `<!doctype html><html><head><title>Page ${n}</title></head><body>
<h1>Page ${n}</h1><a id="next" href="/page/${n + 1}">next</a> <a href="/form">form</a></body></html>`;

const TALL = `<!doctype html><html><head><title>Tall page</title></head><body style="margin:0">
${Array.from({ length: 40 }, (_, i) => `<section id="s${i}" style="height:300px;background:hsl(${i * 9},60%,80%);font:32px sans-serif">Section ${i}</section>`).join("")}
</body></html>`;

createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, type, body) => { res.writeHead(code, { "content-type": type, "cache-control": "no-store" }); res.end(body); };
  if (url.pathname === "/" || url.pathname === "/form") return send(200, "text/html", FORM);
  if (url.pathname === "/api") return send(200, "application/json", JSON.stringify({ ok: true, from: url.searchParams.get("from") }));
  if (url.pathname === "/tall") return send(200, "text/html", TALL);
  if (url.pathname === "/slow") return setTimeout(() => send(200, "text/html", page(99)), 8000);
  const m = url.pathname.match(/^\/page\/(\d+)$/);
  if (m) return send(200, "text/html", page(Number(m[1])));
  send(404, "text/plain", "not found");
}).listen(port, "127.0.0.1", () => console.log(`fixtures on http://127.0.0.1:${port}/`));
