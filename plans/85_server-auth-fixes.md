# 85 — Server auth and hardening fixes (console gate, secret redaction, JSON-RPC envelope)

## Status: In progress — 2026-11-24. 10/10 fixes implemented with unit + HTTP tests. Coordinator follow-ups done: `docker/entrypoint.sh` x11vnc now loopback-only unless `VNC_PASSWORD`; `ENABLE_HTTP_HEALTH` description corrected in `src/config-schema.js`; every state-changing console/ops endpoint (relay forget/remove, hints, VNC, cache, `/engines/reset*`, `/debug/*`) now goes through `requireConsoleAdmin` (`isAdminMutation`, test in the plan-85 block); `/extract` stale-retry also matches adoption failures; VNC_PASSWORD + console gate documented in docs/operations and AGENTS.md. Full suite 1092 pass / 3 baseline fail. Remaining: live verification on the rebuilt container and console UI; BROWSERS/POST_PROCESSOR_MODELS secrets still shown unmasked in /console/config (masking would corrupt JSON saves — needs a per-field design).

Scope: `src/mcp-server.js` (not the relay `gatewayAuth` closure), `src/console-auth.js`,
`src/activity.js`, `src/db.js`, `src/vnc-manager.js`, `src/page-responses.js`,
`src/config.js`, `navigator.js`, and new modules:

| Module | Owns |
|---|---|
| `src/secret-redaction.js` | the one redaction rule set — `redactArgs` (tool-errors.log **and** `mcp_calls`), `redactSecretText`, console config masking |
| `src/console-access.js` | `ConsoleAccessPolicy` — who may use privileged console endpoints, who may see secrets in `/health` |
| `src/jsonrpc.js` | JSON-RPC envelope: parse errors, invalid requests, batches |
| `src/extract-html-cache.js` | `ExtractHtmlCache` for `/extract?cacheHtml=1` |
| `src/viewport.js` | `parseViewportArg` — one bounded viewport parser for screenshot, crop and SVG |

## Checklist

- [x] 1. Console endpoints no longer nullify `MCP_ALLOW_UNAUTHENTICATED=0`
- [x] 2. Tool args / previews redacted before they reach `navigator.db`
- [x] 3. `mcp_calls` pruned with the 7-day activity retention
- [x] 4. `safeNextPath` open redirect via control characters
- [x] 5. x11vnc loopback-only by default, `VNC_PASSWORD` opt-in
- [x] 6. `web_page_svg` output-mode gating shared with `web_page_screenshot`
- [x] 7. `/extract cacheHtml=1` maps each result to its own requested URL
- [x] 8. Stateless `/mcp`: parse error, invalid request, batches
- [x] 9. Viewport bounds; `ENABLE_HTTP_HEALTH` documented; CLI scheme-less host
- [x] 10. `/health` redacts relay keys for unauthenticated callers regardless of password
- [ ] Live verification on the rebuilt container (MCP tools + console UI)
- [ ] Follow-up (other owner): `docker/entrypoint.sh:63` still starts x11vnc `-nopw` on all interfaces when VNC is enabled at boot
- [ ] Follow-up (other owner): `src/config-schema.js` `ENABLE_HTTP_HEALTH` description ("Serve /health and /stats.") → "Start the HTTP listener for /health and /stats even when HTTP MCP is off."
- [ ] Absorb into `docs/` (security + configuration sections) and archive

## 1. Console endpoints vs `MCP_ALLOW_UNAUTHENTICATED=0`

**Bug.** Without `CONSOLE_PASSWORD` every `/console/*` route was anonymous, so even with
`MCP_ALLOW_UNAUTHENTICATED=0`: `GET /console/mcp-client-key` returned the full-access
"Web Tools UI" key in plaintext, `GET /console/config` returned `manager.config`
(incl. `mcpApiKeys`, engine API keys), `POST /console/api-keys` minted keys, `PUT
/console/config` could flip auth back open, and `/console/mcp` ran every tool for any key.

**Fix.** `ConsoleAccessPolicy.authorizeAdmin()` gates `/console/api-keys`,
`/console/config` (all methods) and `/console/mcp-client-key`:

