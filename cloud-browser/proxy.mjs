// Token-checked front door for the container's Chrome DevTools (CDP) port.
//
// Chrome binds CDP to 127.0.0.1:9222 with no auth — anyone who reaches it can read every
// cookie and run arbitrary JS in your logged-in sessions. So 9222 is never exposed. This
// proxy listens on the public $PORT, checks a bearer token, and only then splices the
// connection through to localhost:9222.
//
// Two kinds of traffic:
//   1. HTTP discovery  — GET /json/version, /json/list. Playwright hits these first to learn
//      the browser's websocket URL. We rewrite that URL from ws://127.0.0.1:9222/... to the
//      public wss://<domain>/... so the follow-up connection comes back through here.
//   2. WebSocket        — the actual CDP stream. We open a raw TCP socket to 127.0.0.1:9222,
//      replay the handshake with Host: 127.0.0.1:9222 (Chrome rejects any other Host as a
//      DNS-rebind guard), and pipe bytes both ways.

import http from "node:http";
import net from "node:net";
import { timingSafeEqual } from "node:crypto";

const UPSTREAM_HOST = "127.0.0.1";
const UPSTREAM_PORT = 9222;
const PORT = Number(process.env.PORT || 9223);
const TOKEN = process.env.CDP_TOKEN || "";
// e.g. wss://cloud-browser-production.up.railway.app  (no trailing slash, no path)
const PUBLIC_WS_ORIGIN = (process.env.PUBLIC_WS_ORIGIN || "").replace(/\/+$/, "");

if (!TOKEN) {
  console.error("proxy: CDP_TOKEN is required, refusing to start without auth");
  process.exit(1);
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

const server = http.createServer((req, res) => {
  // Unauthenticated liveness endpoint for Railway's healthcheck.
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }
  if (!authed(req)) {
    res.writeHead(401, { "content-type": "text/plain" });
    return res.end("unauthorized");
  }
  const path = req.url.split("?")[0];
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

server.on("upgrade", (req, clientSocket, head) => {
  if (!authed(req)) {
    clientSocket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return clientSocket.destroy();
  }
  const path = req.url.split("?")[0];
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
  upstream.on("error", () => clientSocket.destroy());
  clientSocket.on("error", () => upstream.destroy());
});

server.listen(PORT, () => {
  console.log(`proxy: listening on :${PORT} -> ${UPSTREAM_HOST}:${UPSTREAM_PORT}` +
    (PUBLIC_WS_ORIGIN ? ` (public origin ${PUBLIC_WS_ORIGIN})` : " (PUBLIC_WS_ORIGIN unset — discovery URLs not rewritten)"));
});
