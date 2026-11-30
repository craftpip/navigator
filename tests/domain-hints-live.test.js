// Live check that the shipped domain hints still match the pages they target.
// Opt-in (it browses the real web): npm run test:hints:live
//
// Rewritten for the current hint schema (plan 90 T1): the old version filtered
// on `hint.waitForSelector` / `hint.content.sections`, which no hint has any
// more, so it selected 0 of 45 hints and passed while checking nothing. It now
// fails when there is nothing to check.
//
// For every hint with testUrls, on each URL it checks what must be present on
// the page as loaded: `requireSelector`, every `default.waitForSelector`, and
// the blocks of a flow's first extract step (later steps run after clicks or
// navigation, which a static check cannot reproduce).
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getBrowserManager } from "../src/browser.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hints = JSON.parse(await fs.readFile(path.join(projectRoot, "domain-hints.json"), "utf8"));

const asList = (value) => (Array.isArray(value) ? value : value ? [value] : []).filter((s) => typeof s === "string" && s.trim());

/** Selectors that must match on the page as it first loads. */
export function initialSelectorsFor(hint) {
  const selectors = [...asList(hint.requireSelector), ...asList(hint.default?.waitForSelector)];
  const firstStep = Array.isArray(hint.flow) ? hint.flow[0] : null;
  if (firstStep?.action === "extract") {
    for (const block of firstStep.content?.blocks || []) selectors.push(...asList(block.selector));
  }
  return [...new Set(selectors)];
}

export const liveChecks = hints
  .filter((hint) => hint.domain !== "*" && Array.isArray(hint.testUrls) && hint.testUrls.length)
  .flatMap((hint) => {
    const selectors = initialSelectorsFor(hint);
    return selectors.length ? hint.testUrls.map((url) => ({ hint, url, selectors })) : [];
  });

const runLiveHints = process.env.LIVE_DOMAIN_HINTS === "1";

describe("live domain hints — case list", () => {
  it("finds hints to check (a schema change must not silently empty this suite)", () => {
    expect(liveChecks.length).toBeGreaterThan(0);
  });
});

describe.runIf(runLiveHints)("live domain hints", () => {
  it.each(liveChecks)("$hint.domain $hint.pathPattern ($hint.pageType): $url", async ({ url, selectors }) => {
    const manager = await getBrowserManager();
    await manager.withPageSlot(async () => {
      const page = await manager.newPage({ backend: manager.config.defaultBackend });
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: manager.config.browserOpTimeoutMs });
        for (const selector of selectors) {
          const found = await page.waitForSelector(selector, { timeout: 20000 }).then(() => true, () => false);
          expect(found, `${url} no longer matches ${selector}`).toBe(true);
        }
      } finally {
        if (!page.isClosed()) await page.close();
      }
    });
  }, 60000);
});
