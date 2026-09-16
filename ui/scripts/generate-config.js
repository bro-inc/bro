// Runs as part of `npm run build` (see package.json) — writes text/config.js with the API base
// baked in, so ui/text/app.js's API_BASE never has to be hand-edited. Defaults to the deployed
// Railway backend (PRODUCTION_API_BASE below) — the right default for anyone building this app
// fresh (a new device, a friend building their own install): it works off any network, no local
// server.js needed. Set LOCAL_DEV=1 to get the old behavior instead — this Mac's current LAN IP
// baked in, for iterating against a locally-running server.js. "Baked in at build time" is the
// honest version of "the phone reads the Mac's IP" for that case: true runtime network discovery
// (the phone scanning the LAN live, via Bonjour/mDNS) needs a native plugin and an iOS Local
// Network permission prompt — real complexity for a local dev setup. This instead just means:
// every LOCAL_DEV build-and-install (npm run ios), whatever IP this Mac currently has on its LAN
// gets written into the app. If the Mac's IP changes later (different WiFi network, a DHCP lease
// renewal) without a rebuild, the app keeps trying the stale one — rebuilding is the fix.
import { networkInterfaces } from "node:os";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.join(__dirname, "..", "text", "config.js");
const PORT = process.env.UI_BRIDGE_PORT || 8787;
const PRODUCTION_API_BASE = "https://browser-agent-production-e748.up.railway.app";

// Private-LAN ranges only (RFC 1918) — a real WiFi/Ethernet address, never loopback, a Docker
// bridge, or a link-local (169.254.x.x, assigned when there's no DHCP response) fallback that
// would just as silently fail to connect as a hardcoded wrong IP would.
function isLanAddress(addr) {
  return /^10\./.test(addr) || /^192\.168\./.test(addr) || /^172\.(1[6-9]|2\d|3[01])\./.test(addr);
}

function findLanIp() {
  const interfaces = networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    for (const addr of addrs ?? []) {
      if (addr.family === "IPv4" && !addr.internal && isLanAddress(addr.address)) {
        candidates.push({ name, address: addr.address });
      }
    }
  }
  if (candidates.length === 0) {
    throw new Error(
      "No LAN IP address found on this Mac — are you connected to WiFi/Ethernet? " +
        "(Loopback/link-local addresses don't count; the phone needs a real network address to reach this Mac.)",
    );
  }
  // en0 is conventionally WiFi on macOS, which is what a phone on the same network actually
  // shares — prefer it if present, otherwise just take the first real candidate and say so.
  const preferred = candidates.find((c) => c.name === "en0") ?? candidates[0];
  if (candidates.length > 1) {
    console.log(
      `[generate-config] Multiple LAN addresses found (${candidates.map((c) => `${c.name}=${c.address}`).join(", ")}) — using ${preferred.name} (${preferred.address}). ` +
        `If your phone can't connect, your Mac's WiFi interface may not be en0 — edit ui/scripts/generate-config.js's preference or set API_BASE manually.`,
    );
  }
  return preferred.address;
}

// API_BASE always wins if set (points the build at anything — a different deployment, a
// teammate's tunnel, whatever). Otherwise: LOCAL_DEV=1 builds against this Mac's own LAN IP (the
// old default, for iterating against a locally-running server.js); anything else builds against
// the deployed production backend, which is what a plain `npm run ios`/`npm run android` now does.
const apiBase = process.env.API_BASE || (process.env.LOCAL_DEV ? `http://${findLanIp()}:${PORT}` : PRODUCTION_API_BASE);
writeFileSync(OUT_PATH, `// Generated at build time by scripts/generate-config.js — do not edit, do not commit.\nwindow.__BRO_API_BASE__ = ${JSON.stringify(apiBase)};\n`);
console.log(`[generate-config] text/config.js -> ${apiBase}`);
