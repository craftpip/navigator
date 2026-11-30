import { BrowserSearchDriver } from "./browser-driver.js";
import { lookupRedirect, mapWithConcurrency } from "./redirect.js";

// Brave result anchors point at an opaque `/go/v1#<token>` redirect. In a
// browser it 302s straight to the site (unreadable cross-origin); a plain
// request without Brave's cookies gets a "Check this link before continuing"
// page whose `a.destination` names the target. Only the links the search
// needs are looked up, and a link that does not resolve is dropped — a result
// never points back at search.brave.com.
const REDIRECT_RESOLVE_TIMEOUT_MS = 4000;
const REDIRECT_RESOLVE_CONCURRENCY = 5;
// Look up a few more links than the limit so a failed lookup does not leave
// the search short.
const REDIRECT_RESOLVE_SLACK = 2;
const DEFAULT_LIMIT = 10;

// Only selectors that exist on a real results page. The bare containers
// (#results, #search-page) also render on Brave's bot-check page, which made a
// CAPTCHA wall look like a successful empty search.
const RESULT_SELECTORS = [
  "#results .snippet[data-type='web']",
  ".snippet[data-type='web']",
  "#results > div.snippet"
];

const EXTRACT_PAGE = () => {
  const rows = Array.from(document.querySelectorAll(
    '#results .snippet[data-type="web"], .snippet[data-type="web"], #results > div.snippet'
  ));
  const results = rows.map((row) => {
    // The title link is the first link in the result; later ones are
    // sitelinks to other pages of the same site.
    const anchor = row.querySelector(".result-content a[href]") || row.querySelector('a[href^="http"]');
    const titleEl = row.querySelector(".title.search-snippet-title, .title");
    const snippetEl = row.querySelector(".generic-snippet .content, .snippet-description, .snippet-description-noclick, .result-content .description, .content");
    return {
      title: titleEl?.textContent || "",
      url: anchor?.href || "",
      snippet: snippetEl?.textContent || ""
    };
  }).filter(r => r.title && r.url);

  const answerNode = document.querySelector(".snippet.standalone .snippet-content, .snippet#rh, #answers .snippet-content");
  const directAnswers = [];
  if (answerNode) {
    const clone = answerNode.cloneNode(true);
    clone.querySelectorAll(".followups-wrapper, .followup, button").forEach((n) => n.remove());
    const text = (clone.textContent || "").replace(/\s+/g, " ").trim();
    if (text) {
      directAnswers.push({ source: "ai_answer", text });
    }
  }

  return { results, directAnswers };
};

export class BraveEngine extends BrowserSearchDriver {
  id = "brave";
  pool = "engine";
  homeUrl = "https://search.brave.com/";
  inputSelectors = ["input#searchbox", "input[name='q']", "input[type='search']"];
  resultSelectors = RESULT_SELECTORS;
  extractPage = EXTRACT_PAGE;
  label = "Brave";
  blockMarkers = { text: /proof of work|confirm (?:that )?you(?:'|’)?re (?:a )?human|automated (?:queries|requests|traffic)/i };

  searchUrl(query) {
    return `https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`;
  }

  async extract(page, request = {}) {
    const extracted = await this.withNavigationRetry(() => this.extractViaEvaluate(page, this.extractPage));
    const wanted = Math.max(1, Number(request.limit) || DEFAULT_LIMIT) + REDIRECT_RESOLVE_SLACK;
    const candidates = extracted.results.slice(0, wanted);
    const urls = await mapWithConcurrency(candidates, REDIRECT_RESOLVE_CONCURRENCY, (item) => this.resolveResultUrl(item.url));
    const results = candidates
      .map((item, index) => ({ ...item, url: urls[index] }))
      .filter((item) => item.url);
    if (candidates.length && !results.length) {
      throw new Error("Brave result links did not resolve (its /go redirect returned no destination)");
    }
    this.assertRelevant(results, request.query);
    return { ...extracted, results };
  }

  async resolveResultUrl(rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return "";
    }
    if (!/(^|\.)search\.brave\.com$/i.test(parsed.hostname)) return parsed.toString();
    if (!parsed.pathname.startsWith("/go/")) return "";
    // The token travels in the fragment on the page; the server wants it in the path.
    const lookupUrl = parsed.hash ? `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}/${parsed.hash.slice(1)}` : parsed.toString();
    const { location, body } = await lookupRedirect(lookupUrl, {
      timeoutMs: REDIRECT_RESOLVE_TIMEOUT_MS,
      userAgent: this.config?.userAgent,
      readBody: true
    });
    const target = location || destinationFromInterstitial(body);
    if (!target || !/^https?:\/\//i.test(target)) return "";
    try {
      return /(^|\.)search\.brave\.com$/i.test(new URL(target).hostname) ? "" : target;
    } catch {
      return "";
    }
  }
}

/** The destination link on Brave's "Check this link before continuing" page. */
export function destinationFromInterstitial(html) {
  const match = String(html || "").match(/<a\b[^>]*class="[^"]*\bdestination\b[^"]*"[^>]*\bhref="([^"]+)"/i)
    || String(html || "").match(/<a\b[^>]*\bhref="([^"]+)"[^>]*class="[^"]*\bdestination\b/i);
  if (!match) return "";
  return match[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}
