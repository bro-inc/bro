# cloud-browser

Our own "cloud computer with a browser": one long-lived headful Chromium in a container,
its DevTools (CDP) port fronted by a token-checked proxy, its profile dir on a persistent
volume so cookies / localStorage / IndexedDB survive restarts. The self-hosted equivalent
of a Browserbase persistent Context — a box you own and can shell into.

## Pieces

| file | role |
|---|---|
| `Dockerfile` | `node:22-slim` + Debian `chromium` + `xvfb` + the proxy |
| `entrypoint.sh` | start Xvfb → start Chromium (CDP on `127.0.0.1:9222`, profile at `/data/profile`) → wait for CDP → exec the proxy on `$PORT` |
| `proxy.mjs` | bearer-token gate in front of `9222`; rewrites the `/json/version` discovery URL to the public `wss://` host; splices the websocket through with `Host: 127.0.0.1:9222` (Chrome's DNS-rebind guard) |
| `demo-3tabs.mjs` | proof: one browser, three tabs, three unrelated tasks, concurrently |

Chrome's `9222` is **never** exposed. Only the proxy's `$PORT` is public, and it 401s
without `Authorization: Bearer $CDP_TOKEN`.

## Deployed instance (Railway)

- Project `cloud-browser` → service `browser`, `/data` volume, domain
  `https://browser-production-7175.up.railway.app`. A second, identically-built box
  (`cloud-browser-friend` project) is assigned to one specific user via
  `CLOUD_BROWSER_ASSIGNMENTS` (see `browserAssignments.js`).
- Vars: `CDP_TOKEN`, `PUBLIC_WS_ORIGIN=wss://…`, `PORT=9223`, `PROFILE_DIR=/data/profile`.
- Both boxes' Railway services are git-connected (repo `bro-inc/bro`, branch `main`,
  **root directory set to `cloud-browser`**) with `watchPatterns: ["cloud-browser/**"]`, so a
  push touching this directory auto-deploys both. That root-directory setting is load-bearing —
  without it, Railway's Railpack builder falls back to the repo root's own `package.json`
  (`"start": "node --env-file=.env agent.js"`) and crash-loops on a missing `.env`, which is
  a real outage that happened on both boxes for ~20 minutes on 2026-09-17. If a box ever
  needs a one-off manual deploy instead of a git push, `railway up` from this directory still
  works, but only once the service's root directory is confirmed set correctly — an `up`
  from here while root directory is unset uploads this folder as the build root directly,
  which is a different (also valid) shape but leaves the git-triggered path's config alone.

## Use it

From the agent (`tools.js` picks this path when both are set, ahead of Browserbase):

```
REMOTE_CDP_URL=https://browser-production-7175.up.railway.app
REMOTE_CDP_TOKEN=<CDP_TOKEN>
```

Standalone smoke test:

```
REMOTE_CDP_URL=https://browser-production-7175.up.railway.app \
REMOTE_CDP_TOKEN=<CDP_TOKEN> \
node cloud-browser/demo-3tabs.mjs
```

## Iterate locally

Same image, no cloud:

```
docker build -t cloud-browser cloud-browser/
docker run --rm -p 9223:9223 \
  -e CDP_TOKEN=dev -e PUBLIC_WS_ORIGIN=ws://localhost:9223 \
  -v cb-profile:/data/profile cloud-browser
# then: REMOTE_CDP_URL=http://localhost:9223 REMOTE_CDP_TOKEN=dev node cloud-browser/demo-3tabs.mjs
```

## Limits

One container = one Chromium = one shared context. Concurrent tasks are separate **tabs**,
not isolated sessions (shared cookie jar). Good for one person iterating; not multi-tenant
and not real fan-out. Headful Chrome idles around 300–500 MB and climbs per open tab — a
handful of concurrent tabs is the practical ceiling on a ~$5–10/mo budget. For isolated
parallel jobs, add per-task `Target.createBrowserContext` contexts (ephemeral, not
persisted) or run separate profile dirs as separate Chrome processes.
