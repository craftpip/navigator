# 87 — Firefox extension fixes: restored wiring, session routing, valid BiDi input, server-bound tokens

## Status: In progress — 2026-11-24. 7/7 listed bugs + 2 drift defects fixed in `firefox-extension/`, covered by unit tests (`test/unit-ff.mjs` 143/143, was 93/93; `test/unit-popup.mjs` 20/20). Remaining: real-Firefox end-to-end verification (see the last section), then absorb into `docs/` and archive.

Scope: `firefox-extension/` only. `src/relay-server.js` was read for the wire
contract (`tab_detached`, `cdp_event` handling) and not changed. The Chrome
extension implements the same shared contracts in plan 86 (sessionId error,
server-bound tokens, no downgrade); `Config.serverKey()` and the token API are
copied verbatim from it so the two stay identical.

## Checklist

- [x] 1. Restore background.js wiring lost in 13802c7; harness boots the real background.js (HIGH)
- [x] 2. Unknown/stale sessionId → `-32001`, never the current tab; BiDi drop resets `currentTabId` (HIGH)
- [x] 3. `input.performActions` is valid BiDi; `Input.insertText` passes text as an argument (HIGH/MEDIUM)
- [x] 4. BidiClient: per-socket identity guards, per-socket pending, one in-flight connect (MEDIUM)
- [x] 5. Session tokens bound to the server; legacy migration; never downgrade wss → ws (MEDIUM)
- [x] 6. `contextDestroyed` removes sessions and sends `tab_detached` (LOW)
- [x] 7. Drift vs Chrome: `Browser.close` closed the user's window; window context id collisions; `/relay` path check
- [ ] Real-Firefox end-to-end check (below) — started 2026-11-28 on the dev Firefox 158 (`testing/dev-browsers`): pairing, PIN, token reconnect after a navigator restart (7 s) and after a Firefox restart all work. Found and fixed `tabs.hide` throwing (callback form); then blocked on Puppeteer page setup (`Page.getFrameTree` unsupported) — moved to plan 89.
- [ ] Absorb into `docs/` and archive

## 1. background.js wiring (HIGH)

Commit 13802c7 moved the message listener out of `init()` and dropped four
registrations with it: `BidiClient.setListener(→ Mapper.handleBiDiEvent)`,
`BidiClient.addStatusListener`, `chrome.tabs.onCreated → handleTabCreated`, and
`ConnectionManager.addListener` (badge + popup push). In real Firefox no BiDi
event reached navigator, created contexts never paired with their tab
(duplicate `tab_list` entries, `getWindowForTarget` failed, automation tabs
were not hidden) and the badge never changed.

Fix: the four registrations (plus `tabs.onRemoved → handleTabRemoved`) are back
at module top level in `background.js`, next to the message listener —
synchronous on every event-page wake and not cut short by an `init()` throw.

The harness hid this because `loadExtension()` wired the BiDi listener itself.
Now `loadExtension()` runs the real `background.js` (opt out with
`{ background: false }` only for tests that boot it themselves), chrome event
mocks are real `chromeEvent()`s, and any `FakeWebSocket` dialing a `/session`
URL gets a fake Remote Agent wired at construction, so background's own
boot-time `BidiClient.connect()` completes the handshake.

**Testing:** 60a–e (onCreated pairing registered, a wire BiDi `load` reaches the
relay as a session-scoped `cdp_event`, createTarget + tab pairs and hides,
badge `ON` + popup `stateUpdate`, `bidi-status-changed`). Mutation check:
deleting the wiring block fails 11 tests (11, 60a–e, 68a–c, 69a–b).

## 2. Stale sessions and the BiDi drop (HIGH)

`ForwardHandler.resolveMapping` fell back to the current tab for a sessionId it
did not hold. Now any unknown sessionId is answered
`{code: -32001, message: "Session with given id not found"}` (shared contract);
only session-less commands may use an explicit `tabId` or the current tab.
`handleBidiDisconnected()` now also clears `State.currentTabId`, zeroes the
create counter, and sends `tab_detached {reason: 'bidi_disconnected'}` for every
attached tab so the relay re-attaches instead of replaying dead sessions.
`detachAll()` clears `currentTabId` too.

