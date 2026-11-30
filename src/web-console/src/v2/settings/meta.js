// How each navigator setting is presented on the Settings page (plan 93):
// plain-language label, unit, one-line help, and the section/group it lives in.
// The env name stays visible (small, mono) for people who know it. A setting the
// server reports that is not listed here still appears, under Advanced → Other,
// so a new setting can never be hidden by this file.

export const SECTIONS = [
  { id: "browsers", label: "Browsers" },
  { id: "search", label: "Search" },
  { id: "fetching", label: "Fetching pages" },
  { id: "models", label: "AI models" },
  { id: "access", label: "Access & tools" },
  { id: "server", label: "Server" },
  { id: "desktop", label: "Remote desktop" },
  { id: "logs", label: "Logs & recovery" },
  { id: "advanced", label: "Advanced", separated: true },
];

/** Groups in display order. `custom` names a dedicated editor instead of rows. */
export const GROUPS = [
  { section: "browsers", id: "browser-list", title: "Browsers", help: "Tried in this order; the first one that can do the job serves it.", custom: "browsers", keys: ["BROWSERS"] },
  { section: "browsers", id: "browser-defaults", title: "All browsers", keys: ["BROWSER_OP_TIMEOUT_MS", "BROWSER_USER_AGENT"] },
  { section: "browsers", id: "chromium", title: "Built-in Chromium", keys: ["HEADLESS", "PRELAUNCH_BROWSER", "STARTUP_URL"] },

  { section: "search", id: "engines", title: "Search engines", help: "Engines web_search may use, warm start, and keys for hosted engines.", custom: "engines", keys: ["SEARCH_ENABLED_ENGINES", "SEARCH_ROUTE_WARMUP_ENGINES", "EXA_API_KEY", "LINKUP_API_KEY", "TAVILY_API_KEY", "FIRECRAWL_API_KEY"] },
  { section: "search", id: "search-behaviour", title: "When an engine fails", keys: ["SEARCH_ROUTE_CIRCUIT_OPEN_MS", "SEARCH_KEEP_MIN_WORKING_WINDOWS", "SEARCH_MAX_WORKING_WINDOWS"] },

  { section: "fetching", id: "fetch", title: "Fetching pages", keys: ["WEB_FETCH_MAX_CHARS", "NAV_WAIT_UNTIL", "LINK_REFS"] },
  { section: "fetching", id: "capacity", title: "Capacity", keys: ["MAX_CONCURRENT_PAGE_OPS", "OPEN_PAGE_MAX_PARALLEL", "HUMAN_TYPING_DELAY"] },

  { section: "models", id: "models", title: "AI post-processors", help: "Models that can clean up extracted pages. Domain hints choose which one to use.", custom: "models", keys: ["POST_PROCESSOR_MODELS"] },

  { section: "access", id: "auth", title: "Who can call navigator", keys: ["MCP_ALLOW_UNAUTHENTICATED"] },
  { section: "access", id: "tools", title: "Tools", keys: ["ENABLE_DEVTOOLS_MCP"] },
  { section: "access", id: "disabled-tools", title: "Available tools", help: "Unticked tools are hidden from agents and refused if called.", custom: "tools", keys: ["DISABLE_TOOLS"] },
  { section: "access", id: "cdp", title: "Raw browser sharing", keys: ["ENABLE_CDP_SHARING", "MCP_PUBLIC_URL"] },

  { section: "server", id: "transports", title: "Transports", keys: ["ENABLE_HTTP_MCP", "ENABLE_STDIO_MCP"] },
  { section: "server", id: "http", title: "HTTP server", keys: ["MCP_API_HOST", "MCP_API_PORT", "ENABLE_HTTP_HEALTH", "ENABLE_WEB_CONSOLE"] },
  { section: "server", id: "screenshots", title: "Screenshots", keys: ["ENABLE_SCREENSHOT_PATH", "ENABLE_SCREENSHOT_DOWNLOAD_LINK"] },

  { section: "desktop", id: "vnc", title: "Remote desktop", help: "Watch the built-in Chromium in a browser tab (noVNC).", keys: ["ENABLE_VNC", "VNC_PORT", "NOVNC_PORT"] },

  { section: "logs", id: "logging", title: "Logging", keys: ["LOG_TOOL_ERRORS", "DEBUG"] },
  { section: "logs", id: "recovery", title: "Recovery", keys: ["ENABLE_HANG_RESTART", "HANG_RESTART_TIMEOUT_MS"] },

  { section: "advanced", id: "chromium-install", title: "Chromium installation", keys: ["CHROME_PATH", "CHROME_USER_DATA_DIR", "CHROME_PROFILE_DIR"] },
  { section: "advanced", id: "scheduler", title: "Search scheduler", help: "How the automatic engine choice scores and backs off engines. Change only if you know why.", keys: [
    "SEARCH_QUEUE_MIN_INTERVAL_MS", "SEARCH_QUEUE_MAX_INTERVAL_MS", "SEARCH_QUEUE_ESCALATION_FACTOR",
    "SEARCH_QUEUE_ERROR_GAP_PERCENTILE", "SEARCH_QUEUE_ERROR_GAP_SAFETY", "SEARCH_QUEUE_DECAY_PER_SUCCESS",
    "SEARCH_QUEUE_W_SUCCESS", "SEARCH_QUEUE_W_RESULTS", "SEARCH_QUEUE_W_STABILITY", "SEARCH_QUEUE_W_RECENCY",
    "SEARCH_QUEUE_W_RECOVERY", "SEARCH_QUEUE_W_LATENCY", "SEARCH_QUEUE_PROFILE_PATH",
  ] },
  { section: "advanced", id: "files", title: "Files", keys: ["DOMAIN_HINTS_PATH"] },
];

