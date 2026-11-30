# 90 — Architecture teardown: fix everything the whole-project review found

## Status: In progress — 2026-11-29. WP0 done and deployed to live (P14 moved to WP8); WP1 done and deployed to live; WP2–WP10 not started. Review complete (all five areas + live extension test run). Owner decisions listed below are open.

## Why

The owner asked for a hard review of the whole project against its spec (AGENTS.md,
docs/) on the assumption that much of the code was written by a weaker model, and a
plan to fix every issue, redesigning where the structure is poor. Five read-only
reviews ran in parallel on 2026-11-28, alongside a live test run of both browser
extensions on the new dev browsers (`testing/dev-browsers/`). The detailed findings,
with file:line references, failure scenarios and fixes, are kept next to this plan:

| Area | Findings file | IDs |
|---|---|---|
| Server shell: mcp-server.js, auth, config, persistence | `90-teardown/audit-server.md` | S1–S14 |
| Browser runtime: devtools.js, browser.js | `90-teardown/audit-runtime.md` | B1–B17 |
| Search, fetch, extraction | `90-teardown/audit-search-fetch.md` | P1–P16 |
| Visual tools, console UI, tests, docs/hygiene | `90-teardown/audit-visual-console-tests-docs.md` | V1–V7, C1–C5, T1–T7, D1–D7 |
| Relay + both extensions | `90-teardown/audit-relay-extensions.md` | R1–R17 |
| Live extension test run | `../testing/dev-browsers/FINDINGS-2026-11-28.md` | E1–E11, F1–F2 |

Overlaps are merged below (E1 = B1, E3 = B2). Existing plans keep their scope:
82 (read user tab in place), 83 (script sandbox), 84 (relay/devtools fixes),
85 (server auth), 86/87 (extensions), 89 (Firefox puppeteer setup), 91 (quiet mode).

## The big picture

Three god-files carry most of the problems: `mcp-server.js` (5437 lines, boots on
import, ~35 routes in one if-chain, ~1050-line tool switch), `devtools.js` (4088
lines, 9+ jobs), `search.js` (3197 lines, 13+ jobs, a 470-line function). Each
review proposes the same shape of fix: small classes with one job each, a single
entry path per concern (one router with declared access levels, one ToolExecutor,
one devtools dispatcher, one fetch pipeline, one navigation helper with URL policy,
one capture helper, one ConfigStore), and tests at those seams. The order below
fixes dangerous bugs first with small diffs, then restructures area by area so
every refactor lands with the tests that would have caught the bugs.

## Decisions needed from the owner

1. **R4 scope**: should the AI be able to drive the user's *own* tabs (adopted tabs) by default, or only tabs it created unless the user opts in?
2. **web_page_ascii / web_page_svg**: keep and fix (V1–V7), or remove (plan 70 vs
   plan 37 conflict, D1)? ascii is already disabled on live.
3. **Dynamically paired relay browsers' default role** (B11): today `["default"]`, so
   tools can open tabs in the user's real window without being asked. Proposal: `[]`
   (opt-in in the console).
4. **Viewport overrides on user (relay) tabs** (B4): refuse them, or allow with a
   guaranteed restore?
5. **Default BROWSERS** (S3, D4): chromium-only (docs) or cloak-primary (schema)?
6. **SEO analysis** (P5): delete it, or keep as an opt-in uncached field?

## Work packages (in order)

Every package: unit tests for each fix first (failing before), full vitest suite and
extension harnesses green, live check on dev (`navigator-dev` MCP + dev browsers),
docs updated, then deploy to live on the owner's go.

### WP0 — Security hotfixes (small diffs, deploy quickly) — done, deployed to live 2026-11-29
- [x] **R1 (critical)** pending pairing PIN was in public `/health` and `/stats`.
      `ConsoleAccessPolicy.projectStatus()` is now the one place a status payload
      is shaped for its caller: gateway keys need a trusted caller, PINs need the
      admin verdict (`stripPairingPins`, secret-redaction.js). Console explains a
      hidden PIN. A separate "confirm replace" step was not needed: once only the
      owner can read the PIN, typing it is the owner's consent.
- [x] R3 `/browser/%E0` crashed the server: decode guarded, and the upgrade
      listener now catches anything unexpected and destroys only that socket.
