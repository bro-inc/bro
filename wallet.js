// Encrypted local LOGIN store — cards moved off this file entirely (see the "Cards used to live
// here too" note further down, and CardVaultPlugin.kt on the Android side). The agent never sees a
// raw secret: it calls type_saved({ ref, field }) with a field NAME, and the executor (agent.js)
// resolves that against this store and types the real value directly — the value itself never
// becomes a string the model wrote or read, never appears in a log line or a request/response
// trace.
//
// At rest: one JSON file per user (data/wallet/<safe userId>.enc.json, gitignored), encrypted
// whole with AES-256-GCM. The key is derived (scrypt) from WALLET_MASTER_KEY *combined with the
// userId* — WALLET_MASTER_KEY alone was the whole story in the single-user version of this file;
// now it's still required (the same global pepper), but it's no longer sufficient on its own to
// read anyone's file without also knowing their exact userId, and critically, two different
// users' files are cryptographically independent of each other — there's no shared key that
// opens both. Every exported function below takes `userId` first, for exactly the same reason
// activeIdentity in agent.js is keyed by taskId: one person's wallet must never be reachable from
// another person's request, by construction, not by convention.
//
// Two namespaces now, because they scope differently:
//   - `identities` — keyed by "type:identityValue" (e.g.
//     "google_oauth:mundra.akshat1218@gmail.com"), NOT by domain. A Google account is a reusable
//     sign-in method used across many sites, not owned by any one of them, so it's stored once and
//     referenced everywhere — this is what un-defers the old per-account gap (two Google accounts
//     are just two identity rows now, not one slot fighting over accounts.google.com).
//   - `siteLogins` — keyed by domain (siteKeyFromUrl), just a thin pointer: which identities
//     have been used at this site before, and which one is the default. No credential data
//     lives here, only references into `identities`.
//
// PROVIDERS (below) is a small hardcoded table, not stored data — it's what lets the wallet
// show a real logo and ask the right one/two/three questions for "add new X" without ever
// having to visit the provider's actual page first. Two field lists per provider:
// `identityFields` (what's shown in the UI — email, username, phone) and `secretFields`
// (what actually gets typed into the real login form — password, or a username+password
// pair for SSO). `email_otp`/`phone_otp` have no secretFields at all: there's nothing to
// store, a fresh code is requested every time, which is also why they're structurally
// unresolvable by type_saved. Kept as two separate providers rather than one generic "otp"
// type specifically so the wallet always shows the identity labeled as what it actually is
// (an email vs. a phone number) instead of a vague "code" entry — a real UX complaint hit
// directly: a single combined-identifier login page ("Enter phone number or email") was
// being forced into `email_otp` even when the value was a phone number. `load_login`'s tool
// description now tells the model to offer both as separate picker rows on a page like that,
// rather than guessing one.
//
// `clickThrough: true` marks providers whose secretFields do NOT belong on the current page
// at all — "Continue with Google" is a button, not a form; its password field only exists on
// accounts.google.com, reached after a real click and page navigation. Without this flag, a
// real bug was hit directly: the model asked for the Google password, then just typed it into
// whatever field was nearest on the *original* site instead of ever clicking through — the
// confirmation message load_login returns branches on this flag specifically so that can't
// happen (see agent.js's resolveLoadLogin).
export const PROVIDERS = {
  password: { label: "Password", logo: "🔒", identityFields: ["username"], secretFields: ["password"] },
  google_oauth: { label: "Google", logo: "🔴", identityFields: ["email"], secretFields: ["password"], clickThrough: true },
  apple_oauth: { label: "Apple", logo: "⚪", identityFields: ["email"], secretFields: ["password"], clickThrough: true },
  github_oauth: { label: "GitHub", logo: "⚫", identityFields: ["email"], secretFields: ["password"], clickThrough: true },
  microsoft_oauth: { label: "Microsoft", logo: "🟦", identityFields: ["email"], secretFields: ["password"], clickThrough: true },
  sso: { label: "SSO", logo: "🏢", identityFields: ["email"], secretFields: ["username", "password"], clickThrough: true },
  email_otp: { label: "Email", logo: "✉️", identityFields: ["email"], secretFields: [] },
  phone_otp: { label: "Phone number", logo: "📱", identityFields: ["phone"], secretFields: [] },
};

import { randomBytes, createCipheriv, createDecipheriv, scryptSync } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";

const WALLET_DIR = path.join(process.cwd(), "data", "wallet");
const SALT = "bro-wallet-v1"; // fixed salt: the file already requires the master key + userId to read at all

// userId (e.g. "google:1234567890") isn't filesystem-safe as-is — this is ONLY for the filename;
// the raw userId string (colon and all) still goes into key derivation below, so sanitizing it
// for a path never weakens or collides the actual encryption key.
function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every wallet operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function walletPath(userId) {
  return path.join(WALLET_DIR, `${safeUserId(userId)}.enc.json`);
}

function deriveKey(masterKey, userId) {
  if (!masterKey) {
    throw new Error("WALLET_MASTER_KEY is not set — required to read/write the wallet. Set it in .env.");
  }
  // Combines the one global pepper with this specific user's id — see the top-of-file note.
  return scryptSync(`${masterKey}:${userId}`, SALT, 32);
}

