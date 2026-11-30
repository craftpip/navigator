# 86 — Chrome extension fixes: session routing, debugger detach, server-bound tokens

## Status: In progress — 2026-11-24. 7/7 bugs + Browser.close guard fixed in `chrome-extension/`, covered by unit tests (`test/unit-ext.mjs` 116/116, `test/unit-popup.mjs` 20/20). Remaining: live verification against a real Chrome + relay, the relay-side follow-ups listed at the end, then absorb into `docs/` and archive.

Scope: `chrome-extension/` only. `src/relay-server.js` was read to understand the wire
contract and was not changed. The Firefox extension implements the same shared
contracts (sessionId errors, token binding, no downgrade) in its own plan (87).

## Checklist

- [x] 1. Unknown or stale sessionId → CDP `-32001`, never the current tab (HIGH)
- [x] 2. `Target.detachFromTarget` really detaches `chrome.debugger` (MEDIUM)
- [x] 3. Session tokens bound to the server, legacy migration, no plaintext downgrade (MEDIUM)
- [x] 4. `Target.getTargets` sent directly returns `{targetInfos}` (LOW)
- [x] 5. Specific CDP error codes reach the wire (LOW)
- [x] 6. Debugger events carry the tab's sessionId (LOW)
- [x] 7. Automation tabs are grouped in their own window (LOW)
- [x] 8. `Browser.close` never closes the user's window
- [x] 9. Decision recorded: `Target.closeTarget` on user tabs unchanged
- [x] Regression tests (50–57 in `test/unit-ext.mjs`), popup suite still green
- [ ] Live check on a real Chrome paired with navigator (pair → restart → reconnect without PIN; detach → banner disappears) — 2026-11-28 on the dev Google Chrome 158 (`testing/dev-browsers`): pair → navigator restart → reconnect without PIN in 3 s ✓; createTarget + evaluate ✓. Banner check still open.
- [ ] Relay follow-ups (see the last section): owned by the relay agent

---

## 1. Unknown sessionId fell back to the current tab

**Bug:** `ForwardHandler` resolved an unknown `sessionId` to `State.getCurrentTabId()`.
A stale session (detached, or from an earlier extension life) silently ran input,
navigation or evaluate on whatever tab was attached last, which could be one of the
user's own tabs.

**Fix:** `ForwardHandler.resolveTarget()` (`cdp/handler/forward.js`):
- an explicit `tabId` on the message wins;
- a sessionId this extension issued runs on that session's tab (`State.getSessionTabId`);
- an unknown sessionId rejects with `{code: -32001, message: "Session with given id not found"}` (`CDPError.sessionNotFound()`, `cdp/response.js`);
- no sessionId keeps its old meaning (the current tab). So does the tabless browser pseudo-session `browser-session` from `Target.attachToBrowserTarget` (`CDPUtils.BROWSER_SESSION_ID`): it was issued by us, so it is not "unknown".

The session maps (`sessionIdToTabId`, `sessionIdToTargetId`) now start out in `State` instead of being created lazily.

**Tests:** 50a–50f: unknown → -32001 on the wire with the code intact and no `sendCommand` call; known → its own tab; no session → current tab; `browser-session` → current tab.

## 2. `Target.detachFromTarget` never detached

**Bug:** `if (tabId && !state.isTabAttached(tabId)) return DebuggerManager.detach(tabId)`.
`detach()` returns early for a tab that is not attached, so the call never did anything.
The "is debugging this browser" bar stayed up.

**Fix:** (`cdp/handler/special.js`) the handler removes the session given by `params.sessionId`, or every session of `params.targetId` when no sessionId is passed. For each affected tab with **no remaining session** that is still attached, it calls `DebuggerManager.detach(tabId)`. Several sessions can share one tab, and the debugger is attached per tab. It then sends `{type: "tab_detached", tabId, reason: "target_detached"}` to the relay, the same message `chrome.debugger.onDetach` sends. That makes the relay drop its `sessionForTarget` entry, so the next attach is fresh and does not replay the removed session. A detach for an unknown session is still a no-op that returns `{}`. This keeps cleanup idempotent, so puppeteer's `page.close()` doesn't throw on a stale session.

**Tests:** 51a–51e: two sessions on a tab, so detaching one keeps the debugger and detaching the last releases it; `tab_detached` is sent; an unknown session is a no-op; detach by targetId works.

## 3. Tokens not bound to the server, plus plaintext downgrade

**Bugs:** a single `sessionToken` storage key was sent in the hello to whatever URL was configured, so switching servers leaked the pairing proof. Explicit `wss://` and `https://` URLs fell back to `ws://` / `http://`, which could send the token in plaintext after a TLS failure.

