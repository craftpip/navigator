# 92 — Console usability pass: fix what a real walk-through found, organize the pages

## Status: Complete — 2026-11-28. 13/13 items done on dev (not deployed to live). Re-walk clean: no page errors, no failed requests, no sideways overflow at 390 px. Two more findings fixed on the way (B10, B11). Docs absorbed into `docs/code/runtime-and-tests.md` and `docs/api/mcp-and-http.md`.

**Priority:** Normal
**Created:** 2026-11-28
**Asked for (user):** "See the panel also, navigator panel. If you find any bugs and all, fix it" and "Make the navigator panel more easy to use. Organize it well."

Absorbs plan 77 (keys list alignment) and plan 90's console items C2, C3, C4 and C5
(`90-teardown/audit-visual-console-tests-docs.md`), so the console is fixed in one place.

## How it was checked

Headless Chromium inside the dev container (puppeteer-core), logged in with the console
password, every route: `/console`, `/console/manage`, `/console/tools`, `/console/keys`,
`/console/hints`, `/console/hints/new`. Full-page JPEGs, page errors, HTTP ≥ 400 responses
and horizontal overflow were recorded for each. Script: `testing/console/panel-walk.mjs`.

## Findings

### Bugs
- **B1 API keys shows a literal `·`.** `pages/keys/index.jsx` puts the escape in JSX text, where it is not an escape.
- **B2 API keys rows are out of column** (plan 77 §2: the system note is a sixth item in a five-column grid; the access column cannot shrink; the actions column is too narrow).
- **B3 Web tools overflows sideways on a phone** (804 px of content in 390 px): the tool-chip rows do not wrap.
- **B4 Recent errors calls caller mistakes "critical"** (C2): "requires exactly one crop form", "Unknown tool", "tool is disabled", "requires hint.domain", "script syntax error". The console keeps its own copy of the server's web-tool list and a narrow regex; tools missing from that copy (ascii, crop, links, setup, list_browsers) fall into "System".
- **B5 One failed request blanks the whole dashboard** (C3): `Promise.all` over five requests; `request()` calls `response.json()` unguarded (a 401 / HTML / 502 shows "Unexpected token"), and an expired login never goes to the login page.
- **B6 Hint test misses edits made while a test runs, and sends the script in the URL** (C4): the signature is recorded even when the edit was not tested; the candidate hint goes in a GET query (length limits); one shared test-tab id makes two console tabs close each other's test tab.
- **B7 Web tools caches a failed key fetch as "" until reload, and always offers chromium** (C5).
- **B8 Domain hints: the Test column header sits over the wrong cells.**
- **B9 The live toggle reads `LIVE 2s[⏸]`**: bracketed media glyphs render as emoji boxes.
- **B10 (found on the re-walk) Manage opens with "Save changes (1)" although nothing was edited.** Paired browsers missing from `BROWSERS` are added to the draft on purpose (so a save keeps them), silently. Now a note names them and says why.
- **B11 (found on the re-walk) `/favicon.ico` 404 on every page.** The console now links the navigator logo as its icon.

### Organization
- **O1 Manage hides 58 of its 59 settings** behind a scroll box sized to the window; the browser list fills it, so it looks like the page has one setting. Fix: the page scrolls normally, a group index jumps to each group, and the save bar stays in view with the number of unsaved changes.
- **O2 Status puts the least-used panel highest**: six near-identical search-engine cards (one screen tall) sit above the live feed and errors. Fix: compact one-line engine rows; errors show the latest few with "Show all".
- **O3 Web tools lists every tool chip in one undifferentiated block** and shows alias fields (`query` beside `queries`). Fix: wrapping grouped chips; alias fields hidden.
- **O4 Header crowding**: keep the page tabs first and visually primary; secondary controls (theme, remote desktop, live) grouped at the end.

## Checklist
- [x] B1 keys separator — `keyAccessSummary()` in `lib/format.js`
- [x] B2 keys grid (plan 77) — row wrap, note outside the grid, fixed actions track, shrinkable cells
- [x] B3 tools phone overflow — grouped boxes that wrap
- [x] B4 error family + expected from the server — `src/tool-error-class.js`; console reads labels only
- [x] B5 per-panel loading (`allSettled`, "Some panels could not refresh"), `RequestError`, 401 → login
- [x] B6 hint test re-run after an in-flight edit, POST `/extract` with `{ hint }`, per-console-tab test tab id
- [x] B7 key fetch not cached on failure; chromium added only when neither /health nor list_browsers named it
- [x] B8 hints table: fixed actions track, header "Test URLs"
- [x] B9 live toggle: "LIVE 2s | Pause" / "PAUSED | Resume"
- [x] B10 manage: note for auto-added paired browsers
- [x] B11 favicon
- [x] O1 manage: page scrolls, sticky save bar with unsaved count, group index
- [x] O2 status: one-line engine rows with details on demand; newest 6 errors + Show all
- [x] O3 tools: groups by purpose with a short hint; alias params hidden
- [x] O4 header: pages already lead; secondary controls cleaned (live toggle). The Status "Activity" panel still sits alone in its row at desktop width; left as is.

## Testing
- Unit: `tests/` console tests for the request layer, error classification (server), keys row markup.
- Live: re-run `testing/console/panel-walk.mjs` on dev; no horizontal overflow at 390 px, no page errors, every page screenshotted and looked at in light and dark.
- Full suite green; console build clean.

## Results (2026-11-28, dev)
- Full suite 1171/1171 (new: `tests/tool-error-class.test.js`, `tests/console-request.test.js`, POST cases in `tests/domain-hints-api.test.js`).
- `testing/console/panel-walk.mjs`: all six pages in light, dark and phone, no page errors or failed requests, no overflow.
- POST `/extract` live: script hint ran ("SCRIPT-HINT-OK Example Domain"), invalid hint 400 with the field, cross-site POST 403.
- Not done: deploy to live (waits for the user's go, like plan 88).
