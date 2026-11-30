# 84 — Relay, devtools and browser hardening (verified bug batch)

## Status: In progress (2026-11-24) — 11/11 fixes done with unit tests; full suite 1092 pass / 3 baseline `GET /console` failures. Extension close-code tables now list 4010/4011 with a user-facing message (coordinator). Remaining: live MCP verification after a container restart, then absorb into `docs/` and archive.

Scope: `src/relay-server.js`, `src/devtools.js`, `src/browser.js`, `src/cdp-share.js`,
`src/url-policy.js`, the `gatewayAuth:` closure in `src/mcp-server.js`, and their tests.

## Checklist

- [x] 1. Relay gateway `/browser/<name>` enforces the same policy as `/cdp/<name>`
- [x] 2. file:// and host-file protection: `/cdp/chromium` frame filter + recursive raw-command policy
- [x] 3. `TargetLocks`: an aborted waiter no longer lets the next acquirer run beside the holder
- [x] 4. `navigatePage` never re-binds a real tab id (typed not-found vs adoption-failed errors)
- [x] 5. PIN pairing throttle, name validation, known row only after auth, no pending-PIN supersede
- [x] 6. Re-pairing revokes the previous token for that name
- [x] 7. Shared extension sessions: refcounted detach, `-32001` re-attach, `tab_detached` echo
- [x] 8. `resolveBrowserParam` narrows the chain to the allow-list before opening anything
- [x] 9. `_ensureAddOnConnection` de-duplicates in-flight connects (and disconnects late ones)
- [x] 10. Lightpanda eviction runs only after the permission check
- [x] 11. `lastUsedBackendByTarget` pruned; shared-Chromium cap reserved synchronously; `withPageSlot` releases when the task settles
- [ ] Live MCP verification after `docker restart navigator`
- [ ] Absorb into `docs/` (api/tool-reference, architecture relay page) and archive this file

## 1. Gateway access policy

`authorizeCdpAccess()` in `cdp-share.js` is now the one raw-CDP access policy. It runs four steps in order:
1. Navigator's internal key (`CONSOLE_API_KEY`, carried only by `relayServer.internalGatewayUrl()`) gets full access.
2. External clients need `ENABLE_CDP_SHARING` (only an explicit `false` disables it).
3. Key match plus DB row.
4. Browser resolution, then an `allowed_browsers` grant.

`/cdp` uses it without an internal key. `authorizeRelayGateway()` wraps it for the relay. A refusal is audited and returns `{status, error}`. An accepted external client returns `{onAccept(ws)}`, which registers the socket with the same `recheckCdpPipes` sweep `/cdp` uses. The sweep timer starts lazily and is shared, and it closes the socket on revocation, a narrowed grant, sharing being disabled, or browser removal.

The relay's `gatewayAuth(req, url, name)` hook may now be async. The mcp-server closure delegates through a dynamic import, so no top-level import changed.

The public `gatewayWsUrl()` no longer carries a key. Before, status rows, `/health`, `Target.getTargets` rows and error messages all embedded the internal console key, which now bypasses every allow-list. The raw CDP column is `allowed_browsers`, the same one `/cdp` reads; `allowed_mcp_browsers` stays MCP-only.

Tests: `tests/cdp-gateway-policy.test.js` covers the internal key, sharing off, scoped key 403, 401/404, recheck closing on revocation, a narrowed grant and sharing off. `tests/relay-hardening.test.js` covers the hook (async refuse/accept, a throwing hook gets 401) and the keyless public URL.

## 2. file:// / host-file policy

`url-policy.js` `assertAllowedCdpCommand(method, params)` has three parts:
- A recursive check of url-ish keys (`*url`, `*urls`, any depth, arrays included).
- `Target.sendMessageToTarget`'s inner JSON command, checked with the same rules. Unparsable input is refused.
- `HOST_FILE_METHODS`:
  - `DOM.setFileInputFiles` with files
  - `DOM.getFileInfo`
  - `Page.handleFileChooser` with files
  - `Page.setDownloadBehavior` or `Browser.setDownloadBehavior` with `downloadPath`
  - `Input.dispatchDragEvent` with `data.files`
  - `Extensions.loadUnpacked`
  - `Target.exposeDevToolsProtocol`

`ALLOW_FILE_URLS=1` opts out. Devtools `Target.sendCommand` and the `/cdp/chromium` pipe both use it. The pipe runs `inspectCdpClientFrame` on every client→browser frame, and a blocked frame gets a CDP error reply with the same id and sessionId. Plain CDP add-ons (cloakbrowser) and relay `/cdp` pipes are not filtered: those browsers do not run on navigator's host.

Tests: `tests/url-policy.test.js` (raw CDP command policy block), `tests/cdp-gateway-policy.test.js` (pipe filtering) and `tests/devtools.test.js` (plan 84 §2).

## 3. TargetLocks

The map tail is removed only when the newest tail has actually settled. Before, it was removed when the newest waiter released, so B aborting let C start while A still held the lock. `isBusy()` was added and the class is exported for tests.

