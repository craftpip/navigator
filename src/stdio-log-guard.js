// With the stdio MCP transport, stdout IS the JSON-RPC channel: any
// console.log line there corrupts the client's parser (plan 90 S5). Navigator
// logs a lot with console.log, so when stdio is on, log/info/debug are routed
// to stderr — the stream MCP clients show as server logs. Kept as plain
// redirection (the messages themselves are unchanged; AGENTS.md: never remove
// the debug logs).
//
// Imported first by mcp-server.js, so a process started with
// ENABLE_STDIO_MCP=1 is protected before any other module runs; mcp-server
// calls routeConsoleToStderr() again once .env is loaded, for setups that only
// enable stdio there.

let installed = false;

export function routeConsoleToStderr(target = console) {
  if (target === console && installed) return;
  const toStderr = (...args) => target.error(...args);
  target.log = toStderr;
  target.info = toStderr;
  target.debug = toStderr;
  if (target === console) installed = true;
}

export function stdioRequestedByEnv(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.ENABLE_STDIO_MCP || "").trim());
}

if (stdioRequestedByEnv()) routeConsoleToStderr();