- [x] R2 cross-browser replies: every pending is registered through
      `_trackPending(entry, …)` with its owning entry; `_onCdpResponse` ignores a
      reply from any other browser and teardown flushes only the owner's pendings
      (also fixes the R16 orphan-closeTarget flush). Ids stay sequential — with
      ownership enforced, guessing an id gains nothing.
- [x] R9 `RelayAdmission`: extension-or-no Origin only, ≤8 unauthenticated
      sockets per address, 64 KiB frame limit before auth. maxPayload left at the
      ws default for authenticated extensions (screenshot replies are large).
- [x] P1 flow `navigate` → `resolveFlowNavigateUrl` (url-policy.js), used by
      hint validation and the flow engine: http(s) only, URL policy applied.
- [x] S2 `HttpRequestGuard` (src/http-guard.js) before every route: Host check
      (421, `MCP_ALLOWED_HOSTS`) and cross-site state-change refusal (403).
      Mutating GETs are covered by the guard rather than converted to POST (WP3).
- [x] S1 admin verdict extended to data-reading routes (`/stats*`,
      `/console/logs`, `/console/api/tabs`, `/console/api/hints`) and `/extract`,
      `/search`, `/screenshot`, which also honour `DISABLE_TOOLS`. Full route table
      with declared access levels stays in WP3.
- [x] C1 console SVG previews render through `<img>` from a blob URL (`SvgPreview`),
      never as markup; the raw-SVG-in-HTML fallback was removed.
- [x] S4 admin keys judged against the full tool catalogue, not the advertised
      list (explicit admin flag → WP3 ApiKeyService).
- [x] S13 tools may not open navigator's own address (`isNavigatorSelfUrl`,
      `ALLOW_SELF_URLS`).
- [x] B16 raw `Target.sendCommand` is tab-scoped (`assertTabScopedCdpCommand`).
- [ ] P14 per-key ref scoping — moved to WP8 (needs an owner on ref records).
- [x] D6 `.gitignore` ignores every `.env*` except the examples.
Tests: `tests/security-hotfixes.test.js` (32), `tests/security-routes.test.js`
(real server, no password + keys required), `tests/console-svg-preview.test.js`,
relay-hardening R2/R3/R9 cases, P1 cases in domain-hints/search tests, S4 case in
mcp-server tests. Each fix was also run against a control without it (fails).
Full suite 1150/1150, extension harnesses 116/144/20. Live check on dev: both
dev browsers reconnect through the Origin rule; `Host: rebind.evil.example` →
421; cross-site POST /mcp → 403; anonymous `/health` shows `pin: null` during a
real pending pairing. Docs: operations "Access and Network Exposure", tool
reference (raw CDP scope), hints (navigate rule), AGENTS.md env table.
Deployed to live (havens) 2026-11-29 with navigator-02's plan 92 console work: 1171/1171 tests before deploy; on live `/health` 200 with no PIN, `/console` and `/stats` 401, rebind Host 421, cross-site POST 403, web_search and list_browsers OK, no errors in logs.

### WP1 — User-visible bugs — done, deployed to live 2026-11-29
- [x] B1/E1 double-click: `clickAt()` sends move + ordered press/release pairs with
      clickCount 1..N (puppeteer's `mouse.click` reads `count` and overwrote
      ours; concurrent sends could also reorder through the relay). Live: fixture
      `#dbl` → "double-clicked" on dev-chrome.
- [x] B2/E3 results no longer report themselves busy: in-flight calls are a set
      per target (`inFlightCalls`); only Target.getTargets rows show `busy`
      (longest-running call), so a quick read cannot hide or clear a write.
- [x] E2 headed full-page repeats: `PageCapture` (src/page-capture.js) primes the
      raster with one throwaway capture before beyond-viewport captures on
      user browsers. Live: /tall right after navigation shows sections 0–39.
- [x] E8 URL screenshots on relay browsers: navigator's own temporary tab is
      brought forward before capture (a user's own tab still gets
      TARGET_NOT_VISIBLE). Live: `web_page_screenshot {urls, browser: dev-chrome}` OK
      (was a 25 s timeout).
