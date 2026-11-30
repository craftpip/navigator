// Plan 90 E2/E8 — screenshots on visible (relay) browsers.
import { describe, expect, it, vi } from "vitest";
import { PageCapture, reachesBeyondViewport } from "../src/page-capture.js";

function fakePage({ visibility = "visible" } = {}) {
  const calls = [];
  return {
    calls,
    evaluate: vi.fn(async () => visibility),
    bringToFront: vi.fn(async () => { calls.push("bringToFront"); }),
    screenshot: vi.fn(async (opts) => { calls.push(["screenshot", opts.quality, Boolean(opts.fullPage || opts.captureBeyondViewport)]); return "b64"; })
  };
}

describe("PageCapture", () => {
  it("E2: on a visible browser a beyond-viewport capture is preceded by one full-size throwaway", async () => {
    const page = fakePage();
    const out = await new PageCapture(page, { headed: true }).screenshot({ type: "jpeg", quality: 55, fullPage: true, encoding: "base64" });
    expect(out).toBe("b64");
    expect(page.calls).toEqual([["screenshot", 1, true], ["screenshot", 55, true]]);
  });

  it("no throwaway for headless pages or viewport-only captures", async () => {
    const headless = fakePage();
    await new PageCapture(headless, { headed: false }).screenshot({ fullPage: true, quality: 55 });
    expect(headless.screenshot).toHaveBeenCalledTimes(1);
    const viewportOnly = fakePage();
    await new PageCapture(viewportOnly, { headed: true }).screenshot({ fullPage: false, quality: 55 });
    expect(viewportOnly.screenshot).toHaveBeenCalledTimes(1);
  });

  it("E8: navigator's own background tab on a visible browser is brought forward before capture", async () => {
    const hidden = fakePage({ visibility: "hidden" });
    await new PageCapture(hidden, { headed: true }).ensurePaintedOwnTab();
    expect(hidden.bringToFront).toHaveBeenCalledTimes(1);
    const visible = fakePage({ visibility: "visible" });
    await new PageCapture(visible, { headed: true }).ensurePaintedOwnTab();
    expect(visible.bringToFront).not.toHaveBeenCalled();
    const headless = fakePage({ visibility: "hidden" });
    await new PageCapture(headless, { headed: false }).ensurePaintedOwnTab();
    expect(headless.bringToFront).not.toHaveBeenCalled();
  });

  it("a capture that never answers fails at the deadline", async () => {
    const page = { screenshot: vi.fn(() => new Promise(() => {})) };
    await expect(new PageCapture(page, { timeoutMs: 50 }).screenshot({})).rejects.toThrow(/timed out after 50ms/);
  });

  it("reachesBeyondViewport", () => {
    expect(reachesBeyondViewport({ fullPage: true })).toBe(true);
    expect(reachesBeyondViewport({ clip: {}, captureBeyondViewport: true })).toBe(true);
    expect(reachesBeyondViewport({})).toBe(false);
  });
});
