// Plan 90 P4 — the "mutation" stabilize strategy waits on every call, with one observer.
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/browser.js", () => ({ getBrowserManager: vi.fn(), resolveBrowserParam: vi.fn(), extractionTimeouts: vi.fn(() => ({})) }));

const { waitForMutations } = await import("../src/search.js");
const { JSDOM } = await import("jsdom");

// The evaluated function reads page globals; run it against a jsdom window.
const dom = new JSDOM("<!doctype html><html><body></body></html>");
globalThis.document = dom.window.document;
globalThis.MutationObserver = dom.window.MutationObserver;
const page = { evaluate: (fn, arg) => fn(arg) };

function mutateFor(ms, every = 20) {
  const end = Date.now() + ms;
  const tick = setInterval(() => {
    document.body.appendChild(document.createElement("span"));
    if (Date.now() >= end) clearInterval(tick);
  }, every);
}

describe("waitForMutations (plan 90 P4)", () => {
  it("waits until the DOM is quiet, and waits again on a second call", async () => {
    const OriginalObserver = globalThis.MutationObserver;
    let created = 0;
    let live = 0;
    globalThis.MutationObserver = class extends OriginalObserver {
      constructor(cb) { super(cb); created += 1; live += 1; }
      disconnect() { live -= 1; return super.disconnect(); }
    };
    try {
      mutateFor(250);
      const t0 = Date.now();
      expect(await waitForMutations(page, { stableMs: 100, maxWait: 3000 })).toBe("settled");
      expect(Date.now() - t0).toBeGreaterThanOrEqual(300);

      // A later step (e.g. after a click on a SPA) must wait again, not return at once.
      mutateFor(200);
      const t1 = Date.now();
      expect(await waitForMutations(page, { stableMs: 100, maxWait: 3000 })).toBe("settled");
      expect(Date.now() - t1).toBeGreaterThanOrEqual(250);

      expect(created).toBe(2);
      expect(live).toBe(0);
    } finally {
      globalThis.MutationObserver = OriginalObserver;
    }
  });

  it("stops at maxWait on a page that never settles", async () => {
    mutateFor(800, 10);
    expect(await waitForMutations(page, { stableMs: 200, maxWait: 300 })).toBe("max-wait");
  });
});
