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
//   - `identities` — keyed by "credentialDomain:identifierValue" (e.g.
//     "accounts.google.com:mundra.akshat1218@gmail.com"), NOT by the site that first linked to
//     it and NOT by any display title. A sign-in method (an OAuth account, an SSO/NetID) is
//     reusable across many sites, not owned by any one of them, so it's stored once keyed on
//     wherever it's actually verified and referenced everywhere — this is what makes two
//     different sites that redirect through the same IdP resolve to the same row, and what keeps
//     two different model-generated titles for the same real credential from ever forking into
//     two rows (see identityKey below).
//   - `siteLogins` — keyed by domain (siteKeyFromUrl), just a thin pointer: which identities
//     have been used at this site before, and which one is the default. No credential data
//     lives here, only references into `identities`.
//
// There used to be a hardcoded PROVIDERS table here — one entry per known sign-in method
// (google_oauth, sso, email_otp, ...) declaring its exact field list up front, so the wallet
// could show the right form without ever visiting the real page first. Deleted: it meant every
// new sign-in method (a new SSO IdP, a new OAuth provider) needed a dev to add a table entry
// before the agent could handle it at all. The model reads the page live instead, so identities
// are no longer typed by a fixed enum:
//
//   - There's always exactly one identifier field (email, username, phone, NetID — whatever the
//     page actually asks for first). It's never a secret; the model types it directly, in the
//     open, as soon as it's visible.
//   - Nothing is asked in advance about what comes after it. The model waits for an actual
//     secret-shaped field to render (password, one-time code, security answer) before treating
//     this as a save-worthy identity at all — see save_login/resolveSaveLogin in agent.js. A
//     one-time code is itself never saved even though it's secret-shaped (a fresh one is always
//     required) — same as the old email_otp/phone_otp having no secretFields, just decided live
//     now instead of by a fixed type.
//   - `clickThrough: true` still exists per-identity (asserted by the model per page, not looked
//     up from a table) — marks identities whose secret field(s) live on a DIFFERENT page reached
//     by clicking a button first (any OAuth-style or SSO redirect), not the current one. Same bug
//     this originally fixed still applies: without it, a click-through secret gets typed into the
//     wrong page's nearest field instead of the one it actually belongs to.
//
// No icon bucket for now — every identity shows the same generic lock icon in the wallet sheet.
// A closed icon-type set was tried and pulled back out deliberately: it's a UI-only concern, not
// worth the model having to classify every option into one of a handful of buckets before this
// is even proven out. Can come back later without touching the identity shape at all.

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

// --- identities (per-user, keyed on domain + identifier — see the note above) ---

// "domain:identifierValue", e.g. "accounts.google.com:mundra.akshat1218@gmail.com" — keyed on
// where the credential is actually collected/verified plus the one identifier value (never the
// secret), NOT on which site first linked to it and NOT on any freeform title the model came up
// with. This is what makes reuse work correctly: two different titles generated on two different
// occasions for the same real IdP+identifier ("SSO" vs. "University login") still collapse to
// the same row, the same way google_oauth used to regardless of display label.
function identityKey(domain, identifierValue) {
  return `${domain}:${identifierValue}`;
}

export function getIdentity(userId, key) {
  return loadStore(userId).identities[key] || null;
}

// `entry`: { domain, title, clickThrough, identifierField: {name, value}, secrets: {name: value,
// ...} }. `domain` is the page that actually collects/verifies the credential (the IdP for a
// click-through identity, the site itself otherwise) — see identityKey above for why that's the
// key, not the title. Returns the key so the caller can link it to a site and set it active for
// the task immediately. An entry may also carry `createdByAgent: true` — a login the agent
// registered itself via create_account (agent.js): identifierValue is an email the agent chose
// (often a "+tag" alias), the secrets were generated server-side, never human-entered. Shape is
// otherwise identical, so reuse/listing/type_saved treat it like any other saved login.
export function saveIdentity(userId, entry) {
  const store = loadStore(userId);
  const key = identityKey(entry.domain, entry.identifierField.value);
  store.identities[key] = { ...entry, savedAt: new Date().toISOString() };
  saveStore(userId, store);
  return key;
}

// Every identity this user has saved, across every site they've ever used one at — this is what
// lets "add new" on a second site offer an existing identity instead of asking to retype the
// password, the same way load_saved_card doesn't filter cards by merchant either. No bucketing
// by kind (no icon field to bucket on) — every saved identity is a candidate everywhere; the
// picker itself is what makes a wrong one a one-tap non-issue, not filtering it out up front.
export function listIdentities(userId) {
  return Object.entries(loadStore(userId).identities).map(([key, entry]) => ({ key, ...entry }));
}

// What agent.js's list_saved_logins tool actually returns to the model — never a secret, just
// enough to decide (and for load_login to later resolve unambiguously). Two things make an
// identity worth surfacing on a given site: `clickThrough` (an OAuth/SSO-style identity is
// portable by construction — see agent.js's note on why `global` collapsed into this same flag
// rather than being tracked separately) or having actually been used at THIS site before
// (`siteLogins[site].used`, which also covers a plain, non-portable username+password pair that
// only ever makes sense on the one site it was saved for). No matching logic beyond that — no
// title/type classification to decide whether a global identity actually applies to what a new
// site is offering; the model reads `title` itself and reasons about it directly.
export function listReusableIdentities(userId, site) {
  const store = loadStore(userId);
  const usedKeys = new Set(store.siteLogins[site]?.used ?? []);
  return Object.entries(store.identities)
    .filter(([key, entry]) => entry.clickThrough || usedKeys.has(key))
    .map(([key, entry]) => ({
      title: entry.title,
      id: entry.identifierField.value,
      clickThrough: !!entry.clickThrough,
      usedAtThisSite: usedKeys.has(key),
    }));
}

// Resolves what load_login(title, id) actually needs to activate — matched on exactly the pair
// list_saved_logins handed the model back, not on the wallet's own domain-keyed identity key
// (the model never sees that key at all). Returns every match, plural — callers decide what to
// do with more than one (agent.js errors back to the model rather than guessing, since a title
// collision between two genuinely different credentials is possible, if unlikely).
export function findIdentitiesByTitleAndId(userId, title, id) {
  return Object.entries(loadStore(userId).identities)
    .filter(([, entry]) => entry.title === title && entry.identifierField.value === id)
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
  return `${entry.title} — ${entry.identifierField.value}`;
}

// Cards used to live here too (encrypted at rest, decrypted via phone.js's server-side passphrase
// gate) — moved fully on-device (CardVaultPlugin.kt) after reasoning through, directly with
// @Akshat, why that design didn't actually deliver what it claimed: decryption ran server-side
// using a passphrase the server itself received, so a compromised backend could capture one real
// passphrase during legitimate use and replay it offline forever. `cards` may still exist as a
// leftover key in an old wallet file (loadStore's `??= {}` below is purely inert backward-compat,
// nothing reads or writes it anymore) — nothing server-side stores, reads, or validates card data
// at all now; agent.js's pickOrAddCard talks to the phone directly via bridge.js.