| Console password | MCP auth | Result |
|---|---|---|
| set | any | signed-in console required (401 otherwise; the login gate already enforces it) |
| unset | open (`MCP_ALLOW_UNAUTHENTICATED` not `0`) | open — the documented "unset = no login" mode |
| unset | keys required | a **privileged** API key (grant covers every available tool and every shareable MCP browser), else **403** "set CONSOLE_PASSWORD …" |

A restricted key never passes: these endpoints mint keys and change auth, so a
`web_search`-only key must not escalate. `/console/mcp` now resolves the presented key's
`allowed_tools` / `allowed_mcp_browsers` exactly like `/mcp`.

`GET /console/config` never returns secrets (`maskConsoleConfigPayload`): sensitive-named
runtime config fields (`mcpApiKeys`, `exaApiKey`, …) and secret env keys
(`*_API_KEY`, `*_PASSWORD`, …) in `env` / `configValues` become `********`. The console
UI only checks a key is non-empty (Search Engines editor: "[key is entered - edit to
change]") and sends only edited keys, so it keeps working; `applyConfigUpdates` drops a
mask posted back unchanged (`dropMaskedSecretUpdates`) so `********` is never stored.

**Known limit.** `BROWSERS` (cdpUrl `?key=` of user-owned CDP endpoints) and
`POST_PROCESSOR_MODELS` (custom `headers`) are returned unmasked: the console edits them
as whole JSON values and writes them back, so masking would corrupt them on save.

**Testing.** Unit: policy matrix (open / 403 / privileged vs restricted key / password).
HTTP: 403 + hint for all five endpoint/method pairs; admin key 200, narrow key 403; open
mode still serves the client key; config payload contains no secret; masked PUT leaves
`.env` intact; `/console/mcp` with a `web_search` key lists only `web_search`.
Live: with `MCP_ALLOW_UNAUTHENTICATED=0` and no password the Keys / Manage / Tools pages
show the 403 message; with a password everything works after login.

## 2. Raw tool args persisted

**Bug.** `recordMcpCall({ args })` stored `JSON.stringify(args)` in `mcp_calls`, and
`GET /stats/activity/p-<id>` returned it — `Input.insertText` passwords landed in
`navigator.db` and the console.

**Fix.** `recordMcpCall` (the single writer) runs `redactArgs` — the same function
`logToolError` uses, moved to `src/secret-redaction.js` and made recursive (raw CDP
`params.text`, nested headers) and idempotent — plus `redactSecretText` (`?key=`,
`Bearer …`, `nvg_…`) on the response preview and error. Rows written before the fix are
re-redacted on read (`getMcpCallForActivity`, `getMcpCallById`).

**Testing.** Unit: nested/idempotent redaction, free-text masks, DB row after
`recordMcpCall`, legacy row re-redacted on read. HTTP: a `tools/call` carrying
`text`/`apiKey` leaves neither in `mcp_calls`. Existing `logToolError` redaction test unchanged.

## 3. `mcp_calls` never pruned

`pruneActivity` now also `DELETE FROM mcp_calls WHERE ts < cutoff` (7 days, same as the
rows it links to). **Testing:** unit — an 8-day-old row is removed, a fresh one kept.

## 4. `safeNextPath` open redirect

`/\t/evil.com` passed (browsers strip tab/CR/LF → `//evil.com`). Now any control
character, whitespace or backslash is rejected, then the path is parsed against a dummy
origin and must stay same-origin; login/logout targets still fall back to `/console`.
**Testing:** unit — tab/CR/LF/space/NUL/DEL/backslash variants rejected, query/hash kept.

## 5. Unauthenticated VNC

x11vnc ran `-nopw` on every interface. `VncManager.buildX11vncArgs()` now:
- no `VNC_PASSWORD` → `-localhost -nopw` (loopback only). websockify (noVNC) runs in the
  same container and now dials `127.0.0.1:<VNC_PORT>` explicitly, so the browser viewer
  on `NOVNC_PORT` keeps working.
- `VNC_PASSWORD=<secret>` → all interfaces with `-passwdfile rm:<file>`; the password is
  written to a 0600 temp file x11vnc deletes after reading (never in argv / `ps`).

**New env var:** `VNC_PASSWORD` (default empty) — set it to allow direct VNC clients on
`VNC_PORT` from outside the container, password-protected.

