# 93 — Console UX redesign: task-first panel, same clean look

## Status: In progress — 2026-11-29. Manage redone (new page behind the Manage tab, classic at /console/manage-classic, full parity) — live. Logo colours applied panel-wide (live). Status, Web tools and the login page redone (live). Next: API keys, then Domain hints. 5/7.

## What went wrong in attempt 1 (keep for next time)

- Changed the live panel in place instead of building beside it, so every misstep showed up in the panel the owner uses.
- Spent space: wide labelled sidebar, a separate title bar, roomy cards and padding — the owner values density.
- Global, generic CSS class names collided with the old stylesheet and broke pages that were not being redesigned.
- Showed work before checking every page visually at desktop and phone width.

## Owner direction after attempt 1 (2026-11-29)

"Make the user experience good. Think about how the editing is done and make
forms instead of it in the place of editing. Redo the whole panel, not reduce —
in a way that everything is perfect according to the Claude standards."

## Scope and rules (owner, 2026-11-29, after attempt 1)

- **Redo:** Manage → Settings, API keys, Domain hints. "The current design is perfect, but I am telling you to redo it because you are Claude" — make them better, not just different.
- **Keep as is:** Web tools ("it does its job perfectly") and Status.
- **Compact:** no added whitespace; at least today's information per screen.
- **Forms for editing:** Manage today is key/value rows with forms embedded for bigger values; editing should happen in proper forms.
- **Theme from the logo:** alligator green #0d442b (primary), lime #879f2a (sunglasses frame, accent), cream #f0f1d4 (snout, warm surface), near-black lenses (text).
- **Safety:** each redone page is a preview at its own path (/console/settings, /console/access, /console/extraction) inside today's header; styles scoped under one root class; old page stays until approved; every page checked in light/dark, desktop/phone before showing.

## Pages (owner, 2026-11-29: "I liked the colors… apply those colors on the whole panel. Redo the status page, web tools page, API keys page, then domain hints page.")

