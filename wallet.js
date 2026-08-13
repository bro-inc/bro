// Encrypted local credential/card store. The agent never sees a raw secret: it calls
// type_saved({ ref, field }) with a field NAME, and the executor (agent.js) resolves that
// against this store and types the real value directly — the value itself never becomes a
// string the model wrote or read, never appears in a log line or a request/response trace.
//
// At rest: one JSON file (data/wallet/wallet.enc.json, gitignored), encrypted whole with
// AES-256-GCM. The key is derived (scrypt) from WALLET_MASTER_KEY in .env — never hardcoded,
// never logged. Single local user for now (this is being built/tested locally, not deployed
// multi-tenant yet) — a per-user key derivation is a straightforward extension later if this
// ever needs to serve more than one person.
//
// Three namespaces, because they scope differently:
//   - `identities` — global, keyed by "type:identityValue" (e.g.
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
const WALLET_PATH = path.join(WALLET_DIR, "wallet.enc.json");
const SALT = "bro-wallet-v1"; // fixed salt: the file already requires the master key to read at all

function deriveKey(masterKey) {
  if (!masterKey) {
    throw new Error("WALLET_MASTER_KEY is not set — required to read/write the wallet. Set it in .env.");
  }
  return scryptSync(masterKey, SALT, 32);
}

// Card secrets are encrypted to the PHONE's public key (phone.js), not WALLET_MASTER_KEY —
// this is the actual zero-knowledge property, not just per-card isolation. RSA can't
// directly encrypt an arbitrary-length payload, so this is standard hybrid encryption: a
// random per-card AES-256-GCM key encrypts the real secret, and only that small AES key gets
// RSA-wrapped to the phone's public key. WALLET_MASTER_KEY (deriveKey above) still gates the
// outer wallet FILE — labels, brand/last4, which cards exist at all — but getting past that
// only ever reveals opaque ciphertext + a wrapped key here, never the card itself. Decrypting
// requires phoneUnlockAesKey, which always prompts live for the phone passphrase — a
// structurally separate secret the backend never holds on its own. Even someone with full
// WALLET_MASTER_KEY + filesystem access cannot produce a usable card without it.
async function encryptCardSecret(secret) {
  const publicKey = await getOrCreatePublicKey();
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

async function decryptCardSecret(encrypted) {
  const aesKey = await phoneUnlockAesKey(encrypted.wrappedKey);
  const decipher = createDecipheriv("aes-256-gcm", aesKey, Buffer.from(encrypted.iv, "base64"));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, "base64")), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8"));
}

