// Encrypted local credential/card store. The agent never sees a raw secret: it calls
// type_saved({ ref, field }) with a field NAME, and the executor (agent.js) resolves that
// against this store and types the real value directly — the value itself never becomes a
// string the model wrote or read, never appears in a log line or a request/response trace.
//
// At rest: one JSON file per user (data/wallet/<safe userId>.enc.json, gitignored), encrypted
// whole with AES-256-GCM. The key is derived (scrypt) from WALLET_MASTER_KEY *combined with the
// userId* — WALLET_MASTER_KEY alone was the whole story in the single-user version of this file;
// now it's still required (the same global pepper), but it's no longer sufficient on its own to
// read anyone's file without also knowing their exact userId, and critically, two different
// users' files are cryptographically independent of each other — there's no shared key that
// opens both. Every exported function below takes `userId` first, for exactly the same reason
// activeCard/activeIdentity in agent.js are keyed by taskId: one person's wallet must never be
// reachable from another person's request, by construction, not by convention.
//
// Three namespaces, because they scope differently (all now inside one user's store):
//   - `identities` — keyed by "type:identityValue" (e.g.
//     "google_oauth:mundra.akshat1218@gmail.com"), NOT by domain. Mirrors how `cards` already
//     work: a Google account is a reusable sign-in method used across many sites, not owned by
//     any one of them, so it's stored once and referenced everywhere — this is what un-defers
//     the old per-account gap (two Google accounts are just two identity rows now, not one
//     slot fighting over accounts.google.com).
//   - `siteLogins` — keyed by domain (siteKeyFromUrl), just a thin pointer: which identities
//     have been used at this site before, and which one is the default. No credential data
//     lives here, only references into `identities`.
//   - `cards` — keyed by a label you choose ("personal-visa"), unchanged from before.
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

import { randomBytes, createCipheriv, createDecipheriv, scryptSync, publicEncrypt, constants } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";
import { getOrCreatePublicKey, phoneUnlockAesKey } from "./phone.js";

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

// Card secrets are encrypted to the PHONE's public key (phone.js, also per-user now), not
// WALLET_MASTER_KEY — this is the actual zero-knowledge property, not just per-card isolation.
// RSA can't directly encrypt an arbitrary-length payload, so this is standard hybrid encryption:
// a random per-card AES-256-GCM key encrypts the real secret, and only that small AES key gets
// RSA-wrapped to the phone's public key. WALLET_MASTER_KEY+userId (deriveKey above) still gates
// the outer wallet FILE — labels, brand/last4, which cards exist at all — but getting past that
// only ever reveals opaque ciphertext + a wrapped key here, never the card itself. Decrypting
// requires phoneUnlockAesKey, which always prompts live for THIS user's own phone passphrase — a
// structurally separate secret the backend never holds on its own, and never shared across users.
async function encryptCardSecret(userId, secret) {
  const publicKey = await getOrCreatePublicKey(userId);
  const aesKey = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret), "utf8"), cipher.final()]);
  const wrappedKey = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey);
  return {
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    wrappedKey: wrappedKey.toString("base64"),
  };
}

async function decryptCardSecret(userId, encrypted) {
  const aesKey = await phoneUnlockAesKey(userId, encrypted.wrappedKey);
  const decipher = createDecipheriv("aes-256-gcm", aesKey, Buffer.from(encrypted.iv, "base64"));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, "base64")), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8"));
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

// --- cards (per-user) ---
// Card fields resolvable via type_saved once a card is active: card-number, expiry-month,
// expiry-year, cvv, name, zip. `brand`/`last4` are plaintext at the file level (derived once
// at save time, purely for display in the picker — never treated as authoritative, re-derived
// from the real number if they ever disagree) — everything else (cardNumber/expiry/cvv/name/
// zip) lives only inside `encrypted`, see encryptCardSecret above. This split is deliberate:
// listCards() (the picker) never decrypts a single card's secret fields, only getCard(userId,
// label) does, and only for the one label actually requested.

