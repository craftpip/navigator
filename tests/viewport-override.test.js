// Plan 90 B4/B12 — a temporary viewport override is undone exactly.
import { describe, expect, it, vi } from "vitest";
import { ViewportOverride, parseViewportArg, MAX_VIEWPORT_DIMENSION } from "../src/viewport.js";

function fakePage(initial) {
  let current = initial;
  return {
    viewport: vi.fn(() => current),
    setViewport: vi.fn(async (v) => { current = v; })
  };
}

describe("ViewportOverride", () => {
  it("a relay tab (no emulation, viewport() === null) goes back to no emulation, not 1920x1080", async () => {
    const page = fakePage(null);
    const applied = await ViewportOverride.apply(page, { width: 390, height: 844 });
    expect(page.setViewport).toHaveBeenLastCalledWith({ width: 390, height: 844 });
    await applied.restore();
    expect(page.setViewport).toHaveBeenLastCalledWith(null);
  });

  it("a page with its own viewport gets that viewport back", async () => {
    const page = fakePage({ width: 1280, height: 720 });
    const applied = await ViewportOverride.apply(page, { width: 390, height: 844 });
    await applied.restore();
    expect(page.setViewport).toHaveBeenLastCalledWith({ width: 1280, height: 720 });
  });
});

describe("one viewport parser (B12)", () => {
  it("caps every path, including Target.createTarget's", () => {
    expect(() => parseViewportArg({ width: MAX_VIEWPORT_DIMENSION + 1, height: 10 }, false)).toThrow(/at most/);
    expect(parseViewportArg({ width: 390, height: 844 }, false)).toEqual({ width: 390, height: 844 });
  });
});
