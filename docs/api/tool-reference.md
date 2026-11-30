# Tool Reference

Navigator exposes web research tools and, when enabled, persistent-browser DevTools tools. Published tool schemas describe closed input contracts. MCP responses are text content; DevTools responses contain JSON encoded in that text.

Tools may be absent from `tools/list` and reject calls when named in `DISABLE_TOOLS` or excluded by the calling API key's allow-list. DevTools tools also require `ENABLE_DEVTOOLS_MCP=1`.

## References, Caching, And Limits

- Search and fetch results receive positive numeric reference IDs. Use a returned `ref_id` to open a result instead of repeating its URL where the tool accepts it.
- A fetched page's links render as normal Markdown destinations, for example `[documentation](88)`. Call `web_page_links` with that inline link ID to resolve its URL, then fetch the same link reference.
- `web_search` and `web_fetch` cache results in process memory for five minutes (up to 200 entries per tool). `bypassCache: true` refreshes a result. Fetch excludes `maxChars` from its cache key, so a cache entry retains the length requested by the first caller, up to 200,000 characters.
- **Cache transparency:** only complete, successful results are cached. A fetch payload is cacheable when it has no top-level `errors` and no per-item failure (`ok: false`). A search payload is cacheable only when every query returned results and none carries an error; empty results are never cached, while engines that failed before another engine answered (fallback notes) do not prevent caching. A transient engine outage or a fetch that returned partial pages is never replayed as a good answer. A replayed result is stamped with its age in the response text (`*(cached result — retrieved N ago; pass bypassCache: true to fetch fresh)*`), so a cache hit is indistinguishable-proof from a live fetch. `bypassCache` returns an unmarked, fresh response.
- Reference mappings are bounded in memory and persisted in SQLite for lookup across restarts. Search/fetch caches and counters are not persistent.
- Page and DevTools operations use `BROWSER_OP_TIMEOUT_MS`. Persistent DevTools targets close after five minutes without interaction.

## Typical Research Flow

```json
{"queries":["Node.js test runner documentation"],"limit":3}
```

Use a returned result reference to fetch the chosen page:

```json
{"ref_ids":[42],"maxChars":12000}
```

Use `web_page_screenshot` for visual confirmation, or create a persistent target and inspect/drive the page with DevTools tools.

## Web Tools

### `web_search`

Input: `queries` is a non-empty string array (required in the schema). The legacy alias `query` accepts a single string or an array of strings; a non-empty `queries` takes precedence. Every item must be a string (anything else is rejected), unknown parameters are rejected by name, and an unknown `engine` is rejected with the list of valid names. Up to six queries run, each capped at 500 characters; anything dropped or truncated is reported in a **Notes** section. Queries are sent as written: operators (`site:`, `filetype:`), quoted phrases, case and punctuation are kept; only quotes wrapping the whole query are removed. Optional `limit` (results per query) defaults to `5`; `engine` defaults to `select_best`; `bypassCache` defaults to `false`.

`select_best` uses the configured automatic routes, scheduler, fallback, and circuit breakers. Use an explicit registered engine only when a caller specifically needs that route; it may be called even if it is not in `SEARCH_ENABLED_ENGINES`. Results are grouped by query and contain title, URL, snippet, readable text, and numeric reference ID; with several queries each URL is listed once, in the first query section that found it, tagged with every query that returned it. An independent DuckDuckGo Instant Answer may appear before results when enabled. Engines that failed before another engine answered are listed as **Fallback notes** (engine named); failures that left a query without results are listed under **Errors**. When every engine failed for every query the result has `isError: true`.

```json
{"queries":["MCP Streamable HTTP specification","MCP HTTP transport docs"],"engine":"select_best","limit":5}
```

### `web_fetch`

Input: provide exactly one target mode, `urls: string[]` or `ref_ids: number[]`. Optional `maxChars` controls returned text length; `bypassCache` refreshes the cached page result.

The response contains an entry for each page with readable text, extracted tables, page metadata, and a page reference. Tables are extracted and rendered as structured Markdown by default; the page's extractor (Readability, HTML-to-Markdown, or text) decides how tables are rendered, and `table`/`table_json`/`table_csv` extractors return tables-only output. `maxChars` is applied when reading the structured result, after cache lookup; large tables may still make the complete response exceed the requested text length and a truncation notice is added.

A page is honestly marked when extraction had to proceed before the page was fully ready: if a domain hint's `waitForSelector` never appears or stabilization fails, the response is flagged `partial: true` and carries a `- ⚠ PARTIAL: …` line naming the missed selector instead of looking like a complete extraction. Read the `warnings` list to see exactly which readiness gate was not satisfied.

```json
{"urls":["https://example.com/article"],"maxChars":8000}
```

Use `web_page_links` rather than trying to infer numeric link destinations from text:

```json
{"ref_ids":[42]}
```

### `web_page_screenshot`

Input: provide one of `urls: string[]`, `ref_ids: number[]`, or a persistent `targetId`. Optional `quality` is `low` (JPEG 30), `medium` (55, default), or `high` (75). `fullPage` defaults to `true`.

