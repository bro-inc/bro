// Small per-user settings store — right now just the one field (timezone), but shaped to grow
// rather than special-cased to it. Same per-user-JSON-file pattern as heartbeats.js/files.js/
// wallet.js/conversationHistoryStore.js.
//
// Timezone is set from a real device location fix (text/app.js, @capacitor/geolocation), reverse-
// mapped to an IANA zone via tz-lookup (offline, no API key, no network call — a bundled timezone
// boundary dataset) — not just read off the phone's own clock setting, by request: the point is
// knowing where the person actually is, which a location fix gives directly and a device timezone
// setting alone wouldn't (someone can be traveling with their phone still on home time, etc.).
// agent.js's formatNow falls back to the server's own local time whenever this hasn't been set
// yet (a user who's never granted location, or hasn't opened the app since this existed) — see
// getUserTimezone's own comment.
import fs from "node:fs";
import path from "node:path";

const SETTINGS_ROOT = path.join(process.cwd(), "data", "user-settings");
fs.mkdirSync(SETTINGS_ROOT, { recursive: true });

// Same sanitizer as heartbeats.js/files.js/wallet.js — userId isn't filesystem-safe as-is.
function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every settings-store operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function fileFor(userId) {
  return path.join(SETTINGS_ROOT, `${safeUserId(userId)}.json`);
}

function readSettings(userId) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(userId), "utf8"));
  } catch {
    return {};
  }
}

function writeSettings(userId, settings) {
  fs.writeFileSync(fileFor(userId), JSON.stringify({ userId, ...settings }, null, 2));
}

/** IANA zone name (e.g. "America/Los_Angeles"), or null if this user has never had a location fix
 *  reach the server yet — callers (agent.js's formatNow) fall back to the server's own local time
 *  in that case, same as before this existed. */
export function getUserTimezone(userId) {
  return readSettings(userId).timezone ?? null;
}

/** Called from server.js's /account/location — `timezone` is already resolved (tz-lookup ran
 *  there, not here; this module is pure storage). A no-op write if it's literally the same zone
 *  already on file, so a phone that pings this repeatedly (foreground refresh, etc.) doesn't
 *  churn the file for no reason. */
export function setUserTimezone(userId, timezone) {
  if (!timezone) return;
  const current = readSettings(userId);
  if (current.timezone === timezone) return;
  writeSettings(userId, { ...current, timezone });
}