**Storage change (`utils/config.js`):**
- `sessionTokens = { <serverKey>: <token> }`.
- `Config.serverKey(raw)` gives a lowercase `host:port` with the scheme dropped, so ws/wss/http/https to the same host:port count as **one** server. The port is the one actually dialed: an explicit port wins; a bare host means 1994 (navigator's default); a scheme with no port means the scheme default (ws/http 80, wss/https 443). Paths, queries and trailing slashes are ignored. IPv6 `[..]:port` literals work. Examples: `WSS://Relay.Example:1994/relay` → `relay.example:1994`, `10.69.1.164` → `10.69.1.164:1994`, `ws://relay` → `relay:80`.
- `getSessionTokenFor/saveSessionTokenFor/clearSessionTokenFor(serverUrl)`. The old `get/save/clearSessionToken` remain, scoped to the saved `serverUrl`.
- **Migration:** every token accessor first runs `_loadSessionTokens`. If the legacy `sessionToken` key exists, it is moved to `sessionTokens[serverKey(saved serverUrl)]` and then removed. This runs lazily on the first access, so there is no startup-order race. Already-paired installs reconnect silently with no new PIN. A legacy token with no saved URL can't be bound to any server and is dropped.
- `secureServers = { <serverKey>: true }` is set once a connection **authenticates** over wss.

**Wire and connection behavior (`core/connection-manager.js`):**
- `connect()` looks up the token for the server being dialed (`options.serverUrl || saved`) and sends only that token in `navigator-hello`.
- `connected` saves the token under the dialed server. 4001 clears **only** that server's token. 4004, 4005 and 4006 clear only that server's token too.
- `buildCandidateUrls(raw, secure)`: an explicit `wss://` or `https://` gives one candidate with no plaintext fallback. An explicit `ws://` or `http://` may still try the secure alternative. A bare host tries wss then ws, **unless** `secureServers` has it, in which case only wss is tried. `/relay` is appended only when the path lacks it. The old whole-URL check matched hosts named `relay.*`, a bug the Firefox agent also caught.
- `background.js`: the popup's `paired`/`hasToken` flag now means paired with the server in the URL field. `resumePendingConnect` dials `pending.serverUrl` directly, and connect() picks that server's token.

The same normalization and migration are used in `firefox-extension/utils/config.js`.

**Tests:** 52a (normalization); 52b/52c (legacy migration, hello carries the old token, no PIN); 52d (orphan legacy token dropped); 52e–52g (server B never sees A's token; save and 4001 are per server); 52h–52j, 52i2 (candidate lists); 52k/52l (wss auth pins the host; a failed wss dial is not retried over ws).

## 4. `Target.getTargets` returned `{}`

`TabList.getAllAsTargets` only takes a callback, and the handler returned its `undefined` return value. It now returns a Promise of `{targetInfos}`, the same as Firefox. (The relay normally answers `Target.getTargets` itself; this covers direct callers.) **Test:** 53.

## 5. Error codes flattened to -32000

`ResponseBuilder.send` hardcoded -32000, and `cdp/index.js` passed only the message. Now `CDPError.normalize(err)` keeps a numeric `code`, unwraps chrome.debugger's `Error('{"code":-32602,"message":…,"data":…}')` JSON form, and defaults to -32000. `ResponseBuilder.send` accepts an error object or a string, as Firefox does. **Tests:** 54a–54c, and 50c (-32001 end to end).

## 6. Events always had `sessionId: null`

`findSessionByTabId` called `.get(tabId)` on a map keyed by session id. It now uses `State.getSessionsForTab(tabId)`, which is derived from the session map, so no reverse map can drift, and returns the **most recent** session on the tab. The relay sends a target's events to every client session on it, so one valid id is enough. A tab with no session still sends null, and the relay falls back to `tabId`. **Tests:** 55a–55c.

## 7. Agent tabs dragged into another window

`getOrCreateGroup` looked up the group in `tabs.query({})[0].windowId` (the first window), and `chrome.tabs.group` with a group from another window **moves** the tab there. New groups were also created without `tabIds`, which Chrome requires. Grouping now lives only in `TabIsolation.groupTab(tabId)`: it reads the tab's own window, reuses that window's "Navigator: <name>" group, or creates one **with** the tab (`{tabIds, createProperties: {windowId}}`) and collapses and titles it. `SpecialHandler.addTabToAutomationGroup` delegates to it, and `getOrCreateGroup` was removed. **Tests:** 56a–56c (plus 20/25 still green).

## 8. `Browser.close` closed the user's window

The old handler removed `chrome.windows.getCurrent()`, the user's own window with all their tabs. It now closes only agent-created windows (`cdpWindows`) and agent-created tabs (`cdpCreatedTabIds`), and detaches the debugger from attached tabs. If the agent created nothing, it detaches and returns an error (`Browser.close refused: …`). The relay already intercepts `Browser.close` from gateway clients, so this is a second guard on the extension side. `closeTarget` also now removes the tab from `cdpCreatedTabIds`. **Tests:** 57a–57c.

## 9. Decision: `Target.closeTarget` on a user tab is unchanged

Under the ownership notes (AGENTS.md → Browser Ownership, plan 42), the **server** owns the policy: adopted tabs are marked `adopted: true`, and devtools skips `page.close()` for them on `closeTarget`/inactivity. An explicit `Target.closeTarget` on a user tab is therefore a deliberate request, for example the user asking the agent to close a tab. Refusing it in the extension would break that documented path. It stays allowed. Only `Browser.close`, which has no target and closed a whole window, was restricted.

---

## Relay follow-ups (not changed here; owned by the relay agent)

1. **Stale-session recovery doesn't know -32001.** `_onCdpResponse` purges a dead session only on the messages `Tab not attached` / `No target found` / `Target closed` / `Cannot find context` / `Execution context was destroyed` / `Session closed`. Add `Session with given id not found` (or check `error.code === -32001`). Otherwise a relay that still holds a session the extension no longer knows keeps replaying it until a `tab_detached` or `detach_all` arrives.
2. **Shared extension session across gateway clients.** `_ensureTargetSession` reuses one extension session per target for all clients, but `_handleDetachFromTarget` forwards one client's detach for that shared session. The extension now detaches and sends `tab_detached`, so other clients get an honest `Target.detachedFromTarget` instead of having their commands silently land on the wrong tab. A per-target refcount in the relay, so it detaches only when the last client leaves, would keep the other clients attached.
