# 83 — Script sandbox and extraction fixes

## Status: In progress (2026-11-24) — 12/12 code fixes done with unit tests; full suite 1091 pass / 3 fail (the 3 = baseline `GET /console` dist-not-built failures). Tool description, console `FLOW_STATES` and docs/AGENTS.md absorption done by the coordinator (full suite 1092 pass / 3 baseline fail). Remaining: live MCP verification after a container restart.

Bugs found in review. One section per fix, each with how it is tested.

## Checklist

- [x] §1 Script sandbox escape (host objects in the vm context; `page.goto(file://)`)
- [x] §2 Async scripts unbounded (`while (true) await 0`, long awaits)
- [x] §3 `dedupeAndMergeResults` spends the per-engine limit on duplicates; Google nested row selectors
- [x] §4 Flow `wait` step passed Playwright `{ state }` to Puppeteer
- [x] §5 Unmatched pages ignored the wildcard hint during wait + stabilize
- [x] §6 Flow stages cut at 60K without `truncated`
- [x] §7 Readability's hidden whole-body fallback
- [x] §8 Path patterns: case-sensitive pattern vs lowercased path; `/*` matched `/`
- [x] §9 Block priority sort turned `high` (0) into 1
- [x] §10 Post-processor kept the tail; ran after truncation with stale flags
- [x] §11 Cached-HTML path (`/extract?cacheHtml=1`) skipped domain hints
- [x] §12 Link heading walk visited body's top-level children in reverse
- [ ] Live MCP verification (restart container; `web_fetch` with `script` incl. an escape attempt and a `while(true) await 0`; Google `web_search` limit 5 → 5)
- [x] Absorb into `docs/extraction/extraction-and-hints.md` (script sandbox contract) + `docs/api/tool-reference.md`; update AGENTS.md "Script Extraction Hints" learning (sandbox is now a worker + membrane, not a bare vm context)
- [x] `src/mcp-server.js` `web_fetch.script` description: page is a whitelisted proxy, values are JSON, no element handles
- [x] `src/web-console/src/pages/hints/constants.js` `FLOW_STATES`: add `"detached"`

## §1 + §2 — Script sandbox (worker + membrane + page bridge)

**Problem.** `runScriptExtraction` gave `vm.createContext` host objects (`page`, `Object`, `Promise`, `Error`, `console`, timers, `URL`, …). `Object.constructor("return process")()` or `page.constructor.constructor(...)` returned the host `process` → fs, `.env`, the key DB. `page.goto("file:///app/.env")` bypassed `src/url-policy.js`. The vm `timeout` covered only the synchronous prologue: `while (true) await 0;` starved the server's event loop forever, and an await longer than `timeoutMs` finished normally.

**Design** (`src/script-sandbox/`):

