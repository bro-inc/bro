#!/usr/bin/env bash
# boat.dev --setup-file: runs once, in the background, right after the sandbox is ready.
# Installs the token-checked CDP proxy (boat-browser/proxy.mjs) as a systemd service so it
# auto-starts on every resume (systemd services persist across stop/resume — confirmed via
# boat.dev docs) and self-registers its own public URL via `boat host self` (the sandbox's
# own boat CLI is pre-authenticated, so this needs no external orchestration step).
set -euo pipefail

mkdir -p "$HOME/boat-browser"

cat > "$HOME/boat-browser/proxy.mjs" <<'PROXYEOF'
// Token-checked front door for the boat.dev sandbox's Chrome DevTools (CDP) port. Same
// role as cloud-browser/proxy.mjs on Railway — see that file's header for the full design —
// with boat.dev-specific differences called out inline below (headless Chrome launch flags,
// CHROME_BIN/PROFILE_DIR defaults, and the "::" listen address).
//
// This heredoc is the actual file the systemd service below runs — boat.dev's --setup-file
// only uploads this one script, so it can't just reference the sibling boat-browser/proxy.mjs
// in the repo; keep the two in sync by hand (confirmed directly as a real gap once already:
// this heredoc silently drifted behind the standalone file, missing the live-view code below
// for as long as that went unnoticed).
//
// Chrome binds CDP to 127.0.0.1:9222 with no auth — anyone who reaches it can read every
// cookie and run arbitrary JS in your logged-in sessions. So 9222 is never exposed. This
// proxy listens on $PORT, checks a bearer token, and only then splices the connection
// through to localhost:9222.
//
// Two kinds of traffic:
//   1. HTTP discovery  — GET /json/version, /json/list. Playwright hits these first to learn
//      the browser's websocket URL. We rewrite that URL from ws://127.0.0.1:9222/... to the
//      public wss://<domain>/... so the follow-up connection comes back through here.
//   2. WebSocket        — the actual CDP stream. We open a raw TCP socket to 127.0.0.1:9222,
//      replay the handshake with Host: 127.0.0.1:9222 (Chrome rejects any other Host as a
//      DNS-rebind guard — confirmed live: boat.dev's `boat host` passes the public hostname
//      straight through, so exposing 9222 directly gets a 500 from Chrome, surfaced by
//      boat's proxy as a 502), and pipe bytes both ways.

import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

const UPSTREAM_HOST = "127.0.0.1";
const UPSTREAM_PORT = 9222;
const PORT = Number(process.env.PORT || 9223);
const TOKEN = process.env.CDP_TOKEN || "";
// e.g. wss://<subdomain>-9223.on.boat.dev  (no trailing slash, no path — from `boat host`)
const PUBLIC_WS_ORIGIN = (process.env.PUBLIC_WS_ORIGIN || "").replace(/\/+$/, "");

if (!TOKEN) {
  console.error("proxy: CDP_TOKEN is required, refusing to start without auth");
  process.exit(1);
}

// --- Lazy Chrome lifecycle ------------------------------------------------------------------
//
// Same reasoning as Railway's proxy: no Chrome process exists until the first real request
// needs one, and it's killed after a grace period once nothing is connected — boat.dev bills
// by wall-clock sandbox time, not Chrome's RAM, but this still keeps the sandbox itself
// eligible for boat's own idle auto-stop instead of looking perpetually busy.
const PROFILE_DIR = process.env.PROFILE_DIR || `${process.env.HOME || "/home/user"}/chrome-profile`;
const CHROME_BIN = process.env.CHROME_BIN || "google-chrome-stable";

let chromeChild = null;
let chromeReady = false;
let launching = null;

function clearProfileLocks() {
  for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    rmSync(`${PROFILE_DIR}/${f}`, { force: true });
  }
}

function pollCdpReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get({ host: UPSTREAM_HOST, port: UPSTREAM_PORT, path: "/json/version", timeout: 1000 }, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      });
      req.on("error", retry);
      req.on("timeout", () => { req.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() >= deadline) return reject(new Error("chrome did not come up in time"));
      if (chromeChild?.exitCode !== null && chromeChild?.exitCode !== undefined) {
        return reject(new Error("chrome exited before CDP came up"));
      }
      setTimeout(tick, 200);
    };
    tick();
  });
}