The default `output` is inline base64 JPEG. `file` is available only when a screenshot path prefix is configured; `url` is available only when screenshot downloads are enabled. The response returns inline image data, a file path, or a download URL according to the selected output. A target screenshot uses the existing tab instead of creating a transient page.

On a user's browser (a relay browser — a real, visible Chrome or Firefox) two things are handled for you. A visible browser only rasters what is near the screen, so the first capture beyond the viewport after a page loads came back as the first screen repeated all the way down; full-page and beyond-viewport captures there are now preceded by one throwaway capture, which costs one extra capture and makes the image correct. And a browser does not paint background tabs: for `urls`/`ref_ids` navigator opens its own temporary tab, so it brings that tab forward before capturing (this is visible on the user's screen for a moment); a `targetId` that is one of the user's own background tabs is never pulled forward — it fails with `TARGET_NOT_VISIBLE` instead. A `viewport` given for a target screenshot is undone afterwards exactly: a user's tab, which has no emulated viewport, goes back to its natural window size.

```json
{"ref_ids":[42],"quality":"low","fullPage":false}
```

### `web_page_screenshot_crop`

A cropped screenshot of one element or an explicit rectangle instead of the whole page. Provide **exactly one** crop form: `selector` (first CSS match), `xpath`, or `region` `{x, y, width, height}` in document CSS pixels. Target via `urls: string[]`, `ref_ids: number[]`, or a persistent `targetId` (the existing tab). Optional `padding` (non-negative integer, default 0) expands the rect on all sides; the result is then clamped to the page's scroll area with per-edge notes. There is no `fullPage` — a crop is never full-page. `quality` is `low` (30), `medium` (55, default), or `high` (75). `viewport` is accepted for the urls path.

The response is small: the cropped rect plus metadata — target, matched/total counts (first match wins), the final rect after padding and clamping, and output size. A selector or xpath that matches nothing returns candidates of interactive elements; a zero-area target after clamping is rejected. Output is always inline base64 JPEG.

```json
{"urls":["https://example.com"],"selector":"h1","padding":4}
```

### `web_page_links`

Input: `ref_ids: number[]`. It resolves remembered references to full URLs without loading them. A missing mapping is returned as an unresolved reference, not fetched automatically.

### `web_page_ascii`

Input: provide `url` or `ref_id`. Optional `width` defaults to `100` and is clamped to 40-200 columns; `fullPage` defaults to `false`; `elementLimit` defaults to `25` and is clamped to 1-100. `mode` is `color_ansi` (default), `grayscale_ansi`, or `ascii`. `includeSelector` and `includeXpath` default to `true`.

This produces a screenshot-derived Chafa-style terminal render plus an annotated DOM legend. It is for layout, color, and element location, not OCR. Pair it with `web_fetch` or DOM inspection for readable content.

## Persistent Browser Tools

Create a target when a page requires interaction or runtime inspection:

```json
{"url":"https://example.com"}
```

`Target.createTarget` accepts optional `targetId`, `url`, or `ref_id`; a direct URL wins and omitted URL opens `about:blank`. It fails if the requested ID exists or the target limit (20) is reached. `Target.getTargets` lists live targets. `Target.closeTarget` requires `targetId` and explicitly closes it.

On a user's browser (relay), `Target.getTargets` shows each tab's URL and title as the browser itself reports them, so a row matches what the user sees. A tab navigator opened under its own `targetId` is listed once, under that id, with `realTargetId` naming the browser's id for the same tab (either id drives it). A row whose last navigation failed carries `⚠ last navigation failed: …`. A row with a call still in flight carries `⏳ busy: <operation> — <step> since <time>`. Each call on a tab runs one at a time, so this says what a waiting call is queued behind.

`Page.navigate` requires `targetId` and `url`. If that ID does not exist, it creates a target with `created: true`. `Page.reload` accepts `ignoreCache: boolean`; backends that cannot disable cache report that the requested hard refresh was not applied. `Page.goBack` and `Page.goForward` require `targetId` and return `navigated: false` when history has no applicable entry.

A failed load returns the browser's error (for example `net::ERR_CONNECTION_REFUSED`). A navigation that another one replaces — the user or the page navigated the tab meanwhile — fails with code `NAVIGATION_REPLACED` and says where the tab is now. A load that does not finish within its step budget is **stopped** (`Page.stopLoading`), so the tab stays usable and the next call runs at once; the timeout error says the page may be partly loaded and where the tab ended up.

## Inspecting A Page

Start with `DOM.getDocument` (`targetId`, optional `limit`, default 15) to discover real selectors, XPath values, attributes, field values, visibility, and bounding rectangles.

`DOM.querySelector` and `DOM.querySelectorAll` require `targetId` plus one CSS selector or XPath; the multiple query accepts `limit` (default 10). Locator failures include useful page context and candidates. Do not use nonstandard text-selector syntax such as `:has-text()`.

`DOM.getOuterHTML` and `DOM.getCompactHTML` require `targetId` and optionally accept one locator plus `maxChars`. Without a locator they choose likely main content (`main`, `article`, `[role=main]`, `#content`, or `.content`). Raw HTML defaults to 20,000 characters and is capped at 120,000. Compact HTML removes scripts, styles, media, comments, empty nodes, noisy attributes, and excess whitespace. `DOM.scrollIntoViewIfNeeded` requires a locator and returns the resolved element geometry.

