# Plan 88 — stuck-tab live cases

Live end-to-end checks for `plans/archive/88_stuck-user-tab-timeouts.md`, run against a
navigator MCP endpoint over stateless JSON-RPC.

| File | What |
|------|------|
| `stuck-tab-server.mjs` | Test site: `/ok/<n>`, `/slow` (90 s), `/hang` (streams forever), `/pending`, `/never` |
| `p88-cases.mjs` | Cases 2, 3, 5, 6, 8, 10, 11 on one browser |
| `p88-outage.mjs` | Cases 1 and 7: navigate while the site is down, then up (runs `docker exec navigator pkill`) |
| `p88-case49.mjs` | Case 4 (the user navigates the tab during our navigate) and case 9 (extension link drops mid-navigate) — relay only |
| `p88-case9.mjs` | Case 9 alone |
| `p88-shot.mjs` | Screenshot of a background vs an activated relay tab |
| `p88-pair.mjs` | Runs **inside** the container: drives a headless extension Chromium on :9223 (`connect`, `pin`, `status`, `drop`, `reconnect`, `usernav`) |

## Recipe (dev instance, all inside the `navigator` container)

```bash
docker cp testing/plan88/stuck-tab-server.mjs navigator:/tmp/ && docker cp testing/plan88/p88-pair.mjs navigator:/tmp/
docker exec -d navigator node /tmp/stuck-tab-server.mjs 8788
# a headless Chromium with the extension, as a relay "user" browser
docker exec -d navigator sh -c 'chromium --headless=new --no-sandbox --disable-gpu --user-data-dir=/tmp/p88-prof \
  --remote-debugging-port=9223 --load-extension=/app/chrome-extension --disable-extensions-except=/app/chrome-extension about:blank'
docker exec navigator node /tmp/p88-pair.mjs connect http://127.0.0.1:1994 p88relay
docker exec navigator node /tmp/p88-pair.mjs pin "$(docker logs navigator 2>&1 | grep -a 'PIN:' | tail -1 | grep -oE '[0-9]{6}')"
export AUTH="Bearer <MCP key>"
node testing/plan88/p88-cases.mjs  http://localhost:1994/mcp http://127.0.0.1:8788 chromium
node testing/plan88/p88-cases.mjs  http://localhost:1994/mcp http://127.0.0.1:8788 p88relay
node testing/plan88/p88-outage.mjs http://localhost:1994/mcp p88relay
node testing/plan88/p88-case49.mjs http://localhost:1994/mcp p88relay
```

The test site runs inside the container because a host firewall can drop container → host
traffic. The extension profile keeps its session token, so after a container restart you
only relaunch Chromium (no PIN).