async function ensureChrome() {
  if (chromeChild && chromeReady) return;
  if (launching) return launching;
  launching = (async () => {
    clearProfileLocks();
    console.log("proxy: launching chrome (none currently running)");
    const child = spawn(CHROME_BIN, [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${UPSTREAM_PORT}`,
      // Chrome only needs to answer 127.0.0.1 here — the proxy is the only thing that ever
      // talks to it directly, so this stays loopback-only regardless of how the proxy itself
      // is exposed (the "::" bind at the bottom of this file is the part that had to change
      // for boat.dev's IPv6-routed networking).
      "--remote-debugging-address=127.0.0.1",
      "--remote-allow-origins=*",
      "--headless=new",
      "--no-first-run", "--no-default-browser-check",
      "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu",
      "--window-size=1280,1720",
      "about:blank",
    ], { stdio: "inherit" });
    chromeChild = child;
    chromeReady = false;
    child.on("exit", (code, signal) => {
      console.log(`proxy: chrome exited (code=${code} signal=${signal}) — will relaunch on next request`);
      if (chromeChild === child) { chromeChild = null; chromeReady = false; }
    });
    await pollCdpReady(30000);
    chromeReady = true;
    console.log("proxy: chrome CDP is up");
  })();
  try {
    await launching;
  } finally {
    launching = null;
  }
}

const IDLE_KILL_GRACE_MS = 30_000;
let openConnections = 0;
let idleKillTimer = null;

function onConnectionOpened() {
  openConnections++;
  if (idleKillTimer) { clearTimeout(idleKillTimer); idleKillTimer = null; }
}

function onConnectionClosed() {
  openConnections = Math.max(0, openConnections - 1);
  if (openConnections === 0 && chromeChild) {
    idleKillTimer = setTimeout(() => {
      idleKillTimer = null;
      if (openConnections === 0 && chromeChild) {
        console.log("proxy: no CDP clients connected — stopping chrome to free memory");
        chromeChild.kill("SIGTERM");
      }
    }, IDLE_KILL_GRACE_MS);
  }
}

function safeEq(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function authed(req) {
  const h = req.headers["authorization"] || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m && safeEq(m[1], TOKEN)) return true;
  try {
    const u = new URL(req.url, "http://x");
    const q = u.searchParams.get("token");
    if (q && safeEq(q, TOKEN)) return true;
  } catch {}
  return false;
}

function rewriteDiscovery(body) {
  if (!PUBLIC_WS_ORIGIN) return body;
  return body
    .replaceAll(`ws://${UPSTREAM_HOST}:${UPSTREAM_PORT}`, PUBLIC_WS_ORIGIN)
    .replaceAll(`ws://localhost:${UPSTREAM_PORT}`, PUBLIC_WS_ORIGIN);
}

// ---- Live view: Page.startScreencast over CDP, redrawn frame-by-frame in the browser ---------
//
// Chrome's own CDP has no hosted "watch this tab" page the way Browser Use Cloud's API does —
// so /view/<targetId> serves a tiny one here, and /screencast/<targetId> is the websocket that
// feeds it. The page opens that websocket itself and repaints an <img> on every frame; the app's
// browser-card iframe just embeds /view/<targetId> exactly like it would a Browser Use liveUrl.
const TARGET_ID_RE = /^[A-Za-z0-9]+$/;

function viewPageHtml(targetId) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>live view</title>
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
img{width:100%;height:100%;object-fit:contain;display:block}</style></head>
<body><img id="f" alt="">
<script>
(function () {
  var params = new URLSearchParams(location.search);
  var token = params.get("token") || "";
  var proto = location.protocol === "https:" ? "wss:" : "ws:";
  var ws = new WebSocket(proto + "//" + location.host + "/screencast/${targetId}?token=" + encodeURIComponent(token));
  var img = document.getElementById("f");
  ws.onmessage = function (ev) { img.src = "data:image/jpeg;base64," + ev.data; };
})();
</script>
</body></html>`;
}

// One CDP debugger websocket per viewer, bridged straight to Chrome's per-target endpoint
// (ws://127.0.0.1:9222/devtools/page/<targetId>) — no sessionId/Target.attachToTarget dance
// needed since that endpoint already scopes every command/event to the one target.
function bridgeScreencast(targetId, clientWs) {
  const chromeWs = new WebSocket(`ws://${UPSTREAM_HOST}:${UPSTREAM_PORT}/devtools/page/${targetId}`);
  let msgId = 0;
  const send = (method, params = {}) => chromeWs.send(JSON.stringify({ id: ++msgId, method, params }));

  chromeWs.on("open", () => {
    send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 1024, maxHeight: 768, everyNthFrame: 1 });
  });
  chromeWs.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.method !== "Page.screencastFrame") return;
    const { data, sessionId } = msg.params;
    if (clientWs.readyState === clientWs.OPEN) clientWs.send(data);
    send("Page.screencastFrameAck", { sessionId });
  });
  chromeWs.on("close", () => clientWs.close());
  chromeWs.on("error", () => clientWs.close());
  clientWs.on("close", () => chromeWs.close());
  clientWs.on("error", () => chromeWs.close());
}

