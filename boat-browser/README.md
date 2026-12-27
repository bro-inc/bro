# boat-browser

The boat.dev equivalent of `cloud-browser/` (the Railway deployment): one long-lived headful
Chrome, its DevTools (CDP) port fronted by a token-checked proxy, so `REMOTE_CDP_URL` /
`REMOTE_CDP_TOKEN` in `tools.js` work against it unchanged — same code path, different host.

boat.dev sandboxes are full VMs with Chrome already installed and a persistent filesystem
(snapshotted on stop, restored on resume), not a container image you build — so there's no
Dockerfile here. Instead `setup.sh` is a `boat new --setup-file` script that installs
everything as a systemd service the first time the sandbox boots.

## Why this needed its own proxy (not just `boat host` on port 9222 directly)

Chrome's CDP HTTP server refuses any `Host` header that isn't `localhost`/an IP (a DNS-rebind
guard) — confirmed live: exposing `9222` directly via `boat host` gets a 500 from Chrome,
which boat.dev's own reverse proxy (Caddy) surfaces as a 502 `upstream unavailable`. Same
problem `cloud-browser/proxy.mjs` already solves for Railway: front Chrome with a proxy that
replays the WebSocket handshake with `Host: 127.0.0.1:9222`, and reuse that.

One boat.dev-specific fix on top: the proxy must bind to `::` (IPv6 wildcard), not
`0.0.0.0`/`127.0.0.1` — boat sandboxes are IPv6-routed internally and `boat host`'s proxy
can't reach an IPv4-only bind.

## Pieces

| file | role |
|---|---|
| `proxy.mjs` | same design as `cloud-browser/proxy.mjs` — bearer-token gate in front of `9222`, rewrites `/json/version`'s discovery URL to the public `wss://` host, splices the websocket through with the right `Host` header. Lazily launches/kills Chrome the same way. |
| `setup.sh` | `--setup-file` script: writes `proxy.mjs` onto the sandbox, generates a `CDP_TOKEN`, calls `boat host self 9223 --public` (the sandbox's own `boat` CLI is pre-authenticated, so it can learn its own public subdomain without an external step), installs `proxy.mjs` as the `cdp-proxy` systemd service, enables it. |

Chrome's `9222` is **never** exposed — only the proxy's `9223`, hosted via `boat host`, and it
401s without `Authorization: Bearer $CDP_TOKEN`. `boat host --public` skips boat.dev's own
gate token; auth is at the proxy layer, same trust model as the Railway deployment's public
Railway domain.

## Create a sandbox

```bash
boat new --ttl 0 --no-auto-stop --setup-file boat-browser/setup.sh --json
```

(`--ttl 0`/`--no-auto-stop` — or a real TTL plus periodic `boat extend` — since this is meant
to be long-lived like the Railway deployment, not a one-hour scratch box.)

Wait for `boat info <id>` to show `"setupStatus":"done"`, then read back the generated
credentials:

```bash
boat ssh <id> -- cat ~/boat-browser/info.txt
# REMOTE_CDP_URL=https://<subdomain>-9223.on.boat.dev
# REMOTE_CDP_TOKEN=<generated token>
```

## One sandbox per user (production)

`setup.sh` also leaves `~/boat-browser/rekey.sh` on the sandbox: it gives that sandbox a fresh
CDP token, re-registers its own public URL, rewrites the `cdp-proxy` unit with both, clears
Chrome's profile locks, restarts the proxy, and prints `{"url","token"}`. That's what makes a
**template** possible: create one sandbox with `setup.sh`, never log into anything on it, and
save it with `boat snapshot <id> <name>`. With `BOAT_TEMPLATE_SNAPSHOT=<name>` set on the main
server, `boatSandbox.js` creates each user's own sandbox from that snapshot (`boat new --from`) on
their first browser use and runs `rekey.sh` there — without that, every sandbox would share the
template's token and point at the template's URL. Use a named snapshot, not the stopped sandbox:
boat.dev deletes a sandbox's data after 14 days stopped.

## Use it

```bash
REMOTE_CDP_URL=https://<subdomain>-9223.on.boat.dev \
REMOTE_CDP_TOKEN=<the generated token> \
node cloud-browser/demo-3tabs.mjs
```

`demo-3tabs.mjs` is unmodified — it's generic against any `REMOTE_CDP_URL`/`REMOTE_CDP_TOKEN`,
confirmed working against this deployment (3 concurrent tabs, ~4.2s total).

## Stop / resume

`boat stop <id>` snapshots the filesystem; `boat resume <id>` restores it and the systemd
service auto-starts (confirmed live — `cdp-proxy` was `active` immediately after resume, and
the public `boat host` route kept working with no re-registration needed). Cookies/logins live
on that same persistent disk (Chrome's profile dir), so they survive a stop/resume exactly like
they'd survive a laptop sleeping and waking — no separate volume to configure, unlike
`cloud-browser/`'s Railway `/data` mount.

This is also the only real cost lever for this deployment: the proxy's own lazy Chrome
launch/idle-kill (see `proxy.mjs`) only saves the sandbox's own RAM, but boat.dev bills for the
sandbox's wall-clock uptime regardless of what's running inside it. `boatSandbox.js` (repo root)
automates the actual saving: set `BOAT_SANDBOX_ID` to this sandbox's id and the main server
resumes it on demand the moment a thread needs a browser, then stops it again (snapshotting
first) after `BOAT_IDLE_STOP_MS` (default 15 min) with nothing live. Leave `BOAT_SANDBOX_ID`
unset to keep this sandbox running continuously (e.g. `--ttl 0 --no-auto-stop`, as above) and
manage stop/resume by hand instead.

## Limits

One sandbox = one Chrome = one shared context: one user's concurrent threads are separate tabs
sharing that user's cookie jar. Per-user sandboxes (above) are what keep different people apart.
The paid plan allows 100 active sandboxes (the trial caps 2).

## Cost

Confirmed live: `boat.dev`'s trial requires starting the $20/mo plan (a card on file) before
`boat new` will create anything — despite being marketed as a free trial with 2 sandboxes, it
is not card-free. Default machine type bills ~$0.036/hr while running; a systemd-managed
Chrome only costs the sandbox's own idle/running state, same tradeoff as Railway's lazy-launch.