function loadStore(masterKey = process.env.WALLET_MASTER_KEY) {
  if (!existsSync(WALLET_PATH)) return { identities: {}, siteLogins: {}, cards: {} };
  const key = deriveKey(masterKey);
  const raw = JSON.parse(readFileSync(WALLET_PATH, "utf8"));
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

function saveStore(store, masterKey = process.env.WALLET_MASTER_KEY) {
  mkdirSync(WALLET_DIR, { recursive: true });
  const key = deriveKey(masterKey);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(store), "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  writeFileSync(
    WALLET_PATH,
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

// --- identities (global, provider-scoped — see PROVIDERS above) ---

// "type:identityValue", e.g. "google_oauth:mundra.akshat1218@gmail.com" — keyed on the
// identity field alone (never the secret), so the same real-world account always resolves to
// the same row no matter which site it's being linked from.
function identityKey(type, values) {
  const provider = PROVIDERS[type];
  if (!provider) throw new Error(`Unknown provider type "${type}". Known: ${Object.keys(PROVIDERS).join(", ")}.`);
  return `${type}:${values[provider.identityFields[0]]}`;
}

export function getIdentity(key) {
  return loadStore().identities[key] || null;
}

// `values` must cover every identityField + secretField for this provider type (email_otp has
// no secretFields, so just the identity fields there). Returns the key so the caller can link
// it to a site and set it active for the task immediately.
export function saveIdentity(type, values) {
  const store = loadStore();
  const key = identityKey(type, values);
  store.identities[key] = { type, ...values, savedAt: new Date().toISOString() };
  saveStore(store);
  return key;
}

// All identities of one provider type, across every site they've ever been used at — this is
// what lets "add new Google" on a second site offer your existing Google identity instead of
// asking you to retype the password, the same way a wallet doesn't ask you to re-enter a card
// you already have just because a new merchant accepts it.
export function listIdentitiesByType(type) {
  return Object.entries(loadStore().identities)
    .filter(([, entry]) => entry.type === type)
    .map(([key, entry]) => ({ key, ...entry }));
}

export function deleteIdentity(key) {
  const store = loadStore();
  delete store.identities[key];
  saveStore(store);
}

// --- siteLogins (thin pointers, domain -> identity keys — no credential data here) ---

export function getSiteLogin(site) {
  return loadStore().siteLogins[site] || null;
}

// Records that `key` has been used at `site`. The first identity ever linked to a site
// becomes its default automatically; after that, default only changes if `makeDefault` is
// passed explicitly — picking a non-default option from the wallet once shouldn't silently
// redefine what "yes" means next time.
export function linkIdentityToSite(site, key, { makeDefault } = {}) {
  const store = loadStore();
  const existing = store.siteLogins[site] ?? { default: null, used: [] };
  const used = existing.used.includes(key) ? existing.used : [...existing.used, key];
  const shouldDefault = makeDefault ?? existing.default === null;
  store.siteLogins[site] = { default: shouldDefault ? key : existing.default, used };
  saveStore(store);
}

export function deleteSiteLogin(site) {
  const store = loadStore();
  delete store.siteLogins[site];
  saveStore(store);
}

// Display string for pickers/confirmations — logo + identity value, never the secret.
export function describeIdentity(entry) {
  const provider = PROVIDERS[entry.type];
  const idValue = entry[provider.identityFields[0]];
  return `${provider.logo} ${provider.label} — ${idValue}`;
}

// --- cards ---
// Card fields resolvable via type_saved once a card is active: card-number, expiry-month,
// expiry-year, cvv, name, zip. `brand`/`last4` are plaintext at the file level (derived once
// at save time, purely for display in the CLI picker — never treated as authoritative,
// re-derived from the real number if they ever disagree) — everything else
// (cardNumber/expiry/cvv/name/zip) lives only inside `encrypted`, see encryptCardSecret
// above. This split is deliberate: listCards() (the picker) never decrypts a single card's
// secret fields, only getCard(label) does, and only for the one label actually requested.

export function listCards() {
  return Object.entries(loadStore().cards).map(([label, c]) => ({
    label,
    brand: c.brand,
    last4: c.last4,
  }));
}

// Decrypts ONLY this card's inner ciphertext — call this after a card has actually been
// selected (e.g. from load_saved_card's picker), never speculatively for every saved card.
// Async now: decryptCardSecret goes through phone.js, which always prompts live for the
// phone passphrase — there's no synchronous path to a card's real value anymore.
//
// For a privacy-backed entry, "decrypting" only ever recovers the user's Privacy.com API key
// — the phone passphrase gate still applies, same as a manual card's secret fields — and that
// key is then used to mint a brand-new virtual card right here, on this call, every time.
// Nothing about a privacy-backed entry's real card number is ever stored, so there's nothing
// to decrypt for it beyond the API key itself; `spendLimitCents` (from resolveLoadSavedCard's
// page-derived expectedAmount, when the model has one, or the entry's own defaultSpendLimitCents
// otherwise) caps that one minted card.
export async function getCard(label, { spendLimitCents } = {}) {
  const entry = loadStore().cards[label];
  if (!entry) return null;
  if (entry.backing === "privacy") {
    const { apiKey } = await decryptCardSecret(entry.encrypted);
    const minted = await mintVirtualCard(apiKey, { spendLimitCents: spendLimitCents ?? entry.defaultSpendLimitCents });
    return { ...minted, name: entry.name, zip: entry.zip };
  }
  return decryptCardSecret(entry.encrypted);
}

export async function saveCard(label, { cardNumber, expiryMonth, expiryYear, cvv, name, zip }) {
  const store = loadStore();
  store.cards[label] = {
    backing: "manual",
    brand: detectBrand(cardNumber),
    last4: String(cardNumber).replace(/\D/g, "").slice(-4),
    encrypted: await encryptCardSecret({ cardNumber, expiryMonth, expiryYear, cvv, name, zip }),
    savedAt: new Date().toISOString(),
  };
  saveStore(store);
}

export function deleteCard(label) {
  const store = loadStore();
  delete store.cards[label];
  saveStore(store);
}

// --- Privacy.com-backed virtual cards ---
//
// A strictly stronger property than the manual-card path above: no real card number is ever
// stored, not even encrypted. What's stored is the user's own Privacy.com API key (their own
// account, their own linked bank/card, entirely outside this app — see
// https://www.privacy.com/pricing, API access starts at the $5/mo Plus plan, individual
// account, no business KYC) — phone-gated exactly like a manual card's secret fields, via the
// same encryptCardSecret/decryptCardSecret hybrid encryption. At USE time (not save time),
// getCard() calls Privacy.com's API to mint a brand-new single-use, spend-capped virtual card
// number, hands that back for the checkout, and never touches it again. Even a fully
// compromised backend that also somehow had the phone passphrase could only ever mint cards
// the issuer itself will cap and single-use-close — this is the "merchant-locked/spend-capped
// virtual card number, issuer-enforced not app-enforced" mitigation for the exact residual gap
// the manual-card path admits it can't close (see getCard's docstring, and the CARD_TTL_MS
// comment in agent.js): the moment-of-use exposure is now bounded by Privacy.com's own limit
// enforcement, not just by how long this process holds plaintext in memory.
//
// name/zip are stored alongside the (phone-encrypted) API key rather than re-asked every mint
// — Privacy.com's card-creation response has no cardholder-name/billing-zip fields (those
// aren't card-network data), so something has to supply them to the checkout form, and asking
// once at link time is the only sane place for that.
const PRIVACY_API_BASE = "https://api.privacy.com/v1";

// Fallback used when the model didn't (or couldn't yet) read an expected charge amount off the
// page for the load_saved_card call. Privacy.com's own agent-integration guidance is "set the
// limit close to the expected charge, smaller limits reduce exposure" — this is deliberately a
// LAST-RESORT default, not a targeted amount; resolveLoadSavedCard in agent.js should be
// passing a real page-derived amount whenever the model has one.
const DEFAULT_SPEND_LIMIT_CENTS = 5000; // $50

async function mintVirtualCard(apiKey, { spendLimitCents, type = "SINGLE_USE" } = {}) {
  const res = await fetch(`${PRIVACY_API_BASE}/cards`, {
    method: "POST",
    headers: { Authorization: `api-key ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      type,
      spend_limit: spendLimitCents ?? DEFAULT_SPEND_LIMIT_CENTS,
      spend_limit_duration: "TRANSACTION",
      memo: "browser-agent checkout",
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Privacy.com card creation failed (${res.status}): ${body || res.statusText}`);
  }
  const card = await res.json();
  return {
    cardNumber: card.pan,
    expiryMonth: String(card.exp_month).padStart(2, "0"),
    expiryYear: String(card.exp_year),
    cvv: card.cvv,
  };
}

export function listVirtualCardSources() {
  return Object.entries(loadStore().cards)
    .filter(([, c]) => c.backing === "privacy")
    .map(([label, c]) => ({ label, brand: "privacy-virtual", defaultSpendLimitCents: c.defaultSpendLimitCents }));
}

export async function saveVirtualCardSource(label, { apiKey, name, zip, defaultSpendLimitCents }) {
  const store = loadStore();
  store.cards[label] = {
    backing: "privacy",
    brand: "privacy-virtual",
    last4: null, // no real number exists until a card is actually minted, per checkout
    name,
    zip,
    defaultSpendLimitCents: defaultSpendLimitCents ?? DEFAULT_SPEND_LIMIT_CENTS,
    encrypted: await encryptCardSecret({ apiKey }),
    savedAt: new Date().toISOString(),
  };
  saveStore(store);
}

// --- card validation: same class of checks a password manager does at save time —
// typo-catching, NOT proof the card is real/active/funded. Only the actual payment
// processor at checkout can tell you that. ---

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
