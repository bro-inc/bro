// Who's allowed to use this deployment right now. With ALLOWED_EMAILS set (comma-separated), only
// those Google accounts are active: everyone else is refused at sign-in, their existing sessions
// stop verifying (auth.js), and nothing runs on their behalf — no model calls, no browser, no
// resumed threads or heartbeats (agent.js / tools.js). Unset, everyone is active.
//
// userId is Google's opaque `sub`, and email is only known at sign-in (auth.js's
// verifyGoogleIdToken), so each sign-in records userId -> email here; an account with no record
// yet (signed in before this existed) reads as inactive until it signs in again. The shared dev
// account follows ALLOW_DEV_LOGIN instead.
import fs from "node:fs";
import path from "node:path";

const STORE_PATH = path.join(process.cwd(), "data", "user-emails.json");

function allowedEmails() {
  const raw = process.env.ALLOWED_EMAILS;
  if (!raw) return null;
  return new Set(raw.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
}

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
  } catch {
    return {};
  }
}

/** Called at every Google sign-in, before anything else checks access. */
export function rememberUserEmail(userId, email) {
  if (!userId || !email) return;
  const store = loadStore();
  if (store[userId] === email) return;
  store[userId] = email;
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

export function isEmailAllowed(email) {
  const allowed = allowedEmails();
  return !allowed || allowed.has(String(email || "").toLowerCase());
}

export function isUserActive(userId) {
  if (!allowedEmails()) return true;
  if (String(userId).startsWith("dev:")) return process.env.ALLOW_DEV_LOGIN === "1";
  return isEmailAllowed(loadStore()[userId]);
}