## Browser Input And Diagnostics

`Input.dispatchMouseEvent` requires `targetId` and a locator. It scrolls the resolved element into view then clicks its center. `button` is `left`, `right`, or `middle`; `clickCount` is limited to 1-3 and is sent as that many ordered press/release pairs, so `clickCount: 2` fires `dblclick`. When the clicked element can navigate (a link, button or input), the call waits up to 400 ms for that navigation and reports `navigated`, the new `url` and the new page's `title`.

`Input.insertText` requires `targetId`, `text`, and a locator. It focuses an editable element, clears its current value, types through the page keyboard, then returns the final value read back from the page. It is destructive to the field's previous value by design.

`Input.dispatchKeyEvent` requires `targetId` and `key`, with optional ordered `modifiers` and `text`. Synthetic key input cannot invoke browser-level shortcuts such as Ctrl+R or F12; use `Page.reload` for refresh.

`Runtime.evaluate` requires `targetId` and JavaScript `expression`. Promises are awaited. Arrays and object keys are capped at 25 entries, nesting at four levels, circular values become `[Circular]`, and deeper values become `[MaxDepth]`. DOM values are serialized to useful element metadata rather than returned as live objects.

An expression that runs past its step budget is stopped, so a busy loop cannot keep the tab busy for later calls. Every browser runs the expression as one CDP `Runtime.evaluate` carrying V8's own `timeout`, so V8 stops a synchronous run at the deadline. One path for every browser matters because a user's browser refuses `Runtime.terminateExecution`, and because it tells the two timeouts apart: "the expression was stopped" vs "the promise it returned never settled" (nothing is running, so nothing is stopped). A thrown error comes back as the expression's own message, without evaluator stack frames. On a user's browser a **background tab is frozen**: its timers, fetches and other async work wait until `Target.activateTarget` brings it to the front, while synchronous expressions run either way. An unsettled promise on such a tab says so and names the fix. If the tab is closed while the expression runs, the call fails with code `TARGET_CLOSED`, not as a navigation.

`Target.sendCommand` sends one raw CDP command to the tab's own session. It acts on that tab only: browser-level `Target.*` commands that list, attach to, create or message other targets (`Target.getTargets`, `Target.attachToTarget`, `Target.createTarget`, `Target.setAutoAttach`, `Target.sendMessageToTarget`, …) and commands that end or reconfigure the whole shared browser (`Browser.close`, `Browser.crash`, permission changes) are refused; `Target.activateTarget`, `Target.getTargetInfo` and `Target.closeTarget` are allowed for the tab itself. Use the dedicated Target tools for the rest. The same URL policy as every other tool applies to URL-like params (no `file://`, not navigator's own address).

`Runtime.getConsoleMessages` returns captured console messages, page errors, and request failures for a target. Its optional `limit` defaults to 30 and is capped at 100. `Network.getRequests` returns the target's rolling 200-request buffer; use optional `limit` (1-200), URL `filter`, `failedOnly`, or exact `status` to narrow it.

## Failure Handling

- **Tool unavailable:** enable DevTools with `ENABLE_DEVTOOLS_MCP=1`, remove the name from `DISABLE_TOOLS`, or update the API-key tool allow-list.
- **Unknown or expired target:** create it again. Any successful DevTools interaction refreshes its five-minute inactivity timer.
- **Locator did not match:** inspect `DOM.getDocument`, then use one exact CSS selector or XPath. Failure responses include candidate controls when available.
- **Timeouts name the step that hung.** A timeout error reads `<operation> timed out after <ms> while <step>` — `waiting for an earlier command on this tab to finish`, `attaching to the tab`, `waiting for the page to load`, `running the expression in the page`, or `stopping …` — and says what navigator stopped. Each step's deadline is sized from what is left of the call, so a call that waited in the tab's queue cannot start a step that outlives it. On a user's browser, steps also end before the relay's own 60-second reply deadline.
- **Screenshot of a background tab in a user's browser:** a real browser does not paint background tabs, so the capture fails at once with code `TARGET_NOT_VISIBLE`. Bring the tab forward with `Target.activateTarget` first (that is visible on the user's screen), then capture.
- **User browser reconnected:** when the extension's link drops and comes back (reconnect, sleep and wake), a call in flight fails. A navigate fails with code `CONNECTION_LOST`, which says the page state is unknown. The next call on an existing tab re-attaches it on the new connection under the same id, and a load navigator started that the drop cut off is stopped first. A tab that no longer exists is reported as lost.
- **Page timeout or navigation failure:** inspect `Runtime.getConsoleMessages` and `Network.getRequests`, then check `/health` for browser or capacity trouble. Raise `BROWSER_OP_TIMEOUT_MS` only for a demonstrated slow page.
- **Reference cannot resolve:** references are process/data dependent. Search or fetch the URL again to obtain a current reference.
- **Schema error:** remove unsupported fields and use one allowed target mode. Tool schemas intentionally reject unknown input instead of silently ignoring it.