/** Per-setting presentation. Missing fields fall back to the server schema. */
export const META = {
  BROWSER_OP_TIMEOUT_MS: { label: "Operation timeout", unit: "ms", help: "How long one browser step may take before it is stopped. Your own browsers get 3×." },
  BROWSER_USER_AGENT: { label: "User agent", help: "Browser identity sent to websites.", mono: true },
  HEADLESS: { label: "Run without a window", help: "Off shows Chromium's window (needed for Remote desktop)." },
  PRELAUNCH_BROWSER: { label: "Start with the server", help: "Launch Chromium at startup so the first request is fast." },
  STARTUP_URL: { label: "Start page", mono: true },

  SEARCH_ROUTE_CIRCUIT_OPEN_MS: { label: "Pause a failing engine for", unit: "ms", help: "A failing engine is skipped this long before it is tried again." },
  SEARCH_KEEP_MIN_WORKING_WINDOWS: { label: "Warm windows to keep", help: "Search windows kept open per engine for speed." },
  SEARCH_MAX_WORKING_WINDOWS: { label: "Max windows per engine" },

  WEB_FETCH_MAX_CHARS: { label: "Default page length", unit: "chars", help: "web_fetch returns at most this much text unless the caller asks for more." },
  NAV_WAIT_UNTIL: { label: "A page counts as loaded when", options: [
    { value: "domcontentloaded", label: "The HTML is ready (fastest)" },
    { value: "load", label: "Everything has loaded" },
    { value: "networkidle2", label: "Network is almost idle" },
    { value: "networkidle0", label: "Network is fully idle (slowest)" },
  ] },
  LINK_REFS: { label: "Number the links in fetched pages", help: "Links appear as [text](id) so agents can follow them by id." },
  MAX_CONCURRENT_PAGE_OPS: { label: "Pages open at once", help: "Across all tools. More requests wait for a free slot." },
  OPEN_PAGE_MAX_PARALLEL: { label: "Pages per web_fetch call", help: "How many URLs of one call load in parallel." },
  HUMAN_TYPING_DELAY: { label: "Typing delay", unit: "ms / key", help: "Pause between keystrokes when agents type into pages." },

  MCP_ALLOW_UNAUTHENTICATED: { label: "Allow calls without an API key", help: "Off: every MCP call needs a key from API keys.", invertWarn: true },
  ENABLE_DEVTOOLS_MCP: { label: "Browser-driving tools", help: "Tabs, clicks, typing and scripts (Target.*, DOM.*, Input.*, Runtime.*)." },
  ENABLE_CDP_SHARING: { label: "Share browsers over raw CDP", help: "Lets allowed API keys connect to /cdp/<browser> with their own CDP client." },
  MCP_PUBLIC_URL: { label: "Public address", help: "Used in shared CDP links. Empty: built from the host and port.", mono: true, placeholder: "https://navigator.example.com" },

  ENABLE_HTTP_MCP: { label: "MCP over HTTP", help: "The /mcp endpoint most clients use." },
  ENABLE_STDIO_MCP: { label: "MCP over stdio", help: "For clients that start navigator as a process." },
  MCP_API_HOST: { label: "Host address", help: "How this server names itself in links and logs.", mono: true },
  MCP_API_PORT: { label: "Port", help: "Applies after a restart." },
  ENABLE_HTTP_HEALTH: { label: "Status endpoints without MCP", help: "Serve /health, /stats and this console even when MCP over HTTP is off." },
  ENABLE_WEB_CONSOLE: { label: "Web console", help: "This console at /console." },
  ENABLE_SCREENSHOT_PATH: { label: "Save screenshots to", help: "A folder in the container. Empty: screenshots are only returned inline.", mono: true, placeholder: "/app/screenshots" },
  ENABLE_SCREENSHOT_DOWNLOAD_LINK: { label: "Offer screenshot download links" },

  ENABLE_VNC: { label: "Remote desktop", help: "Also turns off 'Run without a window'." },
  VNC_PORT: { label: "VNC port" },
  NOVNC_PORT: { label: "Web viewer port" },

  LOG_TOOL_ERRORS: { label: "Log failed tool calls", help: "One line per failure in logs/tool-errors.log." },
  DEBUG: { label: "Step timing in logs", help: "Per-step timings for web_fetch. Noisy." },
  ENABLE_HANG_RESTART: { label: "Restart when stuck", help: "Exit (Docker restarts it) if an operation hangs or the process hits an unexpected error." },
  HANG_RESTART_TIMEOUT_MS: { label: "Counts as stuck after", unit: "ms" },

  CHROME_PATH: { label: "Chromium executable", mono: true },
  CHROME_USER_DATA_DIR: { label: "Profile folder", mono: true },
  CHROME_PROFILE_DIR: { label: "Profile name", mono: true },
  DOMAIN_HINTS_PATH: { label: "Domain hints file", mono: true },
  SEARCH_QUEUE_PROFILE_PATH: { label: "Scheduler state file", mono: true },
  SEARCH_QUEUE_MIN_INTERVAL_MS: { label: "Minimum gap between calls", unit: "ms" },
  SEARCH_QUEUE_MAX_INTERVAL_MS: { label: "Maximum back-off", unit: "ms" },
  SEARCH_QUEUE_ESCALATION_FACTOR: { label: "Back-off multiplier" },
  SEARCH_QUEUE_ERROR_GAP_PERCENTILE: { label: "Failure-gap percentile" },
  SEARCH_QUEUE_ERROR_GAP_SAFETY: { label: "Failure-gap safety factor" },
  SEARCH_QUEUE_DECAY_PER_SUCCESS: { label: "Back-off decay per success" },
  SEARCH_QUEUE_W_SUCCESS: { label: "Weight: success rate" },
  SEARCH_QUEUE_W_RESULTS: { label: "Weight: results returned" },
  SEARCH_QUEUE_W_STABILITY: { label: "Weight: stability" },
  SEARCH_QUEUE_W_RECENCY: { label: "Weight: recent failures" },
  SEARCH_QUEUE_W_RECOVERY: { label: "Weight: recoveries" },
  SEARCH_QUEUE_W_LATENCY: { label: "Weight: speed" },
};

/** Section → groups (with "Other" for schema keys not placed above). */
export function layoutFor(schema) {
  const known = new Set(GROUPS.flatMap((g) => g.keys));
  const others = (schema || []).map((e) => e.key).filter((k) => !known.has(k));
  const groups = others.length
    ? [...GROUPS, { section: "advanced", id: "other", title: "Other", keys: others }]
    : GROUPS;
  return groups;
}

export function labelFor(entry) {
  return META[entry.key]?.label || entry.key.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}
