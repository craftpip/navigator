// Request-level guard for navigator's HTTP server (plan 90 S2).
//
// Two browser-borne attacks reach a LAN service even when nobody but the
// operator can talk to it directly:
//
//   1. Cross-site requests. Any web page the operator visits can send a
//      "simple" request (POST with text/plain, GET via <img>) to
//      http://<navigator>:1994. In the default open mode (no console password,
//      MCP_ALLOW_UNAUTHENTICATED=1) that drives tools — including the user's
//      logged-in relay browser — rewrites config, or detaches debuggers.
//   2. DNS rebinding. A page on attacker.example re-points its own name at the
//      navigator address; the browser then treats navigator's responses as
//      same-origin and lets the page read them.
//
// The guard therefore checks, before any route runs:
//
//   - Host: the request must be addressed to a name navigator answers to.
//     Rebinding needs an attacker-controlled dotted DNS name, so IP literals,
//     localhost, single-label names (Docker service names such as
//     `navigator`) and Docker's host aliases are always fine; anything else
//     must be the MCP_API_HOST hostname or listed in MCP_ALLOWED_HOSTS
//     (comma-separated, "*" disables the check).
//   - Cross-site state changes: a request that changes state (any non-GET
//     method, or a GET on a path that acts — /debug/*, /engines/reset*,
//     /extract with targetId) must not come from another web origin. Browsers
//     always label that with Origin / Sec-Fetch-Site; non-browser MCP clients
//     send neither and are unaffected. Origins allowed for MCP CORS stay allowed.

import net from "node:net";

const ALWAYS_ALLOWED_HOSTS = new Set(["localhost", "host.docker.internal", "gateway.docker.internal"]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export class HttpRequestGuard {
  /**
   * @param {object} deps
   * @param {() => string} [deps.getApiHost] MCP_API_HOST (a URL or bare host)
   * @param {() => string} [deps.getAllowedHosts] MCP_ALLOWED_HOSTS raw value
   * @param {(origin: string) => boolean} [deps.isAllowedCorsOrigin]
   */
  constructor({ getApiHost = () => "", getAllowedHosts = () => process.env.MCP_ALLOWED_HOSTS || "", isAllowedCorsOrigin = () => false } = {}) {
    this.getApiHost = getApiHost;
    this.getAllowedHosts = getAllowedHosts;
    this.isAllowedCorsOrigin = isAllowedCorsOrigin;
  }

  /** @returns {null | { status: number, error: string }} */
  check(req, url, method = req.method || "GET") {
    const hostProblem = this.hostProblem(req.headers?.host);
    if (hostProblem) return { status: 421, error: hostProblem };
    if (this.changesState(method, url) && this.isCrossSite(req)) {
      return {
        status: 403,
        error: `Cross-site ${method} ${url.pathname} refused: navigator only accepts state-changing requests from its own pages or non-browser clients` +
          " (add the calling origin to MCP_CORS_ORIGINS to allow it)."
      };
    }
    return null;
  }

  hostProblem(hostHeader) {
    const allowedRaw = String(this.getAllowedHosts() || "");
    if (allowedRaw.split(",").map((s) => s.trim()).includes("*")) return null;
    const hostname = hostnameOf(hostHeader);
    if (!hostname) return null; // HTTP/1.0 without Host — nothing a browser sends
    if (net.isIP(hostname) || !hostname.includes(".")) return null;
    if (ALWAYS_ALLOWED_HOSTS.has(hostname) || hostname.endsWith(".localhost")) return null;
    const allowed = new Set(allowedRaw.split(",").map((s) => hostnameOf(s.trim())).filter(Boolean));
    const apiHost = hostnameOf(this.getApiHost());
    if (apiHost) allowed.add(apiHost);
    if (allowed.has(hostname)) return null;
    return `Host "${hostname}" is not one navigator serves (DNS-rebinding guard). Add it to MCP_ALLOWED_HOSTS if this is intended.`;
  }

  /** True for requests that act, not just read. */
  changesState(method, url) {
    if (!SAFE_METHODS.has(String(method).toUpperCase())) return true;
    const path = url.pathname;
    if (path.startsWith("/debug/") || path.startsWith("/engines/reset")) return true;
    if (path === "/extract" && url.searchParams.has("targetId")) return true;
    return false;
  }

  /** The request was made by a page of another origin. */
  isCrossSite(req) {
    const headers = req.headers || {};
    const origin = typeof headers.origin === "string" ? headers.origin : "";
    if (origin && origin !== "null") {
      if (this.isAllowedCorsOrigin(origin)) return false;
      let originHost;
      try { originHost = new URL(origin).host.toLowerCase(); } catch { return true; }
      return originHost !== String(headers.host || "").toLowerCase();
    }
    if (origin === "null") return true; // sandboxed iframe / data: page
    const site = String(headers["sec-fetch-site"] || "").toLowerCase();
    return site === "cross-site" || site === "same-site";
  }
}

/** Lower-case hostname of a Host header, URL or bare host (IPv6 brackets removed). */
export function hostnameOf(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
    return url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
}