**Testing:** 61a–c (unknown id → -32001 with no BiDi command, detached id is
stale), 62a–c (drop clears currentTabId, `tab_detached` sent, the pre-drop id
stays -32001 after the lazy reconnect).

## 3. Valid BiDi input (HIGH/MEDIUM)

`input.performActions` was invalid: numeric source ids shared by pointer and
key sources, `origin: {type:'viewport'}`, fractional coordinates, CDP key names
as `value`, a `code` field and `clickCount` that BiDi does not define, and no
`context` (required). Now:

- fixed string ids per source type (`navigator-mouse`, `navigator-keyboard`,
  `navigator-wheel`), `origin: "viewport"`, integer x/y/deltas, `context` set;
- buttons left 0 / middle 1 / right 2 / back 3 / forward 4; `mouseWheel` → a
  wheel `scroll` action;
- keys: right-hand modifiers by `code` (U+E050–E053), named keys by `key`
  (Enter U+E007, Backspace U+E003, Tab U+E004, Escape U+E00C, arrows
  U+E012–E015, Delete U+E017, Home/End/PageUp/PageDown, F1–F12 U+E031–E03C,
  Shift/Control/Alt/Meta), else the single-code-point `text` (keyDown only), else
  `key`; `keyUp` lifts by key name; multi-code-point text is typed per code
  point; an unmappable key becomes a `pause` instead of an invalid value.

`Input.insertText` built a script by string concatenation (only `\\`, `'`, `\n`
escaped — `\r`, U+2028/2029 broke it) and, on a non-editable focus, overwrote
the element's `textContent` (e.g. the whole `<body>`). It is now
`script.callFunction` with the text as a string argument; it inserts at the
caret via `execCommand('insertText')`, falling back to `setRangeText`/a range
insert, fires `input`, leaves non-editable focus alone, and returns CDP `{}`.

**Testing:** 63a–l (shapes, every named key, ShiftRight, printable, keyUp,
astral/multi-char, unknown key, `char`), 64a–d (argument passing with quotes,
backslashes, `\r\n`, U+2028, `${}`, backticks; empty result; the injected
function run against a fake DOM inserts at the caret and refuses non-editables).

## 4. BidiClient lifecycle (MEDIUM)

A replaced socket's late `onclose` nulled the new `_sessionId`, rejected the
shared `_pending` map (including the new `session.new`) and wiped the
CDPSessionManager maps; `_ensureSession()` called `connect()` per `send()`, so
concurrent sends killed each other's sockets. Now:

- every socket handler checks `_ws === ws`; a superseded socket only rejects
  its own pending replies;
- pending replies live on the socket they were sent on (`ws._bidiPending`);
- one in-flight attempt `{ws, url, callbacks}` — `connect()` to the same URL
  and every `_ensureSession()` join it (callback-based, no polling);
- `disconnect()` and socket replacement tear the session down explicitly;
- BiDi spec errors (`{type:'error', error:'<code>', message}`) keep `message`
  (it used to come out as "BiDi error unknown").

**Testing:** 65a (3 concurrent sends while disconnected → 1 socket, all
succeed), 65b–c (replaced socket's late close keeps the new session, its maps
and its pending; the live socket's close rejects its own pending), 65d (error
message).

## 5. Server-bound tokens, no downgrade (MEDIUM)

Same contract and code as Chrome plan 86:

- storage `sessionTokens = { serverKey: token }`; `Config.serverKey()` =
  lowercase `host:port`, scheme dropped (explicit port; bare host → 1994; ws/http
  → 80, wss/https → 443); `getSessionTokenFor / saveSessionTokenFor /
  clearSessionTokenFor`, with `get/save/clearSessionToken` scoped to the saved
  URL;
- the legacy single `sessionToken` migrates under the saved `serverUrl` on the
  first token access (background `init()` touches it on every wake) — **an
  already-paired install reconnects with no new PIN**; a legacy token with no
  saved URL is dropped (it cannot be bound);
