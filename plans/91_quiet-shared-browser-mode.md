# 91 — Quiet mode: share my browser with the AI without it getting in my way

## Status: Proposed — 2026-11-28. 0/5 phases. Requirement from the user; design below, nothing built.

## Requirement (user, 2026-11-28)

The extensions already let the user choose whether agent tabs open as new tabs or
as separate windows (plan 56, `openInWindow`). Add an option so the AI's work never
interrupts the user: everything the agent opens stays in the background and never
comes between the user and their own workflow. The user is *sharing* their browser
(their logins and sessions) with the AI, not handing it over.

## What happens today (chrome-extension, verified in code)

- Tab mode (default): `Target.createTarget` → `chrome.tabs.create({active:false})` in the
  user's **current** window, grouped (special.js:109). Then every synthetic input
  (`Input.dispatchKeyEvent/MouseEvent/TouchEvent`) and every clipped screenshot
  calls `chrome.tabs.update(tabId, {active:true})` (forward.js:56–70) → **the
  user's visible tab switches to the agent's tab** mid-typing.
- Window mode: `chrome.windows.create({focused:false, state:'normal'})`
  (special.js:144) — better, but `Target.activateTarget`, `Browser.focusWindow` and
  `setWindowBounds({focused:true})` still raise windows on request.
- Constraint found today (FINDINGS E2/E8, plan 88): Chrome does not paint background
  tabs. A screenshot of a background tab hangs until the relay's 60 s timeout; a
  full-page capture right after load repeats the first viewport. So "background"
  cannot simply mean "inactive tab": the agent's tab must stay painted.

## Design

Popup setting **"Where the AI works"** (replaces the `openInWindow` checkbox, keeps
its storage key for migration): `tab` (today), `window` (today's window mode),
`quiet` (new). Sent in `navigator-hello` as `workMode`, shown by `list_browsers` /
`Target.getTargets` so the agent knows it is in quiet mode.

Quiet mode rules:
1. **One automation window**, created on first need with `focused:false`,
   `state:'normal'` (minimized windows are not painted), labelled/grouped
   "Navigator". All agent tabs open there; each agent tab may be the active tab
   *of that window* (activation inside it does not take OS focus).
2. **Never touch the user's windows.** No `tabs.update(active)` and no
   `windows.update(focused)` outside the automation window. `Target.activateTarget`,
   `Browser.focusWindow`, `setWindowBounds{focused}` on anything → refused with a
   clear "quiet mode" error (or applied only within the automation window without
   focus — decide in phase 1).
3. **The user's own tabs (adopted, origin "browser")**: reads that work on a
   background tab (Runtime.evaluate, DOM.*) are allowed; actions that need the tab
   visible (input, screenshots) are refused with "tab is in the background and
   quiet mode is on — ask the user to switch to it" instead of switching it.
   Never move the user's tab into the automation window.
4. If the automation window is closed by the user, the next agent tab recreates it
   (still unfocused); tabs the agent had there are reported closed.
5. Firefox: same three modes; the automation window via `browsingContext.create
   {type:"window"}` + `windows.update({focused:false})`.

## Depends on

Plan 90 WP7 R5 (per-tab command queue; activate once per session, never a user tab
without consent) and the R4 decision on driving the user's own tabs.

## Phases

- [ ] 1. Experiment (dev browsers + the user's Mac): is an unfocused, non-minimized
      window that sits *behind* other windows still painted? Chrome's native
      occlusion tracking (Windows/macOS) stops painting occluded windows; Linux/X11
      does not. Measure screenshot, full-page capture and input on such a window;
      try `chrome.windows.create` with a position that keeps it mostly covered vs
      off to one side. Decide the fallback when it is not painted (clear error vs
      brief non-focusing un-occlusion).
- [ ] 2. Extension: `workMode` setting + migration from `openInWindow`; automation
      window manager; activation/focus guard in forward.js / special.js / local.js;
      popup UI with one-line explanations.
- [ ] 3. Relay + navigator: `workMode` in hello → `list_browsers` / `getTargets`
      column; readable errors from the guard; tool descriptions mention quiet mode.
- [ ] 4. Firefox extension parity (after plan 89 makes Firefox drivable).
- [ ] 5. Docs: docs/architecture (browser-runtime), extension READMEs, tool reference.

## Testing

- Unit (both harnesses): in quiet mode no `tabs.update({active:true})` / `windows.update({focused:true})`
  call ever targets a window other than the automation window; createTarget lands in
  the automation window; input on an adopted background user tab is refused with the
  quiet-mode error; migration of `openInWindow: true` → `window`.
- Live (testing/dev-browsers, `--visible` so focus is observable, plus the user's
  real Chrome): open a "user" tab and keep it active; run createTarget, insertText,
  clicks, full-page screenshot on agent tabs; assert the user's active tab and
  focused window never change (`chrome.windows.getLastFocused` before/after) and
  screenshots are correct.
