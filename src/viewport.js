// One viewport-argument parser for every page tool that takes `viewport`
// (web_page_screenshot, web_page_screenshot_crop, web_page_svg) — plan 85 fix 9.
//
// Contract (unchanged): width is required; height is required when
// fullPage is false and defaults to 1080 when fullPage is true. New: both
// dimensions are capped, so a 1e7×1e7 request is a clear input error instead
// of a page.setViewport() that exhausts the renderer.

/** Chromium's own screenshot/texture limit; no real device is larger. */
export const MAX_VIEWPORT_DIMENSION = 16384;
const FULL_PAGE_DEFAULT_HEIGHT = 1080;

function parseDimension(raw, field) {
  const value = Math.floor(Number(raw));
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid input: viewport.${field} must be a positive number`);
  }
  if (value > MAX_VIEWPORT_DIMENSION) {
    throw new Error(`Invalid input: viewport.${field} must be at most ${MAX_VIEWPORT_DIMENSION} px (got ${value})`);
  }
  return value;
}

/**
 * @param {unknown} value the tool's `viewport` argument
 * @param {boolean|undefined} fullPage
 * @returns {{ width: number, height: number } | null} null when no viewport was given
 */
export function parseViewportArg(value, fullPage) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid input: viewport must be an object with width and height");
  }
  if (!Object.prototype.hasOwnProperty.call(value, "width")) {
    throw new Error("Invalid input: viewport.width is required");
  }
  const width = parseDimension(value.width, "width");
  if (Object.prototype.hasOwnProperty.call(value, "height")) {
    return { width, height: parseDimension(value.height, "height") };
  }
  if (fullPage === false) {
    throw new Error("Invalid input: viewport.height is required when fullPage is false");
  }
  return { width, height: FULL_PAGE_DEFAULT_HEIGHT };
}

/**
 * A temporary viewport override on a page that is guaranteed to be undone.
 *
 * Relay (user) pages are connected with `defaultViewport: null`, so
 * `page.viewport()` is null: the tab has its natural window size and no
 * emulation. The old restore code then "restored" 1920×1080 (or an adopted
 * tab's `{width: "auto"}`), leaving the user's real tab under a device-metrics
 * override — the overflow bug plan 42 fixed, brought back (plan 90 B4).
 * Restoring `null` clears the emulation instead (Puppeteer sends
 * Emulation.clearDeviceMetricsOverride), which is exactly "as before".
 */
export class ViewportOverride {
  constructor(page, previous) {
    this.page = page;
    this.previous = previous;
  }

  /** Apply `viewport` and remember what was there before. */
  static async apply(page, viewport) {
    let previous = null;
    try {
      previous = page.viewport() ?? null;
    } catch {}
    await page.setViewport(viewport);
    return new ViewportOverride(page, previous);
  }

  /** Put the page back exactly as it was (previous viewport, or no emulation at all). */
  async restore() {
    await this.page.setViewport(this.previous);
  }
}
