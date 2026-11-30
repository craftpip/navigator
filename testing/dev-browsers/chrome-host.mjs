// Keeps a dedicated Google Chrome running with the repo's chrome-extension loaded.
// Branded Chrome ignores --load-extension (Chrome 137+), so the extension is loaded
// over a DevTools pipe with Extensions.loadUnpacked. This process owns that pipe and
// must stay alive: it is the systemd unit's main process (see dev-browsers.mjs).
//   node chrome-host.mjs <chromeBin> <profileDir> <cdpPort> <extensionDir> [extra chrome flags…]
// Writes the loaded extension id to <profileDir>/navigator-extension-id.
import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [bin, profile, port, extDir, ...extraFlags] = process.argv.slice(2);
const idFile = join(profile, "navigator-extension-id");
rmSync(idFile, { force: true });
const chrome = spawn(bin, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${port}`,
  "--remote-debugging-pipe",
  "--enable-unsafe-extension-debugging",
  "--no-first-run", "--no-default-browser-check", "--password-store=basic",
  ...extraFlags,
  "about:blank"
], { stdio: ["ignore", "inherit", "inherit", "pipe", "pipe"] });

const toChrome = chrome.stdio[3], fromChrome = chrome.stdio[4];
let buf = "", nextId = 1;
const pending = new Map();
fromChrome.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\0")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    const p = msg.id && pending.get(msg.id);
    if (p) { pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result); }
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++; pending.set(id, { resolve, reject });
  toChrome.write(JSON.stringify({ id, method, params }) + "\0");
});

chrome.on("exit", (code) => { console.log(`chrome exited (${code})`); process.exit(code ?? 0); });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => chrome.kill("SIGTERM"));

try {
  const { id } = await send("Extensions.loadUnpacked", { path: extDir });
  writeFileSync(idFile, id);
  console.log(`extension loaded: ${id} from ${extDir}`);
} catch (e) {
  console.error(`Extensions.loadUnpacked failed: ${e.message}`);
  chrome.kill("SIGTERM");
}
