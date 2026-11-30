# Dev browsers (meridian)

A dedicated Google Chrome and a dedicated Firefox that load the repo's
`chrome-extension/` and `firefox-extension/` straight from disk and pair with the
**dev** navigator (`http://localhost:1994`). Use them to test extension changes
end to end without touching your everyday browsers or live.

```bash
node testing/dev-browsers/dev-browsers.mjs start            # both, hidden, paired as dev-chrome / dev-firefox
node testing/dev-browsers/dev-browsers.mjs status
node testing/dev-browsers/dev-browsers.mjs reload chrome    # after editing chrome-extension/
node testing/dev-browsers/dev-browsers.mjs reload firefox   # after editing firefox-extension/ (restarts Firefox)
node testing/dev-browsers/dev-browsers.mjs start --visible  # on your desktop instead of Xvfb
node testing/dev-browsers/dev-browsers.mjs logs firefox
node testing/dev-browsers/dev-browsers.mjs stop
```

Then drive them like any relay browser, e.g. the `navigator-dev` MCP tools with
`browser: "dev-chrome"`. Options: `--server URL` (another navigator), `--name N`
(with a single browser).

Fixture pages for tests (form, history pages, /slow, /tall):
`systemd-run --user --unit=navdev-fixtures --collect node testing/dev-browsers/fixture-server.mjs 8790`
→ `http://127.0.0.1:8790/form` (the dev browsers run on the host, so they reach it).
Test findings are logged in `FINDINGS-<date>.md` here.

## How it works

| | Chrome | Firefox |
|---|---|---|
| Binary | `/usr/bin/google-chrome` | `/usr/bin/firefox` |
| Profile | `~/.cache/navigator-dev/profiles/chrome` | `~/.cache/navigator-dev/profiles/firefox` |
| Debug port | CDP `9333` | WebDriver BiDi `9444` |
| systemd user unit | `navdev-chrome` | `navdev-firefox` |
| Extension load | `Extensions.loadUnpacked` over a DevTools pipe (`chrome-host.mjs`) | BiDi `webExtension.install` (temporary add-on) |

- **Hidden by default.** Both draw on a private Xvfb display `:97`
  (unit `navdev-xvfb`). `--visible` uses your Wayland session instead.
- **Pairing is automatic.** The script opens the extension's own `popup.html` in
  a background tab and sends it the same messages the popup sends (`connect`,
  `send-pin`, `popup-query`), reading the PIN from `docker logs navigator`.
  Once paired, the token is kept; later starts reconnect with no PIN.
- **Chrome:** branded Chrome ignores `--load-extension` since 137, so
  `chrome-host.mjs` launches it with `--remote-debugging-pipe
  --enable-unsafe-extension-debugging` and loads the unpacked extension over the
  pipe. It must keep running: it is the unit's main process. Chrome for Testing
  would accept `--load-extension`, but on Ubuntu its sandbox needs an AppArmor
  profile; the system Chrome already has one.
- **Firefox:** the extension UUID is pinned in `user.js`
  (`extensions.webextensions.uuids`) so the `moz-extension://` origin is known
  for `--remote-allow-origins`. Firefox allows one WebDriver session and the
  extension needs it for its CDP→BiDi bridge, so the script's session is short:
  install, pair, end, then the extension reconnects BiDi itself.
  `--remote-allow-system-access` (test-only) lets the script open `popup.html`
  from the privileged browser window, since BiDi refuses to navigate to
  `moz-extension://`. Storage and UUID survive the reinstall on every start
  (`keepStorageOnUninstall`, `keepUuidOnUninstall`).

## Known limits

- Firefox pairs and reconnects, but navigator cannot open tabs on it yet:
  Puppeteer's page setup needs `Page.getFrameTree` and other methods the
  mapper lacks. See `plans/89_firefox-relay-puppeteer-page-setup.md`.
- The dev navigator's container can't reach the host's LAN IP, so the
  `/browser/<name>` gateway is dialled over loopback inside the container
  (plan 88); the browsers themselves use `localhost:1994`.