export function listCards(userId) {
  return Object.entries(loadStore(userId).cards).map(([label, c]) => ({
    label,
    brand: c.brand,
    last4: c.last4,
    expiryMonth: c.expiryMonth,
    expiryYear: c.expiryYear,
  }));
}

// Decrypts ONLY this card's inner ciphertext — call this after a card has actually been
// selected (e.g. from load_saved_card's picker), never speculatively for every saved card.
// Async: decryptCardSecret goes through phone.js, which always prompts live for this user's own
// phone passphrase — there's no synchronous path to a card's real value anymore.
export async function getCard(userId, label) {
  const entry = loadStore(userId).cards[label];
  return entry ? decryptCardSecret(userId, entry.encrypted) : null;
}

// expiryMonth/expiryYear are duplicated in plaintext alongside brand/last4 — unlike the number/
// CVV/zip, an expiry date is what any physical card already shows on its face, so gating it
// behind the phone unlock (like the rest of `encrypted`) would only cost the picker its
// "Expires 04/27" line for no real confidentiality gain.
export async function saveCard(userId, label, { cardNumber, expiryMonth, expiryYear, cvv, name, zip }) {
  const store = loadStore(userId);
  store.cards[label] = {
    brand: detectBrand(cardNumber),
    last4: String(cardNumber).replace(/\D/g, "").slice(-4),
    expiryMonth,
    expiryYear,
    encrypted: await encryptCardSecret(userId, { cardNumber, expiryMonth, expiryYear, cvv, name, zip }),
    savedAt: new Date().toISOString(),
  };
  saveStore(userId, store);
}

export function deleteCard(userId, label) {
  const store = loadStore(userId);
  delete store.cards[label];
  saveStore(userId, store);
}

// --- card validation: same class of checks a password manager does at save time —
// typo-catching, NOT proof the card is real/active/funded. Only the actual payment
// processor at checkout can tell you that. (Pure functions — no userId, no storage.) ---

export function luhnCheck(cardNumber) {
  const digits = String(cardNumber).replace(/\D/g, "");
  if (digits.length < 12 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

export function detectBrand(cardNumber) {
  const digits = String(cardNumber).replace(/\D/g, "");
  if (/^4/.test(digits)) return "visa";
  if (/^3[47]/.test(digits)) return "amex";
  if (/^5[1-5]/.test(digits) || /^222[1-9]|^22[3-9]\d|^2[3-6]\d{2}|^27[01]\d|^2720/.test(digits)) return "mastercard";
  if (/^6(?:011|5)/.test(digits)) return "discover";
  return "unknown";
}

export function validateExpiry(month, year) {
  const m = Number(month);
  const y = Number(year) < 100 ? 2000 + Number(year) : Number(year);
  if (!(m >= 1 && m <= 12)) return { ok: false, error: "Expiry month must be 1-12." };
  const now = new Date();
  const endOfMonth = new Date(y, m, 0); // last day of that month
  if (endOfMonth < new Date(now.getFullYear(), now.getMonth(), 1)) {
    return { ok: false, error: "That expiry date is already in the past." };
  }
  return { ok: true };
}

export function validateCvv(cvv, brand) {
  const digits = String(cvv).replace(/\D/g, "");
  const expectedLen = brand === "amex" ? 4 : 3;
  if (digits.length !== expectedLen || digits !== String(cvv)) {
    return { ok: false, error: `CVV should be ${expectedLen} digits for ${brand === "amex" ? "Amex" : "this card"}.` };
  }
  return { ok: true };
}

export function validateZip(zip) {
  if (!/^\d{5}(-\d{4})?$/.test(String(zip).trim())) {
    return { ok: false, error: "Zip should be 5 digits (or ZIP+4, e.g. 12345-6789)." };
  }
  return { ok: true };
}
