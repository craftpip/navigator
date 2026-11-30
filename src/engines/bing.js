import { BrowserSearchDriver } from "./browser-driver.js";
import { normalizeUrl } from "./util.js";

const RESULT_SELECTORS = ["#b_results", "#b_results li.b_algo"];

const EXTRACT_PAGE = () => {
  // Ads (li.b_ad, or anything inside .b_ad) are not results.
  const rows = Array.from(document.querySelectorAll("#b_results li.b_algo, #b_results > li"))
    .filter((row) => !row.classList.contains("b_ad") && !row.closest(".b_ad"));
  const results = rows.map((row) => {
    const anchor = row.querySelector("h2 a") || row.querySelector("a[href^='http']");
    const snippetEl =
      row.querySelector(".b_caption p") || row.querySelector(".b_snippet") || row.querySelector("p");

    return {
      title: anchor?.textContent || "",
      url: anchor?.href || "",
      snippet: snippetEl?.textContent || ""
    };
  }).filter(r => r.title && r.url);

  const answerNodes = [
    ...document.querySelectorAll(".b_ans .b_focusTextLarge, .b_ans .b_paractl, .b_ans .b_snippet"),
    ...document.querySelectorAll("#b_results .b_entityTP .b_snippet")
  ];
  const directAnswers = answerNodes.map((node) => ({
    source: "direct_answer",
    text: node?.textContent || ""
  }));

  return { results, directAnswers };
};

// Bing serves a decoy page (real result markup, results unrelated to the
// query) to a browser that jumps straight to /search as a top-level
// navigation. A search started from a Bing page — same-origin, the way the
// search box submits — gets real results. So the driver lands on the home page
// when the window is not already on Bing, then navigates from inside the page.
const BING_PAGE = /^https:\/\/(www\.)?bing\.com\//i;
const HOME_SETTLE_MS = 800;

export class BingEngine extends BrowserSearchDriver {
  id = "bing";
  pool = "shared";
  homeUrl = "https://www.bing.com/";
  inputSelectors = ["textarea[name='q']", "input[name='q']", "input#sb_form_q"];
  resultSelectors = RESULT_SELECTORS;
  extractPage = EXTRACT_PAGE;
  label = "Bing";

  searchUrl(query) {
    return `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
  }

  async extract(page, request = {}) {
    const extracted = await this.withNavigationRetry(() => this.extractViaEvaluate(page, this.extractPage));
    // A link that still points at bing.com after unwrapping /ck/a is an ad
    // click-through (/aclk) or Bing's own page, never a web result.
    const results = extracted.results.filter((item) => {
      try {
        return !/(^|\.)bing\.com$/i.test(new URL(normalizeUrl(item.url)).hostname);
      } catch {
        return false;
      }
    });
    this.assertRelevant(results, request.query);
    return { ...extracted, results };
  }

  async load(page, query) {
    const { config } = this;
    const currentUrl = typeof page.url === "function" ? String(page.url() || "") : "";
    if (!BING_PAGE.test(currentUrl)) {
      await page.goto(this.homeUrl, { waitUntil: "domcontentloaded", timeout: config.browserOpTimeoutMs });
      await new Promise((r) => setTimeout(r, HOME_SETTLE_MS));
    }
    const target = this.searchUrl(query);
    const navigated = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: config.browserOpTimeoutMs });
    // The assignment unloads the page, so the evaluate itself may report a
    // destroyed context; the navigation promise is what matters.
    await page.evaluate((url) => { window.location.assign(url); }, target).catch(() => {});
    await navigated;
    await page.waitForSelector("body", { timeout: config.browserOpTimeoutMs }).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    await this.waitForAnySelector(page, this.resultSelectors, config.browserOpTimeoutMs);
  }
}