- `connect()` sends only the dialed server's token; `connected` saves under
  that server; 4001/4004/4005/4006 clear only that server's token; the popup's
  `paired` reflects the shown server; a pending resume dials the pending URL;
- candidates: `wss://` / `https://` → wss only; `ws://` / `http://` → ws then
  wss; bare host → wss then ws (was ws first), wss only once that server was
  authenticated over wss (`secureServers`). http(s) stays normalized to ws(s).
- also fixed: `/relay` was appended only if the whole URL lacked `/relay`, so a
  host like `relay.example.com` dialed the root path.

**Testing:** 66a (serverKey cases), 66b (legacy token + saved URL → migrated,
legacy key removed, auto-reconnect hello carries it), 66c–d (switching servers
never leaks A's token; 4001 on B keeps A's), 66e (popup `paired`), 67a–e
(candidate order, secure memory, path check, wss dial marks secure).

## 6. contextDestroyed cleanup (LOW)

Sessions were never removed on `browsingContext.contextDestroyed`, and the relay
was never told (it ignores extension-sent `Target.detachedFromTarget`; Chrome
sends `tab_detached` from `chrome.debugger.onDetach`). `Mapper.handleBiDiEvent`
now calls `CDPSessionManager.handleContextDestroyed()` after forwarding the
events: sessions, context↔tab mapping, created/window/unpaired entries go, and
`{type:'tab_detached', tabId, reason:'target_closed'}` (Chrome's shape) is sent
when a session was attached. `Target.closeTarget` cleans up by context — it used
`detachForTab(res.tabId)`, and for an unpaired target (`tabId` null) that
dropped every unpaired session.

Related: re-enabling tab pairing (fix 1) exposed that the FIFO pairing would
bind a hand-opened tab to the next created context. Pairing now only stashes
tabs while one of our `browsingContext.create` calls is in flight
(`beginCreate/endCreate`), and queue entries older than 5 s are dropped.

**Testing:** 68a–d (session + mapping gone, `tab_detached` shape, -32001 after,
closeTarget keeps other unpaired sessions), 69a–b (hand-opened tab not paired;
both arrival orders pair).

## 7. Drift vs Chrome

Compared the mirrored files (`connection-manager`, `config`, `local`, `response`,
`tab-list`, `state`, `popup`). Verified and fixed:

- `Browser.close` removed `chrome.windows.getCurrent()` — the user's own window.
  Now it closes only contexts navigator created and refuses with an error when
  there are none (Chrome plan 86 behavior). Tests 70a–b.
- `createBrowserContext` ids were `window-<ms>`, so two contexts in the same
  millisecond collided; now `window-<ms>-<rand>` like Chrome. Test 71.

Not changed (differences are intentional): Firefox's `ResponseBuilder` keeps
specific error codes (Chrome's forces -32000 — the -32001 contract needs code
propagation, worth checking on the Chrome side), `bidiOrigin` in the hello.

## Wire / storage behavior changes

- New outbound relay message: `tab_detached {tabId, reason}` (`target_closed`,
  `bidi_disconnected`) — already handled by the relay.
- New CDP error: `-32001 Session with given id not found` for unknown sessions.
- Storage: `sessionTokens` map + `secureServers` map; legacy `sessionToken`
  is migrated and removed. No re-PIN for existing pairings.
- Bare-host server URLs now dial `wss://` first (falls back to `ws://` unless
  the server was reached over wss before).

## Still needs a real-Firefox end-to-end check

- BiDi input against Firefox's Remote Agent: click/double-click, wheel, typing
  (incl. Enter/Backspace/arrows/modifiers held across calls), `insertText` into
  inputs, textareas and contenteditable.
- `tabs.onCreated` vs `browsingContext.create` reply ordering in real Firefox,
  tab hiding, and that `getWindowForTarget` resolves for created targets.
- `contextDestroyed` → `tab_detached` making puppeteer's `page.close()` resolve
  through the relay.
- Legacy install upgrade: paired Firefox profile reconnects with no PIN.
- Bare-host URL against the plain-HTTP relay: wss attempt fails fast, ws works.
- Event-page suspend/wake: wiring re-registers, BiDi lazily reconnects once.
