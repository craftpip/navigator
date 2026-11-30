/**
 * Labels a failed tool call for people reading the console: which family of
 * tools it came from, and whether it was the caller's input mistake rather
 * than a fault in navigator or the browser.
 *
 * This is the only place the label is decided. The console used to keep its
 * own copy of the web-tool list and a narrow regex, so every tool missing from
 * that copy (ascii, crop, links, setup, list_browsers) and every input mistake
 * the regex missed was shown as a critical "System" error (plan 92 B4).
 */

export const ERROR_FAMILIES = Object.freeze({
  web: "Web Browsing",
  devtools: "DevTools",
  system: "System"
});

/**
 * Messages that mean the call itself was wrong (bad or missing arguments, an
 * unknown or disabled tool, an id that does not exist, a refused URL) — the
 * caller can fix them, nothing in navigator is broken.
 */
const CALLER_MISTAKE_RE = new RegExp([
  "Invalid input",
  "Provide one of",
  "requires exactly one",
  "requires a targetId",
  "\\brequires (?:hint\\.)?[a-zA-Z_.]+\\b",
  "must be (?:a|an|at|one|between|greater|less|non-empty|positive)\\b",
  "Missing q\\b",
  "No link found in memory",
  "\\bref_id",
  "Unknown targetId",
  "No target found",
  "selector matched nothing",
  "Unknown tool",
  "is disabled",
  "No managed hint",
  "syntax error",
  "URLs are blocked",
  "is blocked",
  "background tab in"
].join("|"), "i");

export class ToolErrorClassifier {
  /**
   * @param {{ webTools: Iterable<string>, devtoolsTools: Iterable<string> }} names
   *   The server's own tool lists. HTTP test routes (`http:/search` …) count
   *   as web tools.
   */
  constructor({ webTools, devtoolsTools }) {
    this.webTools = new Set(webTools);
    this.devtoolsTools = new Set(devtoolsTools);
  }

  family(tool) {
    const name = String(tool || "");
    if (this.webTools.has(name) || name.startsWith("http:/")) return ERROR_FAMILIES.web;
    if (this.devtoolsTools.has(name)) return ERROR_FAMILIES.devtools;
    return ERROR_FAMILIES.system;
  }

  isCallerMistake(message) {
    return CALLER_MISTAKE_RE.test(String(message || ""));
  }

  /**
   * @returns {{ family: string, expected: boolean, critical: boolean }}
   *   `expected`: the caller's input mistake. `critical`: a System error that
   *   is not one — something in navigator itself failed.
   */
  classify(tool, message) {
    const family = this.family(tool);
    const expected = this.isCallerMistake(message);
    return { family, expected, critical: !expected && family === ERROR_FAMILIES.system };
  }

  /** The entry with its labels added (entries already carrying them are re-labelled). */
  label(entry) {
    return { ...entry, ...this.classify(entry?.tool, entry?.error ?? entry?.message) };
  }
}