| Layer | File | Role |
|---|---|---|
| main thread | `index.js` `ScriptSandbox` | One `worker_threads` Worker per run; wall-clock deadline and `AbortSignal` → `worker.terminate()` (a real kill). Worker runs with `env: {}`, `resourceLimits`, `--experimental-vm-modules` (needed for the import callback). |
| main thread | `page-bridge.js` `PageBridge` | Executes a frozen WHITELIST of page ops on the real Puppeteer page. Options picked field-by-field (primitives), timeouts clamped to the remaining budget, `goto` URL checked with `assertAllowedUrl`. |
| worker | `worker.js` `SandboxWorker` | vm context created from `Object.create(null)`; bridges primitives only; forwards page calls over `parentPort`; runs real timers; does WHATWG URL parsing for the context. |
| vm context | `context-bootstrap.js` `bootstrapContext` | Evaluated from its **source text** inside the context, so `page`, `console`, timers, `URL`/`URLSearchParams`, promises, errors and the result handoff are all context-realm objects. The single worker function it holds (`bridge`) is closure-captured, never exposed, returns only strings/undefined and never throws into the context. Intrinsics are captured at bootstrap; `Error.prepareStackTrace` is locked; dynamic `import()` (incl. eval'd) rejects with a context-realm error via the context-level `importModuleDynamically`. |
| shared | `compile.js` `compileScriptSource` | The single compile path — `validateScript` (domain-hints.js) now calls it too (it previously had its own `new vm.Script`). Adds the literal-newline hint to "Invalid or unexpected token". Re-exported from `domain-hints.js`. |

**Script-facing API.** `page`: `url()` (sync, tracked after every call), `title`, `content`, `goto`, `reload`, `goBack`, `goForward`, `waitForNavigation`, `waitForNetworkIdle`, `waitForSelector`, `waitForFunction`, `evaluate`, `$eval`, `$$eval`, `click`, `type`, `focus`, `hover`, `select`, `keyboard.{press,type,down,up}`, `mouse.{click,move,wheel}`; `capturePageState()`; `console.*`; `setTimeout/setInterval/clear*`; `queueMicrotask`; `URL`; `URLSearchParams`; standard JS built-ins.

**Behavior changes for existing scripts.**
- Values cross as JSON: `evaluate`/`$eval` args must be JSON-serializable; functions are sent as source (`fn.toString()`) and evaluated in the page via `Runtime.evaluate` (CSP-independent), so — as in Puppeteer — they cannot close over script variables.
- No element handles: `page.$` / `page.$$` reject with a pointer to `$eval`/`evaluate`; `waitForSelector` resolves `true` (or `null` for a resolved `hidden` wait) instead of an ElementHandle; navigation methods resolve `{ status, url, ok }` instead of an HTTPResponse.
- Not available: screenshots, viewport, cookies, frames, `page.browser()`, CDP sessions, anything else outside the whitelist.
- The script's return value is JSON round-tripped (Dates → ISO strings, `undefined` fields dropped); a non-serializable result fails with a clear message. Result coercion is unchanged (string → `{ text }`, object needs `text`).
- Timer ids are numbers; exceptions in timer callbacks are logged as `[script]` console errors instead of crashing the process.
- ~35 ms worker start per run.

**Tests** — `tests/script-sandbox.test.js` (44): constructor escapes from Object/Array/Promise/Error/`this`/global proto/console/page/page methods/keyboard/capturePageState/timers/URL/returned promises/resolved values/rejected page calls/unknown-op errors/timer-callback `this` + `caller`/dynamic and eval'd `import()`/`prepareStackTrace`/stack overflow (incl. at the bridge) — none reaches `process`; `while (true) await 0` killed at 300 ms while a host `setInterval` keeps ticking; sync `for(;;)`; long await vs 150 ms budget; abort signal; `file://` and disguised ` FILE://` goto rejected without touching the page; whitelist rejects `browser`/`constructor`/`__proto__`; timeout clamping; URL/URLSearchParams; JSON-serializability; validateScript ⇄ sandbox agree. Existing `runScriptExtraction (plan 43)` tests in `tests/search.test.js` pass unchanged.
**Live check (pending):** `web_fetch` with `script: 'return Object.constructor("return typeof process")()'` → `undefined`; `script: 'while(true) await 0;'`, `scriptOptions.timeoutMs: 2000` → "timed out after 2000ms" and the server keeps answering `/health`.

## §3 — Per-engine limit counts unique URLs

`dedupeAndMergeResults` (now exported) checks `byUrl` before spending the engine's budget; a duplicate only fills a missing snippet. `src/engines/google.js` keeps only the innermost matched rows (`#rso > div` ⊃ `.MjjYud` ⊃ `.g`) and drops repeated URLs in-page, so no redirect is resolved twice.
**Tests:** `tests/extraction-fixes.test.js` (12 dup rows, limit 5 → 5 unique, snippet filled); `tests/engines.test.js` "google keeps one row per result when the row selectors nest" (6 nested rows → 6 results).

## §4 — Flow `wait` states

`waitForSelectorState(page, selector, state, timeout)` (search.js, exported): `visible` → `{visible:true}`, `hidden` → `{hidden:true}`, `attached` → plain wait, `detached` → `waitForFunction(!document.querySelector(sel))`. `detached` added to `FLOW_STATES`. A hidden/detached gate is not passed to `stabilizePage` as the content-wait target.
**Tests:** `tests/search.test.js` "maps wait-step states onto Puppeteer options" (no `state` key ever reaches Puppeteer; detached predicate checked under jsdom); the existing wait-step test now expects `{ visible: true, timeout }`.

## §5 — Wildcard during wait + stabilize

`browserOpenAndExtract` tracks `matchedHint` separately; `hint = matchedHint || wildcard` right after the first DOM resolution, and the post-stabilization retry only replaces it when a candidate matches.
**Tests:** `tests/extraction-fixes.test.js` — unmatched domain waits for the wildcard's `waitForSelector`; a domain whose only candidate has a missing `requireSelector` waits for the wildcard's selector, not the gated hint's.

## §6 — Stage truncation is reported

`renderContentBlocks` cuts with the pipeline's contract (`slice` + `truncated: true`); `renderExtractedStage` carries it; `mergeExtractedStages` flags truncation when any stage was cut, so the truncation note appears. (This also fixes silent truncation of non-flow `content.blocks` hints.)
**Tests:** ~80K-char stage with `maxChars: 200000` → "Response truncated"; `renderContentBlocks` flag unit test.

## §7 — Readability has no internal fallback

Removed the `browserText > 1.5× article` whole-body swap from `extractors/readability.js`; ExtractorChain's coverage check (visible text after skip selectors, ≥20% or <2000 missing) is the single fallback mechanism and names itself via `extractorNote`.
**Tests:** news-like page whose `browserText` counts big nav + footer → extractor `readability_to_markdown`, article present, footer absent.

## §8 — Path pattern matching

`compileGlob` compiles with the `i` flag (paths are already lowercased) and `*` = `[^/]+` (exactly one non-empty segment). Existing `domain-hints.json` patterns still match their `testUrls` (existing test).
**Tests:** `tests/domain-hints.test.js` — uppercase `/Docs/API/*` and `/Markets/**` match; `/*` matches `/craftpip`, not `/` or `/a/b`; `/*/*` needs two segments.

## §9 — Priority sort

`order[a.priority] ?? 1`.
**Tests:** medium declared before high → high renders first.

## §10 — Post-processor input/ordering

`post-processor.js`: `truncateHead` keeps the first `maxInputChars`. `extractors/index.js`: post-processor runs on the full extractor output, then the single `truncateResult` runs last, so `text`/`truncated`/`textOriginalLength` describe the returned text; internal `_rawHtml`/`_screenshotInput` are stripped from the result.
**Tests:** `tests/post-processor.test.js` head-keeping (title kept, footer dropped); `tests/extraction-fixes.test.js` post-processor gets >maxChars input, 500-char output → 100 chars, `truncated: true`, `textOriginalLength: 500`.

## §11 — Cached-HTML path matches domain hints

New `serveFromCachedHtml()` (search.js) parses once, picks the first domain/path candidate whose `requireSelector` is present in the parsed DOM (`firstMatchingHintInDocument`), else the wildcard/override; replays snapshot-replayable flows, otherwise extracts (links first, then text, sharing one DOM).
**Tests:** cached HTML with `.special` → domain hint's `text` extractor and skip selector applied, no page opened; without `.special` → not the domain hint.

## §12 — Link heading order

The pre-order stack walk now pushes the body's children reversed too (document order).
**Tests:** `<h2>First</h2><a>A</a><div><h2>Second</h2><a>B</a></div>` → A: First, B: Second.

## Also tidied

Unused `runScriptExtraction` params removed; `html-to-markdown.js` dead `bestText` + wrong doc comment; `helpers.js` useless regex escape; unused test import. ESLint clean on all touched files.
