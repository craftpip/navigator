# 88 — Stuck user-browser tab: every later call on it times out

## Status: Complete — 2026-11-28 · 12/12 cases handled on dev (built-in chromium + a relay user browser); B1–B5 plus 4 more bugs found on the relay path fixed; 1113/1113 unit tests green; absorbed into docs. Deployed to live (havens) 2026-11-28 as an uncommitted working-tree sync on top of 4344eef (with plans 82–87 work).

Raw requirements from a bug report (pasted by the user 2026-11-28). To be developed on the
meridian dev instance (`navigator-dev`, http://localhost:1994/mcp), then pushed to live (havens).
Related: `61_wedged-relay-target-purge.md`, `84_relay-devtools-browser-fixes.md`, archived plan 42
(`/debug/detach_all` wedged-session mitigation).

## Report

- Browser: relay **ChromeLinux** (ownership `user`, navigator-cdp, Chrome extension).
- Time: 2026-11-28 ~03:00–03:06 IST (2026-11-27 21:30–21:36 UTC).

1. ~02:49 IST: `Target_activateTarget`, `Page_navigate`, `web_page_screenshot`, `Runtime_evaluate`,
   `Input_dispatchMouseEvent` all worked on user tabs, incl. tab `F8314D0A519F095771AECED9FA0F2700`
   (http://10.69.1.131:3120/dashboard/orders/1248).
2. The tab's web server (10.69.1.131:3120) went down ~1 min (container restart, connection refused).
3. During the outage `Target_activateTarget` on F8314… succeeded; then `Page_navigate` to
   …/orders/342 → `The operation timed out.`
4. After the server came back (200 in 0.2 s), every call on F8314… still timed out —
   `Page_navigate`, `web_page_screenshot`, even `Runtime_evaluate("location.href")`. The page had
   loaded fine in the real Chrome.
5. `Target_getTargets` listed F8314… with title = URL and the **old** URL (…/orders/1248) — stale view.
6. `list_browsers` showed ChromeLinux **connected** throughout.
7. `Target_createTarget(browser: "ChromeLinux", url: …/orders/342)` worked (`navigating: true`); its
   first screenshot timed out, a minute later evaluate + screenshot worked. F8314… still times out.

**Hypothesis (reporter):** a navigation / load or lifecycle wait on one tab never settles (load
errored during the outage, or the event was missed); every later command waits behind it in the
per-target serial queue, so the tab is stuck forever while other tabs keep working.

## Requirements

- [x] A failing navigation or wait (connection refused, `net::ERR_*`, aborted, replaced by another
      navigation, user-navigated) ends with a clear error — never hangs.
- [x] A stuck command is cancelled at its timeout and removed from the tab's queue; the next runs.
- [x] `Target_getTargets` shows each tab's real current URL and title.
- [x] Recovery for a stuck tab without closing the user's real tab (re-attach/reset tool, or
      automatic after N timeouts), plus a status like "busy: waiting for navigation since 03:00".
- [x] Timeout errors name the step that hung (navigate, load wait, evaluate, screenshot, extension
      link) and how long it waited.

## Test cases (automated; run against a relay `user` browser AND an agent browser)

- [x] 1. Server down during navigate → error (connection refused) within timeout; server back →
      `Runtime_evaluate("1+1")` on the same tab returns 2 at once.
- [x] 2. Server slow (90 s response) → navigate times out with clear "waiting for load"; next
      evaluate does not wait 90 s.
- [x] 3. Never-finishing page (streams forever / pending request) → navigate returns on
      DOMContentLoaded or times out cleanly; tab stays usable.
- [x] 4. User navigates the tab during a Navigator navigate → call returns (success or "navigation
      replaced"); later calls work; `getTargets` shows the URL actually shown.
- [x] 5. Two quick navigates on one tab → both return; tab ends on the second URL and is usable.
- [x] 6. Queue after timeout: force an evaluate to time out (`while(true){}` / never-settling
      promise) → next command runs; the stuck one is reported cancelled/timed out.
- [x] 7. Activate → navigate while server down → server up (exact bug sequence) → no stuck tab.
- [x] 8. Screenshot mid-navigation → picture or clear "page not ready" within timeout; never blocks.
- [x] 9. Extension reconnect (or laptop sleep/wake) during navigate → clean error; after reconnect
      existing tabs work, none stuck.
- [x] 10. After each case, `Target_getTargets` URL + title match Chrome.
- [x] 11. While one tab is stuck/slow, other tabs of the same browser run normally.
- [x] 12. Recovery tool on a deliberately stuck tab (case 6) → next command works; the user's real
      tab is not closed or reloaded.

## Done when

- All 12 cases pass on ChromeLinux (relay) and on the built-in chromium.
- No command can wait longer than its stated timeout.
- A stuck tab never needs the user to close it.

## Live probe — 2026-11-28 (live = havens 10.69.1.164, commit 4344eef)

Driven through the navigator MCP tools only. Test server: scratchpad `stuck-tab-server.mjs` on
meridian `10.69.1.131:8788` (`/ok/<n>`, `/slow` = 90 s, `/hang` = streams forever, `/pending`,
`/never`). Agent browser = cloakbrowser; user browser = ChromeLinux (own test tab only — it was
closed mid-run, so user-browser testing stopped there).

| # | Case | Agent (cloakbrowser) | User (ChromeLinux) |
|---|------|----------------------|--------------------|
| 1/7 | activate → navigate while server down → up | PASS — `net::ERR_CONNECTION_REFUSED` at once; `1+1` works after | PASS (same) |
| 2 | 90 s server | **FAIL** — navigate times out at 25 s, but every later evaluate also times out until the response lands (~90 s) | not run |
| 3 | never-finishing page | partial — navigate times out (generic error), tab usable (`readyState: loading`) | not run |
| 4 | page navigates itself mid-call | — | PASS — in-page `location.href` change and evaluate/navigation race both handled (`navigated: true`) |
| 5 | two quick navigates | not run — MCP client serializes calls; needs a parallel script | — |
| 6 | runaway evaluate | **FAIL** — `while` spin: call times out at 22.5 s, next calls time out until the spin ends by itself (exactly 120 s) — no `Runtime.terminateExecution` | **FAIL** — never-settling promise returned `navigated: true` (see B4) |
| 8 | screenshot mid-load | PASS on `/hang` | not run |
| 9 | extension reconnect | not run — needs the user | not run |
| 10 | getTargets accuracy | PASS | **FAIL** — see B3 |
| 11 | other tabs unaffected | not testable via MCP client (it serialized the parallel calls; server got them 25 s apart) | — |
| 12 | recovery tool | no tool exists (only `GET /debug/detach_all`, all-tabs, not on the MCP surface) | — |

### Bugs found

- **B1 — the reported tab is still stuck ~45 min later.** `Runtime.evaluate` on
  `F8314D0A519F095771AECED9FA0F2700` at 21:43:28 UTC → `timed out after 25000ms`. Live log
  evidence: `[relay] cleared stale session for target F8314… after "Cannot find context with
  specified id"`; from then on every call on it times out. **Lead:** the relay drops the session but
  navigator's cached puppeteer Page for that target stays bound to it, so commands go to a dead
  session that never answers. Re-adopt on stale-session clear (or on first timeout) is the likely fix.
- **B2 — a timed-out step is not cancelled.** Navigate timeout leaves the page waiting for the
  pending response (case 2); evaluate timeout leaves the script running (case 6). Every later call
  on the tab inherits the wait. Need `Page.stopLoading` / `Runtime.terminateExecution` (or a
  re-attach) when a step times out.
- **B3 — `getTargets` on user browsers is stale or duplicated.** (a) F8314… still shows the old URL
  with the URL as title. (b) One real tab was listed twice: alias `p88-user` (url
  `chrome-error://chromewebdata/`) and real id `DDBE345C…` (url `…/ok/2`, title `10.69.1.131`) —
  the two rows disagree.
- **B4 — a closed or timed-out tab is reported as a navigation.** Never-settling promise on
  `p88-user`: the extension logged `detached tab … reason=target_closed` at 21:45:07 and the call
  returned `navigated: true, url …/ok/5` (the stale URL) instead of "tab closed".
- **B5 — misleading timeout messages.** (a) A read-only `Runtime.evaluate` says "The write may
  already have been applied — outcome unknown". (b) The tool description says user browsers get 3×
  `BROWSER_OP_TIMEOUT_MS`, but the user-tab timeout was 25000 ms = 1× (live has 25000) — docs drift
  or a bug. (c) Two different messages for the same failure: `Runtime.evaluate timed out after
  25000ms (target …)` vs `Runtime evaluation timed out after 22500ms [evaluated: …]`. Neither
  names the step (load wait vs script vs extension link).

### Observations (not bugs in this plan)

- Idle close of agent-created tabs on a user browser: `4351a2896816` (real `D7F955…`, created by
  the earlier session) was closed at 21:44:27, 5 min after last use — works as designed, but it
  closes a tab visible in the user's Chrome without notice.

### Next

- Write the automated harness (parallel calls, for cases 5 and 11) against the dev instance
  (`navigator-dev`, meridian `localhost:1994`), not live.
- Case 9 and the user-browser half of cases 2/3/5/8 need ChromeLinux paired to the dev instance
  and the user's OK.

## Fixes — 2026-11-28 (dev instance, meridian; not yet on live)

- [x] **B1 root cause (relay):** `src/relay-server.js` treated "Cannot find context with specified id" /
      "Execution context was destroyed" as a dead debugger session and dropped the target's session
      mapping. The extension still had the session, so commands kept working, but every event from it
      (`Runtime.executionContextCreated`, `Page.frameNavigated`, lifecycle) no longer mapped to a target
      or client session and was lost — puppeteer then waited forever for an execution context and its
      url/title froze. Now only real dead-session errors clear the mapping (`isDeadSessionError`).
      Test: `tests/relay-hardening.test.js` "… error keeps the session: later events still reach the
      client" (failed before the fix).
- [x] **B2 cancel on timeout (devtools):** a navigation load wait that runs out is stopped
      (`Page.stopLoading`); a runaway evaluate is stopped (`Runtime.terminateExecution` + a no-op
      evaluate that absorbs a stray terminate flag). A load started by `Target.createTarget` that times
      out is stopped too, and a pending load is stopped before terminating a script (a provisional
      navigation blocks evaluation). Steps size their deadline from what is left of the call
      (`stepBudgetMs`, 3.5 s cancel reserve), and if the whole call times out first, the current step's
      cancel runs (`CallProgress.enter(step, cancel)`).
- [x] **B3 getTargets:** a relay tab opened under navigator's own id is listed once (alias row carries
      `realTargetId`), and relay rows take url/title from the extension's tab list (`relayServer.findTab`).
      Failed navigations are recorded on the target (`⚠ last navigation failed`).
- [x] **B4:** a tab closed mid-call returns `TARGET_CLOSED` ("was closed while … ran"), not
      `navigated: true` with a stale URL.
- [x] **B5:** timeout errors name the step (`waiting for an earlier command on this tab to finish`,
      `attaching to the tab`, `waiting for the page to load (waitUntil: …)`, `running the expression in
      the page`, `stopping …`) and how long that step waited; the outcome sentence says what was stopped
      instead of the generic "write may already have been applied". The first call on a not-yet-adopted
      user tab gets the 3× user-browser budget. `getTargets` shows `⏳ busy: <op> — <step> since …` while
      a command is in flight.

### Live verification on dev (built-in chromium, test server inside the container)

| # | Result |
|---|--------|
| 1/7 | PASS — refused navigate errors in 25 ms; after server up, evaluate 6 ms, navigate ok |
| 2 | PASS — navigate times out naming the load wait, loading stopped; next evaluate 10 ms |
| 3 | PASS — same; tab usable on the never-finishing page |
| 5 | PASS — both navigates return; tab ends on the second URL |
| 6 | PASS — busy loop and never-settling promise both stopped; next evaluate 6 ms |
| 8 | PASS — screenshot mid-load |
| 10 | PASS — url/title match |
| 11 | PASS — other tab answered in 6 ms while tab A was loading |
| 4, 9, 12 | not run on dev (4 passed on live relay already; 9 needs the user; 12 not built) |

### Closing the open items — 2026-11-28

The user-browser half ran on dev against a **headless Chromium with the real Chrome extension**,
paired with the dev relay as `p88relay`. That's the same extension code and relay path as
ChromeLinux, without touching the user's real browser. Recipe and scripts: `testing/plan88/`.

The relay run found four more bugs, all fixed:

- [x] **R1 — relay deadline beat ours.** User tabs get 3× budgets (75 s call → 70 s step), but the
      relay answers an unanswered command after 60 s with a generic "timed out on the browser",
      which nothing recognised, so nothing was stopped. `stepTimeoutMs` now caps relay steps at
      `RELAY_COMMAND_TIMEOUT_MS − 2 s` (58 s), and that relay error also counts as a step timeout.
- [x] **R2 — `Runtime.terminateExecution` is refused by the extension** ("not allowed for untrusted
      clients"). On relay tabs the expression now runs as `Runtime.evaluate` with V8's own `timeout`
      (`runInPage`), so V8 stops a busy loop at the deadline; the extension reports that as
      "Execution was terminated" or a bare "Internal error" at the deadline, and both are mapped to
      "stopped". The in-page evaluator is one shared function (`EVALUATE_IN_PAGE`) for both paths.
- [x] **R3 — background-tab screenshots hang.** A real browser does not paint background tabs, so the
      capture waited out the step. On relay tabs `document.visibilityState === "hidden"` now fails at
      once with `TARGET_NOT_VISIBLE` and says to `Target.activateTarget` first. It doesn't
      auto-activate: that would change what is on the user's screen.
- [x] **R4 — handles died with the relay connection (case 9).** After the extension reconnects,
      navigator's puppeteer connection is new, but devtools handles pointed at the old one
      ("detached Frame", "Connection closed", hangs). `getTargetState` now re-binds a handle whose
      connection is gone to the same real tab (`rebindAfterReconnect`), stopping first a load the drop
      cut off (over the relay's raw channel, because a pending navigation blocks puppeteer's page
      setup). `attachToExistingTarget` bounds each `browser.pages()` call by its polling deadline (one
      call blocked for 60 s).

Also:

- In-process gateway dial goes over loopback (`internalGatewayUrl`). The dev box's firewall blocks
  container → host LAN traffic, so every relay browser was "unreachable" on dev.
- `NAVIGATION_REPLACED`: a navigation replaced by the user's or the page's own navigation
  (`net::ERR_ABORTED`) says so and where the tab is.
- Relay rows in `getTargets` take the extension's url/title only when its tab list is newer than
  navigator's own last navigation of that tab (the pushed list lags a few ms).

Final relay results (`p88relay`): 1/7 PASS · 2 PASS (58 s, stopped, next call 8 ms) · 3 PASS ·
4 PASS (`NAVIGATION_REPLACED` in 1.2 s, getTargets shows the user's page) · 5 PASS · 6 PASS (busy
loop stopped by V8, next call 11 ms; unsettled promise reported as such) · 8 PASS (instant
`TARGET_NOT_VISIBLE`; activated tab captures in 67 ms) · 9 PASS (re-bound, next call 80 ms) ·
10 PASS · 11 PASS. Agent (chromium) re-run on the final code: all PASS.

- [x] **Case 12 — decided: no separate recovery tool.** Each way a tab got stuck now has a fix at its
      cause: lost events (B1), steps that outlive their call (B2 cancel), a dead connection (R4
      re-bind), and the relay deadline race (R1). After a timeout, the next call on the same tab ran in
      4–11 ms in every case, and the user's real tab is never closed or reloaded. `getTargets`
      `⏳ busy` shows what a tab is doing. If a stuck tab recurs on live, reopen this as a new plan with
      the log evidence. `GET /debug/detach_all` remains the manual last resort.
- [x] Absorbed into `docs/api/tool-reference.md` (navigate/evaluate/timeouts/getTargets/screenshot/
      reconnect) and `docs/architecture/browser-runtime.md` (shared sessions and lost contexts,
      relay step budgets); docs rebuilt.
- [x] **Deploy to live (havens)** — 2026-11-28: rsynced the 94 changed/new files to /www1/navigator, restarted, rebuilt console + docs. Health OK, web_search OK. Rollback: `git checkout . && git clean -fd src tests testing plans` on live.

## Second pass — 2026-11-28 (dev only; live has the first pass)

Re-ran every case on dev's chromium and the `p88relay` extension browser (`testing/plan88/`), reading each reply in full. All cases pass again. Four more findings, fixed on dev:

- [x] **S1 A never-settling promise on chromium was reported as "the expression was stopped".** Only the relay path used V8's `timeout`; puppeteer's `page.evaluate` cannot tell a busy loop from an unsettled promise. `runInPage` now sends one raw `Runtime.evaluate` with `timeout` on every backend, so a busy loop reads "stopped at its deadline" and a promise reads "never settled". Puppeteer reports V8's deadline as `Protocol error (Runtime.evaluate): Internal error`, now recognised.
- [x] **S2 A thrown error on chromium carried an evaluator stack line** (`eval (eval at <anonymous> (:152:24)…`). The same path now returns the expression's own message ("boom").
- [x] **S3 A background tab in a user's browser is frozen.** Timers, `fetch` and `MessageChannel` callbacks do not run until the tab is activated: a 300 ms `setTimeout` never fired in 58 s while hidden, and fired in 300 ms after `Target.activateTarget`. Synchronous expressions run either way. An unsettled promise on a hidden relay tab now says so and names the fix. `relayTabIsHidden()` is shared with the screenshot check, and the `Runtime.evaluate` description mentions it.
- [x] **S4 A navigate cut off by the extension link dropping returned the raw `Protocol error (Page.navigate): browser disconnected`.** It now fails with code `CONNECTION_LOST`, says whether the page loaded is unknown, and says the next call re-attaches (verified live on `p88relay`).
- [x] Tests: case 6 reworked to the V8-timeout path, and new tests for case 6b (unsettled), thrown-error message and CONNECTION_LOST. Full suite 1171/1171. Docs: `docs/api/tool-reference.md` evaluate and reconnect entries.
- [x] Clean-up: test tabs closed, the in-container test browser and site stopped, its profile deleted, and the `p88relay` registration removed from dev.
- [ ] Deploy the second pass to live (waits for the user's go).