const screencastWss = new WebSocketServer({ noServer: true });

const server = http.createServer(async (req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }
  if (!authed(req)) {
    res.writeHead(401, { "content-type": "text/plain" });
    return res.end("unauthorized");
  }
  const path = req.url.split("?")[0];
  if (path.startsWith("/view/")) {
    const targetId = path.slice("/view/".length);
    if (!TARGET_ID_RE.test(targetId)) {
      res.writeHead(400, { "content-type": "text/plain" });
      return res.end("bad target id");
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(viewPageHtml(targetId));
  }
  try {
    await ensureChrome();
  } catch (e) {
    res.writeHead(502, { "content-type": "text/plain" });
    return res.end(`chrome failed to start: ${e.message}`);
  }
  const upstream = http.request(
    { host: UPSTREAM_HOST, port: UPSTREAM_PORT, path, method: req.method,
      headers: { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` } },
    (up) => {
      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => {
        let body = Buffer.concat(chunks);
        const ct = up.headers["content-type"] || "";
        if (ct.includes("application/json")) {
          body = Buffer.from(rewriteDiscovery(body.toString("utf8")), "utf8");
        }
        const headers = { ...up.headers };
        delete headers["content-length"];
        res.writeHead(up.statusCode || 502, headers);
        res.end(body);
      });
    },
  );
  upstream.on("error", (e) => { res.writeHead(502); res.end(String(e)); });
  req.pipe(upstream);
});

server.on("upgrade", async (req, clientSocket, head) => {
  if (!authed(req)) {
    clientSocket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return clientSocket.destroy();
  }
  try {
    await ensureChrome();
  } catch (e) {
    clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    return clientSocket.destroy();
  }
  const path = req.url.split("?")[0];
  if (path.startsWith("/screencast/")) {
    const targetId = path.slice("/screencast/".length);
    if (!TARGET_ID_RE.test(targetId)) return clientSocket.destroy();
    return screencastWss.handleUpgrade(req, clientSocket, head, (ws) => {
      onConnectionOpened();
      let closed = false;
      ws.on("close", () => { if (closed) return; closed = true; onConnectionClosed(); });
      bridgeScreencast(targetId, ws);
    });
  }
  const upstream = net.connect(UPSTREAM_PORT, UPSTREAM_HOST, () => {
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: ${UPSTREAM_HOST}:${UPSTREAM_PORT}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      `Sec-WebSocket-Key: ${req.headers["sec-websocket-key"]}`,
      `Sec-WebSocket-Version: ${req.headers["sec-websocket-version"] || "13"}`,
    ];
    if (req.headers["sec-websocket-protocol"]) {
      lines.push(`Sec-WebSocket-Protocol: ${req.headers["sec-websocket-protocol"]}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  onConnectionOpened();
  let closed = false;
  const onClose = () => { if (closed) return; closed = true; onConnectionClosed(); };
  upstream.on("close", onClose);
  clientSocket.on("close", onClose);
  upstream.on("error", () => clientSocket.destroy());
  clientSocket.on("error", () => upstream.destroy());
});

// "::" (IPv6 wildcard, dual-stack on Linux by default) rather than the Railway version's
// implicit 0.0.0.0 — confirmed live: boat.dev's sandboxes are IPv6-routed internally, and
// `boat host` (a Caddy reverse proxy) can't reach a proxy bound to 0.0.0.0/127.0.0.1 only.
server.listen(PORT, "::", () => {
  console.log(`proxy: listening on :${PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT}` +
    (PUBLIC_WS_ORIGIN ? ` (public origin ${PUBLIC_WS_ORIGIN})` : " (PUBLIC_WS_ORIGIN unset — discovery URLs not rewritten)"));
});
PROXYEOF

# proxy.mjs now imports "ws" (the live-view screencast bridge) — install it right where node
# resolves bare specifiers from (package.json is just what npm needs to have a target directory;
# nothing here is ever published or run as a package).
echo '{"type":"module"}' > "$HOME/boat-browser/package.json"
(cd "$HOME/boat-browser" && npm install --omit=dev ws@^8.18.0 --silent)

# rekey.sh — gives THIS sandbox its own bearer token and public URL, (re)writes the cdp-proxy
# systemd unit with them, and restarts it. Run once below at setup, and again by the main server
# (boatSandbox.js, via `boat exec`) on every per-user fork of a template sandbox: a fork inherits
# the template's whole disk, token and unit included, so without a re-key every user's sandbox
# would share one token and point its discovery URLs at the template's host. Prints the result as
# one JSON line ({"url","token"}) for the caller to read back, and leaves info.txt for a human.
cat > "$HOME/boat-browser/rekey.sh" <<'REKEYEOF'
#!/usr/bin/env bash
set -euo pipefail
# A fresh token every run, never derived from anything guessable — same role as Railway's CDP_TOKEN.
CDP_TOKEN="$(openssl rand -hex 24)"
echo "$CDP_TOKEN" > "$HOME/boat-browser/cdp-token.txt"

# `boat host self` works from inside the sandbox (it's pre-authenticated as this sandbox) and
# tells us our own public subdomain. --public: boat.dev's own gate is skipped in favor of the
# proxy's bearer-token check, same trust model as the Railway deployment.
HOST_JSON="$(boat host self 9223 --public --json)"
PUBLIC_URL="$(echo "$HOST_JSON" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const l=d.trim().split("\n").filter(Boolean);console.log(JSON.parse(l[l.length-1]).url)})')"
PUBLIC_WS_ORIGIN="${PUBLIC_URL/https:/wss:}"

sudo tee /etc/systemd/system/cdp-proxy.service > /dev/null <<UNITEOF
[Unit]
Description=Token-checked CDP proxy for boat.dev sandbox
After=network.target

[Service]
Type=simple
User=$USER
Environment=CDP_TOKEN=$CDP_TOKEN
Environment=PUBLIC_WS_ORIGIN=$PUBLIC_WS_ORIGIN
Environment=PORT=9223
Environment=PROFILE_DIR=$HOME/chrome-profile
ExecStart=/usr/local/bin/node $HOME/boat-browser/proxy.mjs
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNITEOF

sudo systemctl daemon-reload
sudo systemctl enable cdp-proxy.service > /dev/null 2>&1
sudo systemctl stop cdp-proxy.service || true
# A fork's disk is a snapshot of a sandbox whose Chrome may have been running — its profile lock
# files would make this sandbox's Chrome think the profile is in use elsewhere and refuse it.
pkill -f -- "--user-data-dir=$HOME/chrome-profile" || true
rm -f "$HOME/chrome-profile"/Singleton*
sudo systemctl start cdp-proxy.service

cat > "$HOME/boat-browser/info.txt" <<INFOEOF
REMOTE_CDP_URL=$PUBLIC_URL
REMOTE_CDP_TOKEN=$CDP_TOKEN
INFOEOF
printf '{"url":"%s","token":"%s"}\n' "$PUBLIC_URL" "$CDP_TOKEN"
REKEYEOF
chmod +x "$HOME/boat-browser/rekey.sh"

"$HOME/boat-browser/rekey.sh"
echo "cdp-proxy installed and started — see ~/boat-browser/info.txt"
