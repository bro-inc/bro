// Lets a specific person get routed to their OWN self-hosted cloud-browser box instead of the
// one shared REMOTE_CDP_URL/REMOTE_CDP_TOKEN every other user falls back to — see tools.js's
// resolvePage, whose own comment on REMOTE_CDP_URL is explicit that a single box is "fine for
// one user iterating, not a multi-tenant story": two people's threads sharing one container would
// share one real Chrome profile (cookies, logins, open tabs), which is exactly what this avoids
// for whoever's been given a dedicated box, while everyone else keeps using the shared one — same
// backend server throughout, just a different browser to attach to for that one person.
//
// Assigned by EMAIL (set once via CLOUD_BROWSER_ASSIGNMENTS, a JSON array of
// [{ email, url, token }]) because that's what the operator actually knows ahead of time — auth.js
// deliberately keys userId off Google's opaque, unguessable `sub`, not email, so there's no way to
// pre-assign a userId before that person has ever signed in once. server.js's /auth/google route
// is the one place email and userId are both known together (right after verifyGoogleIdToken);
// rememberAssignmentIfAny there resolves the email match ONCE and persists it against that userId,
// so resolveBrowserForUser (called from tools.js on every browser open, which only ever has
// userId) never needs email again.
import fs from "node:fs";
import path from "node:path";

const STORE_PATH = path.join(process.cwd(), "data", "cloud-browser-assignments.json");

function loadAssignmentsEnv() {
  if (!process.env.CLOUD_BROWSER_ASSIGNMENTS) return [];
  try {
    return JSON.parse(process.env.CLOUD_BROWSER_ASSIGNMENTS);
  } catch (e) {
    console.error("CLOUD_BROWSER_ASSIGNMENTS is set but isn't valid JSON:", e);
    return [];
  }
}

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveStore(store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

/** Called once at login (server.js's /auth/google) — if this email has a dedicated box assigned
 *  in CLOUD_BROWSER_ASSIGNMENTS, remembers { url, token } against this userId so
 *  resolveBrowserForUser can find it later without needing email again. A no-op for everyone
 *  else (most logins match nothing here and keep using the shared REMOTE_CDP_URL). */
export function rememberAssignmentIfAny(userId, email) {
  if (!email) return;
  const assignment = loadAssignmentsEnv().find((a) => a.email?.toLowerCase() === email.toLowerCase());
  if (!assignment?.url) return;
  const store = loadStore();
  const existing = store[userId];
  if (existing?.url === assignment.url && existing?.token === assignment.token) return; // already up to date
  store[userId] = { url: assignment.url, token: assignment.token ?? null };
  saveStore(store);
}

/** Called from tools.js's resolvePage — returns { url, token } for this user's own dedicated
 *  cloud-browser box, or null to fall back to the shared REMOTE_CDP_URL/REMOTE_CDP_TOKEN. */
export function resolveBrowserForUser(userId) {
  return loadStore()[userId] ?? null;
}
