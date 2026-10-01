// Google Sign-In verification + stateless session tokens — the thing that makes "multi-user"
// possible at all: everything else (wallet.js, phone.js, tools.js's Browserbase context,
// bridge.js's per-connection routing) keys off the userId this file hands back.
//
// Sessions are stateless (a signed token, not a server-side lookup table) — a session is just
// { userId, exp } base64'd + HMAC-signed with SESSION_SECRET. That means a session survives a
// server restart (no in-memory table to lose), and if this ever runs behind more than one
// process, any of them can verify a token with just the one shared secret, no shared session
// store needed.
import { OAuth2Client } from "google-auth-library";
import { createHmac, timingSafeEqual } from "node:crypto";
import { isUserActive } from "./access.js";

const GOOGLE_CLIENT_ID = process.env.GOOGLE_WEB_CLIENT_ID;
const client = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// Verifies a real Google-issued ID token — signature, audience, issuer, and expiry are all
// checked by the library against Google's own live public keys, not anything we assert
// ourselves. Returns `sub` (Google's permanent, stable user ID) prefixed so it can never
// collide with a future non-Google auth method sharing the same userId namespace — NOT email,
// since a Google account's email can change but `sub` never does, and everything downstream
// (wallet file path, phone keystore path, Browserbase context) is keyed on this string forever.
export async function verifyGoogleIdToken(idToken) {
  if (!client) throw new Error("GOOGLE_WEB_CLIENT_ID is not set — Google Sign-In cannot be verified without it.");
  const ticket = await client.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID });
  const payload = ticket.getPayload();
  if (!payload?.sub) throw new Error("Google ID token had no subject — cannot identify the user.");
  return { userId: `google:${payload.sub}`, email: payload.email, name: payload.name };
}

const SESSION_SECRET = process.env.SESSION_SECRET;
// A mobile app session, not a web one — long-lived on purpose so signing in once is enough,
// not something you'd want expiring while someone's mid-task on their phone.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function sign(body) {
  return createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
}

export function createSessionToken(userId) {
  if (!SESSION_SECRET) throw new Error("SESSION_SECRET is not set — required to issue session tokens.");
  const body = Buffer.from(JSON.stringify({ userId, exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  return `${body}.${sign(body)}`;
}

// Returns the userId if the token is validly signed, not expired, and the account is currently
// allowed in (access.js's ALLOWED_EMAILS), else null — never throws; every caller treats null as
// "not authenticated," not as an error to handle separately.
export function verifySessionToken(token) {
  if (!SESSION_SECRET || typeof token !== "string") return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;

  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  // Constant-time comparison — timingSafeEqual throws on a length mismatch rather than just
  // returning false, and a length mismatch alone tells an attacker nothing they couldn't already
  // infer from a wrong signature, so it's fine to just fail closed on it instead of throwing.
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const { userId, exp } = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!userId || Date.now() > exp) return null;
    return isUserActive(userId) ? userId : null;
  } catch {
    return null;
  }
}