Tests: A holds, B queues and aborts, C must wait for A. Also: an aborted tail waiter keeps the lock busy until A releases.

## 4. Typed target errors

`getTargetState` throws `TargetNotFoundError` (`code TARGET_NOT_FOUND`, message still "Unknown targetId: …") only when the browser layer says `notFound: true`, meaning every searched browser answered "target not found". Every other failure throws `TargetAdoptionError` (`TARGET_ADOPTION_FAILED`, retrySafe): connect failed, attach timed out, the page did not materialise, or the search threw.

`navigatePage` creates on miss only for `isTargetNotFound()`. `attachToExistingTarget` now returns `notFound`. `createTarget` refuses a custom `targetId` that is an open relay tab's id.

Tests: in `tests/devtools.test.js` (plan 84 §4) and `tests/browser.test.js` (classification). The plan 59 group 9 test was updated: an attach failure no longer says "Unknown targetId".

## 5. PIN pairing

- **Throttle.** `PairingThrottle` counts wrong PINs per IP and per name (5 per 10 min) and PIN requests per IP (20 per 10 min). A lockout lasts 60 s and doubles per lockout up to 30 min. A locked peer or name gets close code `RATE_LIMITED` (4011) with no PIN issued or printed. A successful pairing resets the counters.
- **Name validation.** `validateBrowserName` allows letters, digits, space and `- _ . ( ) ' +`, up to 64 characters, starting with a letter or digit. Anything else is refused with 4008.
- **Known registry.** `_rememberKnown` runs only after token or PIN authentication. Pending pairings for never-authenticated names are still listed in `getStatusEntries` while pending (the PIN UX), but are never persisted.
- **Pending PIN.** A hello for a name whose PIN is pending, unexpired and on an open socket is refused with `PAIRING_BUSY` (4010) instead of replacing the genuine PIN. An expired or closed pending PIN can still be replaced.

Tests: `tests/relay-hardening.test.js`.

## 6. Token revocation

PIN acceptance calls `_revokeTokensFor(name)` before minting the new token. The DB already keeps one row per name, so persisted tokens from before the upgrade keep working. Test: after a re-pair, the old token gets 4001 and the new one connects.

## 7. Shared extension sessions

- **Refcounted detach.** `_handleDetachFromTarget` drops only the client's reference. When the last holder detaches, it forwards `Target.detachFromTarget` and clears the entry maps through `_dropEntrySession`, which also clears aliases and domain state. Earlier detaches are answered locally with `{}` plus `detachedFromTarget`.
- **Lost session (`-32001`).** A `-32001` / "Session with given id not found" reply makes `_reestablishSession` run: it re-attaches the target, aliases the client-facing id to the new extension session (`sessionAliases`), and replays the recorded `*.enable` / `Page.setLifecycleEventsEnabled` commands (`sessionDomains`). Replies carry the client's own sessionId.
- **`tab_detached` echo.** Chrome reports `tab_detached` with reason `target_detached` after a detach the gateway itself forwarded. That echo is consumed (`expectedDetach`) and does not tear down a newer session; other reasons still clear the session.
- **Devtools retry.** Devtools `STALE_ERROR_RE` now also matches the `-32001` text, so its stale-retry re-adopts the tab.

Tests: `tests/relay-hardening.test.js` (shared extension sessions).

## 8. Allow-list before opening

The default chain is filtered by `allowedMcpBrowsers` first, so a denied browser is never opened and an allowed later browser is tried. Tests: `tests/browser.test.js` (the old "closes the page" test was replaced, and a later-allowed-browser test was added).

## 9. Add-on connect de-dup

`_addOnConnecting` caches the in-flight connect per add-on. A connect that resolves after the timeout is disconnected. Tests: two concurrent callers share one `puppeteer.connect`, and a late connect gets `disconnect()`.

## 10. Lightpanda eviction

`createTarget` checks the explicit browser against the allow-list before evicting anything. Test: a chromium-only key asks for lightpanda, the existing lightpanda target survives, and the call is refused.

## 11. Leaks and caps

- `pruneLastUsedBackends()` runs on each inactivity tick and drops ids that are neither live nor tombstoned. A close call can still read its own backend.
- `sharedChromiumSlots.reserve()` counts in-flight launches together with launched browsers.
- `withPageSlot` rejects the caller on abort but releases the slot when the task settles.

Tests: in `tests/devtools.test.js`, `tests/cdp-gateway-policy.test.js` and `tests/browser.test.js`.

## Wire-contract notes

- New `/relay` close codes 4010 `PAIRING_BUSY` and 4011 `RATE_LIMITED`. Current extensions treat unknown codes as "reconnect with backoff", which is the intended behaviour. The extensions' `connection-manager.js` tables should mirror them.
- Invalid browser names (over 64 characters or unusual characters) are now refused with 4008. Names the popups allow all pass.
- Existing paired browsers keep working: SQLite tokens are untouched, and the known rows of previously dialed-in browsers stay.
- External `/browser/<name>` clients now need a key whose `allowed_browsers` grants that browser (or NULL), with sharing on. Navigator's own puppeteer is unaffected.