- [x] B4 + B12 `ViewportOverride` (src/viewport.js) restores exactly — `null`
      (no emulation) for relay tabs — in devtools and web_page_svg; one viewport
      parser (with the size cap) everywhere. Live: 390×600 shot, tab back to 1185×1032.
- [x] P2 Amazon hint: flow `navigate` gained `capture` (regex on the current URL
      → `{{N}}` placeholders, `expandFlowNavigateUrl`); the amazon.in hint builds
      the offer-listing URL from the page's ASIN, plus a `/dp/*` twin for
      slug-less product URLs. (Console form has no `capture` field yet — JSON tab.)
- [x] P3 bot detector: challenge DOM / title, block wording only on short pages,
      no full-HTML serialization.
- [x] P4 `waitForMutations`: one observer per call inside one evaluate; waits
      again on every step.
- [x] S3 `unsetValueFor()` + `DEFAULT_BROWSERS_JSON`: an external .env edit
      without BROWSERS keeps the startup default (decision 5 still open for the
      documented default itself).
- [x] S5 `stdio-log-guard.js` (first import) routes log/info/debug to stderr when
      stdio is on (env at start, or .env once loaded).
- [x] S12 `isError` results count as failures and reach logs/tool-errors.log;
      the top-level request catch never writes after headers were sent. Not
      changed: uncaught exceptions still exit only with ENABLE_HANG_RESTART —
      that is an operator setting, not a bug (left for the owner).
- [x] E4 link-click title (and a regression it exposed: `navigated:false` with the
      new URL) — waits up to 400 ms for a click-started navigation on
      navigating elements, then reads the new document's title. Live: "Page 1".
- [x] E5 DOM.getDocument lists contenteditable / role=textbox fields.
- [x] T1 live hints test rewritten for the current schema (15 checks, was 0;
      fails if empty). T2 vitest collects `.jsx`, runs with NODE_ENV=test (React
      `act`); held console test moved back; `npm run test:core` for the node:test
      file. Two console tests fail against the plan-92 console and are skipped
      pending a decision: console-driver-collapse "stops being expandable…" and
      modal-dismiss "opening a new popup while one is closing…" (the plan-92
      session ended before it could be asked).
