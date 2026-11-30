// Test server for plan 88. Routes:
//  /ok/<n>   quick page, title "ok <n>"
//  /slow     answers after 90 s
//  /hang     sends head + body start, then never finishes
//  /pending  loads, but keeps one fetch pending forever (/never)
//  /never    never answers
import http from "node:http";
const port = Number(process.argv[2] || 8788);
const page = (t, extra = "") => `<!doctype html><title>${t}</title><h1>${t}</h1>${extra}`;
http.createServer((req, res) => {
  const u = req.url;
  console.log(new Date().toISOString(), req.method, u);
  if (u.startsWith("/ok")) { res.writeHead(200, { "content-type": "text/html" }); return res.end(page("ok " + u.slice(4))); }
  if (u === "/slow") { setTimeout(() => { res.writeHead(200, { "content-type": "text/html" }); res.end(page("slow done")); }, 90000); return; }
  if (u === "/hang") { res.writeHead(200, { "content-type": "text/html" }); res.write("<!doctype html><title>hang</title><h1>hang</h1>"); const t = setInterval(() => res.write(" "), 1000); req.on("close", () => clearInterval(t)); return; }
  if (u === "/pending") { res.writeHead(200, { "content-type": "text/html" }); return res.end(page("pending", "<img src=/never>")); }
  if (u === "/never") return;
  res.writeHead(404); res.end("nope");
}).listen(port, "0.0.0.0", () => console.log("listening", port));