**Not fixed here:** `docker/entrypoint.sh` starts its own `x11vnc -nopw` at boot when
VNC is enabled — outside this item's file scope; needs the same `-localhost` change.
**Testing:** unit — argv for both modes, password file mode 0600, env default.
Live: console VNC start → noVNC view works; `nc <host> 1995` refused without a password.

## 6. `web_page_svg` output modes

`output:"url"` built `/download/<id>` links with the download route disabled (404), and
`output:"file"` wrote without `ENABLE_SCREENSHOT_PATH` and returned a container path.
`availableOutputModes()` / `resolveOutputMode()` (`src/page-responses.js`) now drive both
the advertised enum and the per-call decision for screenshot and SVG. An unavailable
SVG mode falls back to inline with a `Note:` naming the missing setting; file mode shows
the host path via `resolveDisplayPath` (like screenshots); url mode no longer prints a
container path. **Testing:** unit — mode matrix + notes; HTTP — SVG enum is `["inline"]`
by default and `["inline","file","url"]` when both settings are on.

## 7. `/extract cacheHtml=1` cross-URL cache

A redirected result's HTML was cached under every not-yet-cached requested URL (B got
A's HTML). `ExtractHtmlCache.remember()` maps each result to its own request through the
result `index`; the redirected final URL is never a key. **Testing:** unit — redirect,
failed sibling, served-from-cache skip, LRU eviction; HTTP — after A redirects and B
fails, B is fetched fresh and A is served from cache.

## 8. Stateless `/mcp` envelope

Invalid JSON was HTTP 500, a `null` body a TypeError 500, and batch arrays were treated
as notifications (204, calls dropped). `parseJsonRpcText` returns HTTP 400 with
`-32700` (parse error) or `-32600` (empty / non-object body); `dispatchJsonRpc` answers
batches element by element (max 100, empty batch `-32600`, notification-only batch →
204) — the SDK in `package.json` (1.32.x) accepts batches on its streamable transport,
so the stateless path matches it. `/mcp` and `/console/mcp` share `answerStatelessMcp`,
which logs and records each `tools/call` once. **Testing:** unit — envelope cases;
HTTP — 400 + codes, a 3-element batch answers ids 1 and 2.

## 9. Viewport bounds, `ENABLE_HTTP_HEALTH`, CLI host

- `parseViewportArg` (`src/viewport.js`) caps width/height at 16384 px (Chromium's
  texture limit) with `viewport.width must be at most 16384 px`; screenshot, crop and
  SVG share it (the SVG copy of the parser is gone).
- `ENABLE_HTTP_HEALTH` is **not** turned into a route gate: it defaults off and the
  console, extension probe and CLI all need `/health` + `/stats`, so gating would break
  every default deployment. It is documented (comment in `src/config.js`) as "start the
  HTTP listener even when nothing else needs it"; secrets in `/health` are handled by
  fix 10 instead. The schema description lives in `src/config-schema.js` (follow-up).
- `navigator.js` prefixes `http://` to a scheme-less `MCP_API_HOST`, like the server's
  `buildApiBaseUrl`.

**Testing:** unit — viewport cap + existing contract; CLI spawned against a stub server
with `MCP_API_HOST=127.0.0.1` reaches `/health`. HTTP — 1e7 viewport → clear tool error.

## 10. `/health` relay keys

`/health` redacted relay `cdpUrl` keys only when a console password was set. Now
`ConsoleAccessPolicy.canSeeSecrets()` shows them only to a signed-in console or a caller
presenting a trusted API key, regardless of password. **Testing:** unit — matrix; HTTP —
anonymous `/health` has no key, `Bearer <trusted key>` sees it.

## Visible behavior changes

- Console with no password + `MCP_ALLOW_UNAUTHENTICATED=0`: Keys, Manage and Tools pages
  get 403 "set CONSOLE_PASSWORD …" (Status page unaffected).
- `/console/config` shows `********` for secret values.
- `/health` without auth shows `key=<redacted>` in relay cdpUrls even with no password.
- `/mcp` malformed bodies → HTTP 400 JSON-RPC errors; batches answered.
- `web_page_svg` advertises only usable output modes; viewport > 16384 px is an error.
- x11vnc listens on loopback unless `VNC_PASSWORD` is set.