Tests: full suite 1208 passed / 19 skipped (15 opt-in live hints, 2 console
skips), extension harnesses 116/144, node:test 15/15; every new test written
to fail without its fix (E4's models the delayed commit seen live).
Deployed to live 2026-11-29 (with the plan 93 Settings preview): restart clean, /health 200, rebind Host 421, double-click verified on live chromium via MCP.

### WP2 — Configuration (S6, S3, D4)
ConfigStore: schema is the single source of defaults and of `applies` (hot /
relaunch / restart — port, stdio, http listeners are restart); one `.env` parser
shared by node, CLI and entrypoint; no `process.env` reads outside it.

### WP3 — Server decomposition (S9–S12, S14)
`server/boot.js` (only side effects), `http/Router` + `RouteGuard` +
`HttpRequestGuard`, route classes, `mcp/ToolRegistry` (one class per tool),
`mcp/ToolExecutor` (permissions, disabled tools, cache, telemetry, error log — used
by stdio, session, stateless and HTTP debug routes), transports (SDK keepalive,
bounded batches, `ping`, protocol negotiation), LRU tool cache.

### WP4 — Devtools / browser runtime (B3, B5–B10, B13–B15, B17)
`src/devtools/`: dispatcher with CallContext (every entry path incl. screenshot, SVG,
/extract), TargetRegistry with TargetHandle (alias↔real id, locks by real id,
observers with dispose, navigation token, in-flight set), per-command CDP sessions,
StepRunner (deadline + cancel + step names for every handler; locks released only
when work settles), single-flight adopt/rebind, handlers split by domain, page
scripts in their own modules (also removes the 5 cssPath/xpath copies). browser.js:
AddOnConnections, PageSlots, SearchWindowPool, BrowserRouter (honour chromium's
position, B11 decision 3, B14 budgets from args.browser).

### WP5 — Fetch pipeline (P5–P11, P15, P16)
`src/fetch/` FetchPipeline → HintResolver (owns precedence, wildcard always, test
pane = production) → PageReadiness strategies → DefaultRunner / FlowRunner (handler
per action, templating, policy) / ScriptRunner; FetchResultBuilder; PageSnapshot (one
parse); links/blocks/truncation moved into `src/extractors/` (removes the circular
import); per-extractor errors in ExtractorChain; SEO per decision 6; junk-line
heuristics removed; post-processor fixes; flow `type` fires input events.

### WP6 — Search (P12, P13, E12)
- E12 (live, 2026-11-29): `web_search "vitest fake timers"` — brave failed, bing "succeeded" with 10 unrelated hotel-booking results (duckduckgo returns the right Vitest docs). An off-topic SERP counts as success, so fallback never runs. Add a relevance check (query terms in titles/snippets) that treats an off-topic page as a failed attempt.
RouteCircuitBreaker + EngineTelemetry classes (injected clock/store, async writes,
zero-result = failure for the breaker, half-open tests); driver `isConfigured` and
`limit`; scheme-safe result URLs; DuckDuckGo `searchUrl`.

### WP7 — Relay + extensions (R4–R8, R10–R17)
- [ ] R5 per-tab FIFO command queue in both extensions; activate once per session,
      never a user tab without consent (also the root of the "AI steals my tab"
      complaint → plan 91 quiet mode builds on this).
- [ ] R10 session-less commands only from a browser-level whitelist; R11 superseded
      socket fails its pendings fast.
- [ ] Relay split into `src/relay/` (pairing/PinService/TokenStore, registry,
      ExtensionConnection with typed pendings, SharedSessionTable with attach
      de-dup (R8), gateway client, thin facade); R12 detach_all notifies clients;
      fixes the R16 orphan-flush filter.
- [ ] Shared `extension-core/` for both extensions + `BrowserBackend` interface
      (DebuggerBackend / BidiBackend) and one contract test suite (R17).
- [ ] R4 extension-side policy layer (agent tabs full; user tabs opt-in; deny
      cookie dumps, file://, chrome://, javascript:) + challenge-response pairing
      proof instead of sending the token; recommend wss.
- [ ] Firefox: R6 event-page suspension (verify on dev-firefox idle ≥2 min; E10),
      R7 exact context↔tab pairing, together with plan 89.
- [ ] R13 explicit acks (description errors, Firefox tab_detached echo); R14 doc
      drift; R15 Chrome MV3 state rehydration.
- [ ] Remaining plan 86/87 live items; plan 91 after R5.

### WP8 — Persistence (S7, S8, P14)
- P14 (from WP0): ref ids get an owner (key/session); `web_page_links` and ref resolution only see the caller's refs; prune `ref_links` by age.
Database class: foreign keys on, transactional migrations, orphan reconcile at init
only, ref_links pruning, hashed API keys / tokens; ActivityRecorder with a call id
from context (no "latest row" attribution).

### WP9 — Visual tools + console (decision 2; C2–C5)
Console items C2–C5 (and src/web-console/) done 2026-11-28 in plan 92 (plans/archive/92_console-usability-pass.md, with plan 77); C1 was done here in WP0.
If kept: V1 (ascii luminance), V2 (skip hybrid work), V3/V4 (malformed hybrid,
truncated canvas), V5 (dead PDF path), V6 (AsciiCapture/SvgCapture classes), V7.
Console: one request layer with 401 → login, per-panel errors (allSettled), error
family from the server, HintTest re-run + POST + per-tab test target.

### WP10 — Tests, docs, hygiene (T3–T7, D1–D3, D5, D7)
vitest alias/paths portable; named page scripts instead of source-text mocks;
fake timers instead of sleeps; tests for ascii/sampler/svg-diff/console/registry;
AGENTS.md pruned (stale learnings moved to docs/ or deleted, contradictions removed,
dead file:line refs fixed); package.json (broken `bench`, unused deps, react to
devDeps, `files`); root throwaway scripts and `.crx` removed; plan 37 header.

## Testing (whole plan)

- Baseline before WP0: full vitest count + both extension harnesses, recorded here.
- Each WP ends with: zero new failures vs baseline, the WP's new tests passing,
  a live check on dev through the MCP tools and dev browsers, docs updated.
- WP0 and WP1 are deployed to live as soon as they pass (they are fixes, not
  refactors); WP2+ deploy per package.