function loadStore(userId, masterKey = process.env.WALLET_MASTER_KEY) {
  const filePath = walletPath(userId);
  if (!existsSync(filePath)) return { identities: {}, siteLogins: {}, cards: {} };
  const key = deriveKey(masterKey, userId);
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  const iv = Buffer.from(raw.iv, "base64");
  const authTag = Buffer.from(raw.authTag, "base64");
  const ciphertext = Buffer.from(raw.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const store = JSON.parse(plaintext.toString("utf8"));
  store.identities ??= {};
  store.siteLogins ??= {};
  store.cards ??= {};
  return store;
}

function saveStore(userId, store, masterKey = process.env.WALLET_MASTER_KEY) {
  mkdirSync(WALLET_DIR, { recursive: true });
  const key = deriveKey(masterKey, userId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(store), "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  writeFileSync(
    walletPath(userId),
    JSON.stringify({
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    }),
    { mode: 0o600 },
  );
}

// Normalizes e.g. "https://m.uber.com/login" -> "uber.com" so credentials are keyed on the
// registrable-ish domain, not a specific URL/subdomain.
export function siteKeyFromUrl(url) {
  try {
    return new URL(url).hostname.replace(/^www\.|^m\./, "");
  } catch {
    return String(url).toLowerCase();
  }
}

// --- identities (per-user, provider-scoped — see PROVIDERS above) ---

// "type:identityValue", e.g. "google_oauth:mundra.akshat1218@gmail.com" — keyed on the
// identity field alone (never the secret), so the same real-world account always resolves to
// the same row no matter which site it's being linked from.
function identityKey(type, values) {
  const provider = PROVIDERS[type];
  if (!provider) throw new Error(`Unknown provider type "${type}". Known: ${Object.keys(PROVIDERS).join(", ")}.`);
  return `${type}:${values[provider.identityFields[0]]}`;
}

export function getIdentity(userId, key) {
  return loadStore(userId).identities[key] || null;
}

// `values` must cover every identityField + secretField for this provider type (email_otp has
// no secretFields, so just the identity fields there). Returns the key so the caller can link
// it to a site and set it active for the task immediately.
export function saveIdentity(userId, type, values) {
  const store = loadStore(userId);
  const key = identityKey(type, values);
  store.identities[key] = { type, ...values, savedAt: new Date().toISOString() };
  saveStore(userId, store);
  return key;
}

// All identities of one provider type this user has, across every site they've ever used it at
// — this is what lets "add new Google" on a second site offer your existing Google identity
// instead of asking you to retype the password, the same way a wallet doesn't ask you to
// re-enter a card you already have just because a new merchant accepts it.
export function listIdentitiesByType(userId, type) {
  return Object.entries(loadStore(userId).identities)
    .filter(([, entry]) => entry.type === type)
    .map(([key, entry]) => ({ key, ...entry }));
}

export function deleteIdentity(userId, key) {
  const store = loadStore(userId);
  delete store.identities[key];
  saveStore(userId, store);
}

// --- siteLogins (thin pointers, domain -> identity keys — no credential data here) ---

export function getSiteLogin(userId, site) {
  return loadStore(userId).siteLogins[site] || null;
}

// Records that `key` has been used at `site`. The first identity ever linked to a site
// becomes its default automatically; after that, default only changes if `makeDefault` is
// passed explicitly — picking a non-default option from the wallet once shouldn't silently
// redefine what "yes" means next time.
export function linkIdentityToSite(userId, site, key, { makeDefault } = {}) {
  const store = loadStore(userId);
  const existing = store.siteLogins[site] ?? { default: null, used: [] };
  const used = existing.used.includes(key) ? existing.used : [...existing.used, key];
  const shouldDefault = makeDefault ?? existing.default === null;
  store.siteLogins[site] = { default: shouldDefault ? key : existing.default, used };
  saveStore(userId, store);
}

export function deleteSiteLogin(userId, site) {
  const store = loadStore(userId);
  delete store.siteLogins[site];
  saveStore(userId, store);
}

// Display string for pickers/confirmations — logo + identity value, never the secret.
export function describeIdentity(entry) {
  const provider = PROVIDERS[entry.type];
  const idValue = entry[provider.identityFields[0]];
  return `${provider.logo} ${provider.label} — ${idValue}`;
}

// Cards used to live here too (encrypted at rest, decrypted via phone.js's server-side passphrase
// gate) — moved fully on-device (CardVaultPlugin.kt) after reasoning through, directly with
// @Akshat, why that design didn't actually deliver what it claimed: decryption ran server-side
// using a passphrase the server itself received, so a compromised backend could capture one real
// passphrase during legitimate use and replay it offline forever. `cards` may still exist as a
// leftover key in an old wallet file (loadStore's `??= {}` below is purely inert backward-compat,
// nothing reads or writes it anymore) — nothing server-side stores, reads, or validates card data
// at all now; agent.js's pickOrAddCard talks to the phone directly via bridge.js.
