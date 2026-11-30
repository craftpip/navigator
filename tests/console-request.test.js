// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { request, RequestError, classifyError, mergeErrorLogs } from "../src/web-console/src/lib/request.js";
import { keyAccessSummary } from "../src/web-console/src/lib/format.js";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(status, body) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
}

describe("console request layer (plan 92 B5)", () => {
  it("returns parsed JSON", async () => {
    stubFetch(200, JSON.stringify({ ok: true, n: 1 }));
    expect(await request("/x")).toEqual({ ok: true, n: 1 });
  });

  it("names a non-JSON body instead of failing with 'Unexpected token'", async () => {
    stubFetch(502, "<html>Bad gateway</html>");
    const error = await request("/stats").catch((e) => e);
    expect(error).toBeInstanceOf(RequestError);
    expect(error.status).toBe(502);
    expect(error.message).toBe("/stats answered HTTP 502 with a non-JSON body");
  });

  it("carries the server's error and validation", async () => {
    stubFetch(400, JSON.stringify({ ok: false, error: "invalid hint", validation: { errors: ["x"] } }));
    const error = await request("/extract").catch((e) => e);
    expect(error.message).toBe("invalid hint");
    expect(error.validation).toEqual({ errors: ["x"] });
  });

  it("reports an unreachable server", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await expect(request("/health")).rejects.toThrow(/unreachable/);
  });
});

describe("error labels come from the server (plan 92 B4)", () => {
  it("reads family/expected/critical as served, and keeps them through the merge", () => {
    const merged = mergeErrorLogs([], [{ tool: "web_page_ascii", error: "is disabled", minutesAgo: 0, family: "Web Browsing", expected: true, critical: false }]);
    expect(classifyError(merged[0])).toEqual({ family: "Web Browsing", expected: true, critical: false });
  });
});

describe("API key access summary (plan 92 B1)", () => {
  it("joins with a real middle dot, not a literal \\u00b7", () => {
    const text = keyAccessSummary({ allowedTools: null, allowedBrowsers: ["a", "b"], allowedMcpBrowsers: null });
    expect(text).toBe("all tools · 2 CDP browsers · all MCP browsers");
    expect(text).not.toContain("\\u00b7");
  });
});