- [x] Logo colours on the whole panel — 2026-11-29, live. Done by retinting the old stylesheet's tokens (`--blue` → logo green, cream backgrounds, green-tinted lines/muted; dark variants) in `style.css` `:root` / `html[data-theme="dark"]`, plus the one hard-coded dark primary button. No layout change. Chart series colours left alone (they encode data).
- [x] Status redo (live 2026-11-29) — Activity card → one-line runtime strip under the overview (4 cells, sparklines kept); engine rows one line; Live activity given exactly the Search engines card height (scrolls inside; align-items:start — stretch caused a grow-forever feedback loop). Desktop page 1882 → 1463 px. Tests 1208 pass. Owner 2026-11-29: "lots of empty spaces… manage it correctly. It should look well professional."
- [x] Status follow-ups (live 2026-11-29) — runtime sparkline cells fixed at 22px so the strip keeps its height while the graph is still "collecting"; Search engines rows rebuilt as fixed columns with a header (# · Route · Type · Score · Latency · 24h · Results · actions), phone hides Type/Latency/Results and the pill. Owner: "content is here and there".
- [x] Login page (live 2026-11-29) — server-rendered in `src/console-auth.js`; logo palette tokens, logo inside the card, green primary button, compact card. Needs a server restart to show.
- [x] Web tools: tool groups inline (label + chips on shared lines, no boxes; hint → tooltip) — owner: block grouping wasted height (NETWORK held one tool). Chip area ~280 → ~120 px.
- [x] Too much green on Domain hints (owner) — fixed panel-wide 2026-11-29: base `.button` text neutral (was `--blue` → green everywhere), neutral `.hint-group-accent` fill, active tabs = neutral + green underline, method card = green outline only, panel/line tokens near-neutral. Green now marks only active/primary/selected.

- [x] Manage (was the Settings preview; now behind the Manage tab, renamed Manage, classic view kept; parity added: Edit as JSON for browsers/models, Duplicate, search reset-all, default values, built-in position) — built 2026-11-29, awaiting review. `src/web-console/src/v2/` (ui.jsx primitives, v2.css scoped under `.v2`, settings/{index,meta,BrowsersEditor,EnginesEditor,ModelsEditor}.jsx). 9 sections (Browsers, Search, Fetching pages, AI models, Access & tools, Server, Remote desktop, Logs & recovery, Advanced) with plain labels + env names; one compact row per setting (switch / number+unit / choice / text), per-row reset (staged, sent as a real reset), search across sections, staged changes with a Review (old → new) and one Save; forms (modals) for browsers (order = fallback chain, up/down), AI models (keeps unknown fields — the old serializer dropped `label`), engines table with masked API keys, tools checklist; paired-but-unsaved browsers offered, not auto-added. Checked light/dark, 1440/390 px, a real save + reset on dev; old pages pixel-identical (Keys/Hints) / visually unchanged.
- [ ] API keys (preview /console/access)
- [ ] Domain hints — owner (2026-11-29): "careful… the domain hints creation page is very complicated and it should be compact as well." Study the editor (default / flow / script methods, FlowEditor, HintTest pane) fully before redesigning; keep it at least as dense as today.
- [ ] Switch-over: old routes point to the approved pages; theme applied console-wide if the owner wants

## Requirement (owner, 2026-11-29)

"Can we redo the panel? The panel is too old school. I like how clean the panel
looks but the problem is the user interface — the user experience."
Keep the visual style (light, clean, the existing type and colours); redesign how
the panel is organised and how tasks flow.

## What the walk-through found (dev console, 2026-11-29)

Screenshots: desktop 1440 px and phone 390 px of Status, Manage, Web tools, API
keys, Domain hints.

1. **No "what needs my attention".** Status headline says "All monitored systems
   are healthy" while 2 browsers are offline, 46 of 212 requests failed in 24 h
   and 20 errors are listed — at the bottom. While loading, the header shows
   OFFLINE next to a bare spinner.
2. **Organised by internals, not tasks.** Env-var names, raw tool/CDP method
   names, a JSON browser array — instead of "connect a browser", "give an agent
   access", "fix a site's extraction", "why did that fail".
3. **Browsers have no home.** Status rows (actions behind ⋮), Manage → BROWSERS
   array editor, and a PIN card that only appears mid-pairing.
4. **Manage is a raw .env editor.** ~60 variables in one 4,700 px page, essentials
   beside scheduler weights; opens with an unsaved change the user did not make
   ("2 paired browsers are not in BROWSERS yet… Save changes (1)").
5. **Activity is not actionable.** A 5-series chart dominates; feed and errors are
   separate panels; no drill-down from an error to its call, tab and key.
   Cumulative tiles disagree (searches 0 vs tool calls 454).
6. **Hints is a flat table of 46** (38 are LAN test fixtures): no grouping by
   site, no last-tested/health, cryptic `sel` badge; testing lives inside the
   editor only.
7. **Web tools is a 30-button grid of method names** with a schema form; no
   task flows (search → fetch → screenshot), no history.
8. **Header spends space on rare actions** (Remote Desktop is the most prominent
   control on every page); live/pause and theme compete with navigation.
9. **Phone width is one endless stack.**

## Structure (owner-approved 2026-11-29)

Navigation by task (left sidebar on desktop, bottom bar or menu on phone):

| Section | Replaces | What it is for |
|---|---|---|
| **Overview** | Status | "Needs attention" list first (offline browsers, failing engines, error spikes — each with its fix action), then a compact health strip and today's numbers |
| **Browsers** | Status drivers + Manage BROWSERS + PIN card | One card per browser: status, tabs, roles, owner description; Connect-a-browser wizard with the PIN shown inline; edit/forget/remove in place |
| **Activity** | Live feed + recent errors + request chart | One filterable timeline (tool, browser, key, ok/failed); click any row → detail drawer (args, response, error, tab); chart as a small header |
| **Extraction** | Domain hints | Hints grouped by site, with last test result; editor and live test side by side; test fixtures filterable/hidden |
| **Playground** | Web tools | Task-first (Search, Fetch, Screenshot, Drive a tab) with tool picker for experts; request history |
| **Access** | API keys (+ auth mode summary) | Keys with last used / call counts; who can reach the console and MCP, in plain words |
| **Settings** | Manage | Grouped essentials first, "Advanced" collapsed per group, search, plain-language labels with the env name secondary, review-changes-before-save |

Header: logo, global search/command palette (jump to a browser, hint, setting,
key), live indicator, theme; Remote Desktop moves into Browsers/Settings.

## Phases

- [x] 0. Owner choices (2026-11-29): **left sidebar** navigation; Overview leads with **Needs attention**; delivered **section by section** (shell + Overview + Browsers first, each reviewed on dev before the next).
- [x] 1. App shell (2026-11-29): left sidebar with the 7 sections and an attention badge, slim top bar (title, Live/Paused/Connecting…, theme), old URLs still work (`lib/routing.js` SECTIONS + aliases), "Connecting…" instead of OFFLINE before the first answer, sidebar becomes a scrolling strip under 860 px. Command palette moved to a later phase.
- [x] 2. Overview (2026-11-29): `lib/attention.js` (pure, 7 tests in tests/console-attention.test.js) — offline user browsers with roles, pending pairings, unreachable CDP add-ons, cooling engines, unexpected failures in the last hour (critical first), saturated page slots, VNC, partial loads; "All good" only when empty. Health strip (browsers online, requests today + failure rate, page slots, server) and recent activity, every item linking to where it is fixed.
- [x] 3. Browsers (2026-11-29): cards grouped "Your browsers" / "Navigator's browsers" with plain-language state (Connected / Ready / Waiting for PIN / Offline / Not paired), what each is used for, offline hints, open tabs, Edit / Forget pairing / Remove, PIN card inline, Connect-a-browser guide with this server's URL, Remote Desktop on the built-in Chromium card (moved out of the header).
- [x] 3b. Activity interim: the old dashboard minus its misleading health headline and the duplicate browser list; chart full-width.
- [ ] 4. Activity: unified timeline + detail drawer.
- [ ] 5. Settings + Access: grouped settings with advanced sections, review-before-save; keys with usage.
- [ ] 6. Extraction + Playground.
- [ ] 7. Phone layout pass, accessibility (keyboard, focus, contrast), docs and console screenshots.

## Testing

- Component tests (jsdom, `tests/*.test.jsx`) for the attention list rules,
  the browser connect flow states and settings review-before-save.
- A scripted walk (puppeteer against the dev console, like the one that produced
  the findings above) capturing every section at 1440 and 390 px before/after.
- Keep C1 (SVG previews as images) and the plan 90 R1 hidden-PIN behaviour.

## Found while testing (2026-11-29)

- Dev Chrome (`testing/dev-browsers/dev-browsers.mjs start chrome`) now exits ~3 s after pairing: Chrome's own `about:blank` tab disappears ~2 s after launch (no command from the server, none of the extension's close paths fire), and when the launcher then closes the pairing tab Chrome has no tabs left and quits (exit 0). Cause not found yet; screenshots switched to a self-launched headless Chrome (`SHOT_LAUNCH=1`). To investigate separately — likely fix in the launcher is to keep a tab of its own open.
