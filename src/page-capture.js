// Screenshots on a visible (headed) browser — every relay browser, i.e. the
// user's own Chrome or Firefox — behave differently from navigator's headless
// Chromium in two ways that broke captures (plan 90 E2, E8). PageCapture is the
// one place that knows about them; every screenshot path goes through it.
//
//  1. A headed browser rasters only what is near the viewport. The first
//     capture beyond the viewport after a load returns unrastered tiles, so a
//     full-page shot repeated the first screen all the way down. Measured on
//     Chrome 158 over plain CDP: waiting (2 rAFs) or a device-metrics override
//     did not help (0/9 correct); one full-size throwaway capture first did
//     (4/4). A tiny-scale throwaway was not reliable.
//  2. A headed browser does not paint a background tab at all, so a capture of
//     one hangs until the relay gives up. Navigator brings forward only a tab it
//     opened itself for this capture; a user's own tab is never pulled to the
//     front (that changes what is on their screen) — callers refuse those with
//     TARGET_NOT_VISIBLE instead (devtools assertCapturable).

export class PageCapture {
  /**
   * @param {import("puppeteer-core").Page} page
   * @param {object} opts
   * @param {boolean} [opts.headed] the page lives in a visible browser (ownership "user")
   * @param {number} [opts.timeoutMs] deadline for each capture
   */
  constructor(page, { headed = false, timeoutMs = 60000 } = {}) {
    this.page = page;
    this.headed = headed;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Make sure a tab navigator opened itself is painted. Headless pages are
   * always painted; on a headed browser a background tab is brought forward.
   */
  async ensurePaintedOwnTab() {
    if (!this.headed) return;
    const state = await this.page.evaluate(() => document.visibilityState).catch(() => "unknown");
    if (state === "visible") return;
    await this.page.bringToFront();
  }

  /**
   * page.screenshot with the deadline, priming the raster first on a headed
   * browser when the capture reaches beyond the viewport.
   */
  async screenshot(options) {
    if (this.headed && reachesBeyondViewport(options)) {
      // Throwaway capture: forces the off-screen tiles to raster. Cheapest
      // encoding; its result is discarded.
      await this._withDeadline(this.page.screenshot({ ...options, type: "jpeg", quality: 1, encoding: "base64" }), "priming capture");
    }
    return this._withDeadline(this.page.screenshot(options), "screenshot");
  }

  _withDeadline(promise, what) {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Screenshot timed out after ${this.timeoutMs}ms (${what})`)), this.timeoutMs);
      })
    ]).finally(() => clearTimeout(timer));
  }
}

export function reachesBeyondViewport(options = {}) {
  return Boolean(options.fullPage || options.captureBeyondViewport);
}
