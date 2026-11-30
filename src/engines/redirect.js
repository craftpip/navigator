// Result-link redirects shared by browser search drivers.
//
// Some engines hide result URLs behind an opaque redirect (Google `/goto`,
// Brave `/go/v1`). The drivers resolve them with one plain HTTP lookup per
// link — no cookies or header games — and drop links that do not resolve, so
// a result never points back at the search engine.

/**
 * Run `fn` over `items` with at most `concurrency` calls in flight. Results
 * keep the input order.
 */
export async function mapWithConcurrency(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return out;
}

/**
 * One redirect lookup: GET with `redirect: "manual"`. Returns the absolute
 * `Location` target when the server redirects, and the response body only
 * when `readBody` is set and there was no redirect (an interstitial page that
 * names the destination). Network errors and timeouts return `{}`.
 */
export async function lookupRedirect(url, { timeoutMs = 4000, userAgent = "", readBody = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: userAgent ? { "user-agent": userAgent } : {}
    });
    const location = response.headers.get("location") || "";
    if (location) {
      try { await response.body?.cancel(); } catch { /* body already consumed */ }
      return { location: new URL(location, url).toString() };
    }
    if (!readBody) {
      try { await response.body?.cancel(); } catch { /* body already consumed */ }
      return { status: response.status };
    }
    return { status: response.status, body: await response.text() };
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}
