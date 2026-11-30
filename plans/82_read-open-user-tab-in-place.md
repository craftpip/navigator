# 82 — Read an open user tab in place (never re-open authenticated pages)

## Status: Proposed — 2026-11-14 · 0/4 sections done, design complete

Source: `friction/README.md` → Run 6. An agent asked to read the user's logged-in
Razorpay dashboard on the relay browser `ChromeLinux` called `web_fetch(urls,
browser:"ChromeLinux")` and `Target.createTarget` on the same URL. Both opened new
automated tabs and re-navigated; Razorpay's session security killed the session and
logged the user out of every tab. The tab was already open and readable via
`Runtime.evaluate` — the tool surface gave no first-class way to read it in place
and nothing stopped the duplicate open.

**Goal:** an LLM can swiftly read any page the user has open, through one
documented call, without ever opening/navigating a second tab on a `user` browser.

## Progress

- [ ] §1 `web_fetch` `targetId` mode (read in place)
- [ ] §2 Duplicate-open guard on `user` browsers
- [ ] §3 Tool descriptions steer to read-in-place
- [ ] §4 Screenshots return MCP `image` content blocks
- [ ] Absorb into `docs/api/tool-reference.md` + archive

## §1 `web_fetch(targetId)` — extract from an existing tab, no navigation

- Schema: add `targetId: string` (mutually exclusive with `urls`/`ref_ids`, same rule
  as `web_page_screenshot`). Accepts any id from `Target.getTargets`, including a
  user's `origin:"browser"` tab (auto-adopted via `getTargetState()`,
  `src/devtools.js:280`, exactly like the screenshot path at `src/mcp-server.js:3888`).
- Pipeline: a new `browserExtractFromPage({ page, ... })` in `src/search.js` that
  runs the *post-navigation* half of `browserOpenAndExtract()` (hint resolution →
  extractor → post-processor → link refs) against the live page. Refactor
  `browserOpenAndExtract()` so it = open/navigate/stabilize + `browserExtractFromPage`
  — one extraction path, not a copy.
- Hard rules in targetId mode: **no `goto`, no reload, no stabilize waits that
  navigate, no flow steps that click/type/navigate** (flow hints fall back to their
  first `extract` step or the default extractor, with a warning). Never cached.
  Releasing the handle never closes the user's tab (existing adopted-tab rule).
- Output: same shape as a URL fetch, plus `Source: open tab <targetId> (read in place)`.

**Tests:** unit — schema rejects `targetId`+`urls`; `browserExtractFromPage` on a
jsdom/mock page returns extractor output and never calls `goto`/`reload`; flow hint
in targetId mode emits the warning and does not click. Live — on an agent browser:
`createTarget(example.com)` → `web_fetch(targetId)` returns the text,
`Network.getRequests` shows no new document request. On ChromeLinux: read an open
non-sensitive tab (e.g. the docs site), confirm no new tab in `Target.getTargets` and
no document request.

## §2 Duplicate-open guard on `user` browsers

- In `web_fetch` (urls/ref_ids) and `Target.createTarget` when the resolved browser
  has `ownership:"user"`: if an open tab on that browser has the same origin+path
  (ignore hash/query order), **do not open a new tab**. `web_fetch` reads that tab in
  place (§1) and says so; `createTarget` returns the existing targetId with
  `reused: true`. Explicit opt-out param `openNew: true` for the rare case it's wanted.
- Same-origin-but-different-path on a `user` browser: allowed, but the response
  carries a warning that a new automated tab was opened next to the user's
  session on that site.

**Tests:** unit — matcher (hash/trailing slash/query order); guard returns the
existing id; `openNew:true` bypasses. Live — on ChromeLinux, `web_fetch` of a URL
already open returns `read in place`, tab count unchanged.

## §3 Tool descriptions

- `web_fetch`, `Target.createTarget`, `list_browsers`: one sentence each — "For a
  page already open in a `user` browser, read that tab with `web_fetch(targetId)`
  from `Target.getTargets`; opening it again can trip the site's session security
  and log the user out."
- Update the Tool Contract in `AGENTS.md` (`web_fetch` input list) to match.

**Tests:** `tests/mcp-server.test.js` snapshot of the descriptions contains the
sentence; live `tools/list` shows it after restart.

## §4 Screenshots as MCP `image` blocks

- `src/mcp-server.js:2328`/`2394` build a markdown `data:` URI inside a text block
  (a ~150K-char "text" result that clients refuse). Return
  `{ type:"image", data, mimeType:"image/jpeg" }` plus a short text block with the
  metadata. Same for `web_page_screenshot_crop`.

**Tests:** unit — formatted response has an `image` content item and no `data:`
string in text. Live — `web_page_screenshot(targetId, quality:"low")` renders inline
in Claude Code instead of being saved to a tool-results file.
