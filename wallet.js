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
// Two independent namespaces, because they scope differently:
//   - `sites` — keyed by domain (siteKeyFromUrl). A login is inherently one-per-site.
//   - `cards` — keyed by a label you choose ("personal-visa"). A card is a reusable payment
//     method used across many sites, not scoped to one — that's why load_saved_card() exists
//     as its own step instead of resolving a card off the current domain like a site login.
//
// `sites` entries also record how you sign into that site (`authMethod`, see
// saveSiteAuthMethod) — a routing hint, not a gate. "Continue with Google"/"Sign in with
// Apple"/whatever else a site's own buttons say is just clicked like any other UI element;
// if that flow lands on a password field (on the provider's own domain, not this site), it's
// a completely separate wallet entry, keyed and resolved the exact same way as any other
// site's login. No fixed provider list anywhere in this file. Per-account keying (e.g. two
// different Google accounts sharing the same accounts.google.com domain) is a known,
// deliberately deferred gap — every `sites` entry today assumes one login per domain.

import { randomBytes, createCipheriv, createDecipheriv, scryptSync } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";

const WALLET_DIR = path.join(process.cwd(), "data", "wallet");
const WALLET_PATH = path.join(WALLET_DIR, "wallet.enc.json");
const SALT = "bro-wallet-v1"; // fixed salt: the file already requires the master key to read at all

function deriveKey(masterKey) {
  if (!masterKey) {
    throw new Error("WALLET_MASTER_KEY is not set — required to read/write the wallet. Set it in .env.");
  }
  return scryptSync(masterKey, SALT, 32);
}

function loadStore(masterKey = process.env.WALLET_MASTER_KEY) {
  if (!existsSync(WALLET_PATH)) return { sites: {}, cards: {} };
  const key = deriveKey(masterKey);
  const raw = JSON.parse(readFileSync(WALLET_PATH, "utf8"));
  const iv = Buffer.from(raw.iv, "base64");
  const authTag = Buffer.from(raw.authTag, "base64");
  const ciphertext = Buffer.from(raw.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const store = JSON.parse(plaintext.toString("utf8"));
  store.sites ??= {};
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

// --- sites ---

export function getSite(site) {
  return loadStore().sites[site] || null;
}

export function saveSiteCredential(site, { username, password }) {
  const store = loadStore();
  store.sites[site] = { authMethod: "password", username, password, savedAt: new Date().toISOString() };
  saveStore(store);
}

// Saves just one field (username or password), merged into whatever's already saved for this
// site rather than overwriting the other field — needed for progressive-disclosure login
// forms (email first, password revealed only after that's submitted), where the two fields
// are asked for in two separate type_saved calls, not one.
export function saveSiteField(site, field, value) {
  const store = loadStore();
  const existing = store.sites[site]?.authMethod === "password" ? store.sites[site] : {};
  store.sites[site] = { ...existing, authMethod: "password", [field]: value, savedAt: new Date().toISOString() };
  saveStore(store);
}

// `authMethod` is a pure routing hint, not a gate — the literal button label the model read
// off this site's own sign-in page (e.g. "Continue with Google", "Sign in with Apple", or
// "password" for a plain email/password form). No fixed provider list: whatever string comes
// back from the ask_user dropdown gets stored as-is, and next time the model matches it
// against whatever's currently on the page itself rather than us validating/enumerating it.
// Clicking through an OAuth provider from here on is just normal browsing — if a password
// field shows up on whatever domain that flow lands on (the provider's own login page, not
// this site), it's resolved by that page's own domain via saveSiteField/getSite as usual, a
// completely separate wallet entry keyed on its own site.
export function saveSiteAuthMethod(site, authMethod) {
  const store = loadStore();
  store.sites[site] = { ...store.sites[site], authMethod, savedAt: new Date().toISOString() };
  saveStore(store);
}

export function deleteSite(site) {
  const store = loadStore();
  delete store.sites[site];
  saveStore(store);
}

export function listSites() {
  return Object.entries(loadStore().sites).map(([site, entry]) => ({
    site,
    authMethod: entry.authMethod,
    username: entry.username, // never the password
  }));
}

// --- cards ---
// Card fields resolvable via type_saved once a card is active: card-number, expiry-month,
// expiry-year, cvv, name, zip. `last4`/`brand` are derived once at save time purely for
// display in the CLI picker — never treated as authoritative (re-derived from the real
// number if they ever disagree).

export function listCards() {
  return Object.entries(loadStore().cards).map(([label, c]) => ({
    label,
    brand: c.brand,
    last4: c.cardNumber.slice(-4),
  }));
}

export function getCard(label) {
  return loadStore().cards[label] || null;
}

export function saveCard(label, { cardNumber, expiryMonth, expiryYear, cvv, name, zip }) {
  const store = loadStore();
  store.cards[label] = {
    cardNumber,
    expiryMonth,
    expiryYear,
    cvv,
    name,
    zip,
    brand: detectBrand(cardNumber),
    savedAt: new Date().toISOString(),
  };
  saveStore(store);
}

export function deleteCard(label) {
  const store = loadStore();
  delete store.cards[label];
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
