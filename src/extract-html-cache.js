// Rendered-HTML cache for the HTTP /extract test endpoint (`cacheHtml=1`) —
// plan 85 fix 7.
//
// Entries are keyed by the URL the caller *requested*. The old code keyed by
// the result's final URL and, when that differed (a redirect), copied the
// HTML under every requested URL not yet cached — so in a batch of A and B,
// B was served A's HTML on the next cacheHtml=1 call. Each result now maps
// back to its own request through the result's `index` (openTargetsParallel
// stamps it); the final (redirected) URL is never used as a key.

export class ExtractHtmlCache {
  constructor({ maxEntries = 32 } = {}) {
    this.maxEntries = maxEntries;
    this.map = new Map();
  }

  get size() {
    return this.map.size;
  }

  get(url) {
    return this.map.get(url);
  }

  has(url) {
    return this.map.has(url);
  }

  delete(url) {
    return this.map.delete(url);
  }

  clear() {
    this.map.clear();
  }

  set(url, html) {
    if (!url || typeof html !== "string") return;
    if (this.map.has(url)) this.map.delete(url);
    while (this.map.size >= this.maxEntries) {
      this.map.delete(this.map.keys().next().value);
    }
    this.map.set(url, html);
  }

  /** Cached HTML for each requested URL that has an entry. */
  lookup(requestedUrls) {
    const hits = new Map();
    for (const url of requestedUrls || []) {
      const html = this.map.get(url);
      if (html) hits.set(url, html);
    }
    return hits;
  }

  /**
   * Store freshly captured HTML from an openTargetsParallel run.
   * @param {string[]} requestedUrls the URLs passed to the run, in order
   * @param {object[]} entries the run's result entries (each with `index`)
   * @param {Map<string,string>} alreadyServed URLs answered from this cache
   */
  remember(requestedUrls, entries, alreadyServed = new Map()) {
    for (const entry of entries || []) {
      if (!entry?.ok || typeof entry.html !== "string" || !entry.html) continue;
      const requested = Number.isInteger(entry.index) ? requestedUrls[entry.index] : undefined;
      // Without an index we cannot tell which request produced the HTML; a
      // single-URL run is unambiguous, anything else is skipped.
      const owner = requested ?? (requestedUrls.length === 1 ? requestedUrls[0] : undefined);
      if (!owner || alreadyServed.has(owner)) continue;
      this.set(owner, entry.html);
    }
  }
}
