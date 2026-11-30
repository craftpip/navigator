export function list(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * The server labels every error entry it serves (src/tool-error-class.js):
 * `family`, `expected` (the caller's input mistake) and `critical` (navigator
 * itself failed). The console only reads those labels.
 */
export function classifyError(entry) {
  return {
    family: entry?.family || "System",
    expected: Boolean(entry?.expected),
    critical: Boolean(entry?.critical),
  };
}

export function errorLogKey(entry) {
  const firstLine = String(entry?.error || entry?.message || "")
    .split("\n")[0]
    .slice(0, 120);
  return `${entry?.tool || ""}\u0000${firstLine}`;
}

export function mergeErrorLogs(fileLogs, recentErrors) {
  const seen = new Set(fileLogs.map(errorLogKey));
  const requestErrors = (recentErrors || []).map((entry) => ({
    ts: new Date(Date.now() - (entry.minutesAgo || 0) * 60000).toISOString(),
    level: "request_error",
    transport: "requestLog",
    tool: entry.tool,
    error: entry.error,
    family: entry.family,
    expected: entry.expected,
    critical: entry.critical,
  }));
  return [...fileLogs, ...requestErrors.filter((entry) => !seen.has(errorLogKey(entry)))].sort(
    (a, b) => String(b.ts).localeCompare(String(a.ts)),
  );
}

/** A console request that failed; `status` is the HTTP status (0 = no response). */
export class RequestError extends Error {
  constructor(message, { status = 0, validation = null } = {}) {
    super(message);
    this.name = "RequestError";
    this.status = status;
    if (validation) this.validation = validation;
  }
}

/** Where a 401 sends the person: the login page, coming back here afterwards. */
export function loginRedirectPath(loc = window.location) {
  return `/console/login?next=${encodeURIComponent(loc.pathname + loc.search)}`;
}

/**
 * The one console request layer: JSON in and out, every failure a
 * RequestError with a readable message. A body that is not JSON (an HTML error
 * page, a proxy's 502) is reported as such instead of "Unexpected token", and
 * an expired console login (401) goes to the login page.
 */
export async function request(path, options) {
  let response;
  try {
    response = await fetch(path, { cache: "no-store", ...options });
  } catch (error) {
    throw new RequestError(`Navigator is unreachable (${error?.message || "network error"})`);
  }
  if (response.status === 401 && typeof window !== "undefined" && !String(path).startsWith("/console/login")) {
    window.location.assign(loginRedirectPath());
    throw new RequestError("Console login required", { status: 401 });
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new RequestError(`${path} answered HTTP ${response.status} with a non-JSON body`, { status: response.status });
  }
  if (!response.ok || data?.ok === false) {
    throw new RequestError(data?.error || `${path} failed (HTTP ${response.status})`, { status: response.status, validation: data?.validation });
  }
  return data;
}
