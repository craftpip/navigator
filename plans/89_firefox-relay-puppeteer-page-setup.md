# 89 — Firefox relay: support Puppeteer's page setup (Page.getFrameTree and friends)

## Status: Proposed — 2026-11-28. 0/3 phases. Found while bringing up the real-Firefox dev browser (plan 87's remaining end-to-end check). Nothing implemented yet.

## Finding

The Firefox extension has never served a navigator tab end to end. Its CDP→BiDi
mapper covers the commands navigator's own tools send (`Runtime.evaluate`,
`Page.navigate`, `Input.*`, `Target.*` …), but navigator drives relay browsers
through Puppeteer, and Puppeteer's page setup sends commands the mapper refuses.
On the dev Firefox 158 (`testing/dev-browsers`), after the `tabs.hide` fix below:

```
Target.createTarget {browser: "dev-firefox", url: "https://example.com"}
→ browser "dev-firefox" unreachable (…): Protocol error (Page.getFrameTree): UnsupportedOperation: Page.getFrameTree
```

Puppeteer's setup and common paths call these, none of which the mapper
handles (`firefox-extension/cdp/bidi/mapper.js` → `UnsupportedOperation`):

- Setup (blocking): `Page.getFrameTree`, `Page.createIsolatedWorld`,
  `Page.addScriptToEvaluateOnNewDocument`, `Log.enable`, `Runtime.addBinding`.
- Navigator paths: `Emulation.setDeviceMetricsOverride` (viewports),
  `Emulation.setFocusEmulationEnabled`, `Page.getNavigationHistory` /
  `Page.navigateToHistoryEntry` (goBack/goForward), `DOM.describeNode` /
  `DOM.resolveNode` (element handles), `Network.setExtraHTTPHeaders`.

## Phases

- [ ] 1. Page setup: map `Page.getFrameTree` (from `browsingContext.getTree`),
      `Page.createIsolatedWorld` (`script.addPreloadScript` + sandbox realm),
      `Page.addScriptToEvaluateOnNewDocument` / remove (`script.addPreloadScript`
      / `removePreloadScript`), `Log.enable` (ack; `log.entryAdded` already
      maps), `Runtime.addBinding` (`script.addPreloadScript` channel argument).
      Done when `Target.createTarget {browser: "dev-firefox"}` returns a tab.
- [ ] 2. Navigator tool paths: viewport emulation (`browsingContext.setViewport`),
      history navigation (`browsingContext.traverseHistory`), element handles.
- [ ] 3. Run the full devtools surface on `dev-firefox` (the plan 87 list:
      input, insertText, tab hiding, contextDestroyed → page.close, suspend/wake)
      and record results here.

## Testing

- Unit: `firefox-extension/test/unit-ff.mjs` — one test per mapped method,
  against the BiDi mock, including the reply shape Puppeteer expects.
- Live: `node testing/dev-browsers/dev-browsers.mjs start firefox`, then the
  navigator-dev MCP tools with `browser: "dev-firefox"`.

## Already fixed on the way (2026-11-28)

- `tabs.hide` / `tabs.show` are promise-only in Firefox (schema `async: true`,
  no callback). `TabIsolation` passed a callback, Firefox threw synchronously
  ("Incorrect argument types for tabs.hide"), and every `Target.createTarget`
  failed. `features/tab-isolation.js` now uses the promise form and never
  throws; the harness mocks now behave like Firefox (an extra callback
  argument throws), and test 72 covers it. Unit suite 144/144; the control run
  without the fix crashes the suite with the real error. Scanned all 94
  promise-only Firefox APIs for other callback calls: none.
