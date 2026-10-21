import OpenAI from "openai";
import { randomUUID, randomInt } from "node:crypto";
import readline from "node:readline";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage, typeSecret, typeText, currentUrl, fileUpload, runShell, drainRecentDownloads, syncCloudDownloads, clickRef, hasLiveBrowser, markTaskKilled, resolveScreenshot, getTaskTargetId, presetResumeTarget, peekUrl } from "./tools.js";
import { saveThreadState, deleteThreadState, loadAllThreadStates } from "./threadStateStore.js";
import { listFiles, stashChatPhoto, savePhotoAs, readThreadNote, writeThreadNote, deleteThreadNote, threadScratchDir, deleteThreadScratch } from "./files.js";
import { resolveShots, shotHandlesIn } from "./media.js";
import { webSearch } from "./search.js";
import { listHeartbeats, addHeartbeat, updateHeartbeat, deleteHeartbeat, onHeartbeatDue, ensurePulseSeeded } from "./heartbeats.js";
import { loadHistory, saveHistory, deleteHistory, listAllUserIds } from "./conversationHistoryStore.js";
import { getUserTimezone } from "./userSettings.js";
import { recordSpend, isOverBudget, claimOverHandling, budgetNoticePending, markBudgetNoticeGiven, budgetReopenPending, markBudgetReopenGiven } from "./budget.js";
import {
  readGlobalMemory,
  readSiteMemory,
  siteMemoryForUrl,
  ensureMemoryDir,
  normalizeDomain,
  GLOBAL_MEMORY_SOFT_CAP,
  SITE_MEMORY_SOFT_CAP,
  readPersona,
  writePersona,
  readGoals,
  describeGoals,
  addGoal,
  updateGoal,
  removeGoal,
  getOnboardingStage,
  setOnboardingStage,
} from "./memory.js";
import {
  siteKeyFromUrl,
  linkIdentityToSite,
  getIdentity,
  saveIdentity,
  describeIdentity,
  listReusableIdentities,
  findIdentitiesByTitleAndId,
} from "./wallet.js";
import { collectIdentity, pickCard, collectCard, saveCardOnDevice, sendToUser, browserView } from "./bridge.js";

// Card fields resolvable via type_saved once a card is active — see loadSavedCard/activeCard
// below. Kept as one map from field name -> which property of the active card it reads,
// rather than a tool per field, so the tool surface stays small as more field types show up.
const CARD_FIELDS = {
  "card-number": "cardNumber",
  "expiry-month": "expiryMonth",
  "expiry-year": "expiryYear",
  cvv: "cvv",
  name: "name",
  zip: "zip",
};

// Which card is "loaded" right now, per task — set by load_saved_card, consumed by
// type_saved's card-field branch. Cards aren't site-scoped (the same card is reused across
// checkouts everywhere), so this is deliberately a separate step from the identity lookup
// below, which is also global-per-user, not resolved automatically off the current domain.
// Keyed by taskId, same as activeIdentity below — taskId is already 1:1 with a single user's
// single running task (runTask mints a fresh one per call and it's never reused), so no
// separate userId key is needed on these maps themselves, only on the wallet.js/tools.js calls
// that populate and consume them.
//
// CARD_TTL_MS bounds how long the decrypted plaintext can sit in this process's memory after
// the phone unlocks it (CardVaultPlugin.kt's biometric-gated useCard) — a real gap otherwise: without
// this, activeCard only ever got cleared in runTask's `finally`, meaning a card unlocked early
// in a task stayed in memory for however long the REST of the task took, possibly many more
// turns/minutes, not just the few seconds actually needed to fill six fields. This doesn't
// eliminate the exposure (something has to hold the value locally to issue the CDP keystroke
// commands at all — that's unavoidable given this process is the one driving the cloud browser), it
// bounds it to a fixed, short worst case regardless of what else the task does afterward. A
// card form that legitimately needs fields filled in more than one type_saved call across
// screens still works fine within the window; past it, type_saved just errors same as "no card
// loaded" and the model calls load_saved_card again, re-prompting the phone — a deliberate
// fail-closed tradeoff, not a bug.
//
// This ONLY applies to a card that actually went through that phone-unlock decryption — a
// brand-new card just typed into the add-card form (collectCard) never did, so there's nothing
// to bound; see setPendingCard below. Hit directly: routing a freshly-collected, not-yet-saved
// card through this same TTL wiped it mid-verification purely because the wallet sheet + a few
// retry turns took longer than 60s, not because it sat around unused.
const CARD_TTL_MS = 60_000;
const activeCard = new Map();
const cardTimers = new Map();

function setActiveCard(taskId, entry) {
  activeCard.set(taskId, entry);
  clearTimeout(cardTimers.get(taskId));
  cardTimers.set(
    taskId,
    setTimeout(() => activeCard.delete(taskId), CARD_TTL_MS),
  );
}

// For a card that was just typed into the add-new-card form (collectCard) — never decrypted via
// the phone's private key, so CARD_TTL_MS's whole justification (bounding post-phone-unlock
// plaintext residency) doesn't apply to it. Hit directly: routing this through setActiveCard's
// timer wiped a card mid-verification (add_to_wallet errored "no card pending" ~40s after the
// sheet closed, purely because the same clock meant for *existing* cards started counting down
// from the moment collectCard resolved). This just lives for the task's natural duration —
// cleared in runTask's `finally` like everything else — until add_to_wallet actually saves it
// (or the task just moves on without ever calling it, on failure).
function setPendingCard(taskId, entry) {
  clearTimeout(cardTimers.get(taskId));
  cardTimers.delete(taskId);
  activeCard.set(taskId, entry);
}

function clearActiveCard(taskId) {
  clearTimeout(cardTimers.get(taskId));
  cardTimers.delete(taskId);
  activeCard.delete(taskId);
}

// Which sign-in identity is "loaded" right now, per task — set by either ask_user_login (a
// brand-new credential, gated through the phone) or load_login (an existing one, resolved
// silently server-side, no phone interaction at all) — consumed either way by type_saved's
// identity-field branch. Same shape as activeCard: identities are per-user wallet objects (see
// wallet.js); which tool set it just reflects whether this was a new credential or a reused one,
// not a difference type_saved itself needs to care about.
const activeIdentity = new Map();

// Resolves one { ref, field } pair. Real keystrokes are inherently sequential/per-element —
// there's no such thing as one trusted browser operation that types into 8 fields at once —
// so type_saved (below) just calls this once per pair in a loop; batching only collapses the
// *tool-call* round trip, not the underlying keystrokes.
//
// Pure resolve-and-type — never itself prompts a human, and never looks anything up by
// domain. Both identities and cards are per-user wallet objects; the only thing that scopes
// either one to "this site" is whichever ask_user_login/load_saved_card call the model already
// made. If nothing's loaded, this just errors and tells the model which tool to call first.
// Card number and CVV get the stronger, plaintext-free redaction path (tools.js's
// markCardValueSensitive/redactCardValues — a keyed HMAC, never the raw digits, held for
// redaction matching) — everything else (expiry, zip, name, sign-in credentials) stays on the
// plaintext-match path, which is fine for those.
const HASH_ONLY_CARD_FIELDS = new Set(["card-number", "cvv"]);

async function resolveOneSavedField(taskId, userId, { ref, field }) {
  const cardProp = CARD_FIELDS[field];
  if (cardProp) {
    const active = activeCard.get(taskId);
    if (!active) return { ref, field, ok: false, error: "No card loaded — call load_saved_card first." };
    const r = await typeSecret(taskId, userId, { ref, value: active.card[cardProp], hashOnly: HASH_ONLY_CARD_FIELDS.has(field) });
    return r.error ? { ref, field, ok: false, error: r.error } : { ref, field, ok: true };
  }

  const active = activeIdentity.get(taskId);
  if (!active) return { ref, field, ok: false, error: "No sign-in identity loaded — call list_saved_logins/load_login (reuse) or ask_user_login (new) first." };
  const value = active.identity[field];
  if (value == null) {
    return { ref, field, ok: false, error: `The loaded identity has no "${field}" field. It has: ${Object.keys(active.identity).join(", ")}.` };
  }
  const r = await typeSecret(taskId, userId, { ref, value });
  return r.error ? { ref, field, ok: false, error: r.error } : { ref, field, ok: true };
}

// One tool call for one field or many — a batch of one is just one. Runs each pair
// sequentially (real click+type per field) and always returns a per-field outcome instead of
// failing the whole call on the first miss, so the model can re-snapshot and retry only
// whichever fields actually failed (a stale ref, a validation popup that stole focus) rather
// than re-typing everything.
async function resolveTypeSaved(taskId, userId, { fields }) {
  const results = [];
  for (const pair of fields) {
    try {
      results.push(await resolveOneSavedField(taskId, userId, pair));
    } catch (e) {
      results.push({ ref: pair.ref, field: pair.field, ok: false, error: String(e.message ?? e) });
    }
  }
  return { result: results };
}

// The "pick an existing card, or add a new one, or back out of the add-new form to pick
// something else instead" loop — split out of resolveLoadSavedCard once a real UX gap was hit: the add-card form had
// no way back to the card list at all — if the new card didn't work, the only path forward was
// keep editing this one, even though an existing saved card might just work. collectCard's
// `cancelled` outcome (new — see bridge.js/app.js) is what lets someone back out of the form and
// land right back on the card list instead.
async function pickOrAddCard(taskId, userId) {
  while (true) {
    // No `cards` sent in — the phone reads its own list now (CardVaultPlugin.kt's listCards).
    // A pick already comes back with the real card attached: useCard's biometric-gated decrypt
    // happens as part of the SAME native tap, one round trip, not a separate unlock step after.
    // Called directly now, no wallet_notice wrapper — the main agent already said its one thing
    // about this when it called unlock_wallet (see waitForWalletGate); everything from here on is
    // silent, resolved purely by touch, until the whole flow actually finishes. See pendingItems'
    // own header comment for why a second, per-step announcement layer on top of that was wrong.
    const pick = await pickCard(userId, taskId);

    if (pick.cancelled) return { error: "User cancelled card selection — do not proceed with payment." };

    if (pick.addNew) {
      // Deliberately NOT saved yet — see add_to_wallet below. A card only earns a spot on-device
      // once it's actually been used successfully; until then it just sits in activeCard
      // (pendingAdd flags it as unverified) so type_saved can still fill it in. setPendingCard,
      // not setActiveCard — nothing was decrypted here (it was just typed into the add-card
      // form), so CARD_TTL_MS's short clock doesn't apply; it lives for the task's duration
      // until verified. No pre-fill on a retry any more — see ask_user_login's `last` flag
      // comment for the same simplification on the login side; a card retry just starts blank,
      // by request.
      const collected = await collectCard(userId, taskId);
      if (collected.cancelled) continue; // back to the card list, not stuck on this form
      setPendingCard(taskId, { label: collected.label, card: collected.card, pendingAdd: true });
      return {
        result: `Loaded new card ending ${String(collected.card.cardNumber).slice(-4)} (not yet saved). Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call, then attempt the real payment. If it works, call add_to_wallet({ kind: "card" }) to save it for next time. If it doesn't, there's nothing to call — tell the user what happened and call load_saved_card again to retry.`,
      };
    }

    // setActiveCard (not a raw .set) starts the CARD_TTL_MS clock right now — the plaintext
    // doesn't get to sit in memory for however long the rest of the task takes. pick.card is
    // already real, decrypted plaintext — CardVaultPlugin's useCard only ever resolves this
    // shape after a real biometric success; there's no separate decrypt step left to call here.
    setActiveCard(taskId, { label: pick.pick, card: pick.card });
    return {
      result: `Loaded card "${pick.pick}" (${pick.brand} ending ${pick.last4}). Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call.`,
    };
  }
}

// Always shows the picker, even with exactly one card saved or zero — so "add a new card" is
// always reachable and a wrong-guess tool call never forces a real choice out of the human.
// The picker itself lives entirely on-device now (pickCard/collectCard, bridge.js, backed by
// CardVaultPlugin.kt) — this is just the entry point into pickOrAddCard below.
async function resolveLoadSavedCard(taskId, userId) {
  return pickOrAddCard(taskId, userId);
}

// Builds ask_user_login's return message, branched on entry.clickThrough — this is the
// fix for a real bug hit directly: without this branch, the message just said "use type_saved
// to fill password/email" for a click-through identity, and the model typed the secret straight
// into the *current* site's own field instead of ever clicking through to where it actually
// belongs. `label` is the exact button text the model gave for this identity, if any (falls back
// to the identity's own title when reusing an identity for an option not offered on the current
// page's picker, an edge case).
function loginResultMessage(entry, label) {
  const fields = [...Object.keys(entry.secrets ?? {}), entry.identifierField.name].join(", ");
  const clickTarget = label ? `"${label}"` : entry.title;
  if (entry.clickThrough) {
    return (
      `Signing in as ${describeIdentity(entry)}. First click the ${clickTarget} button on the CURRENT page — ` +
      `do not type anything here. That navigates to ${entry.title}'s own sign-in page (a completely ` +
      `different domain). Only once you're actually there, and only for fields that exist on THAT page, use ` +
      `type_saved to fill: ${fields}. If that page shows an already-signed-in account instead of a login form, ` +
      `just click it — no typing needed at all.`
    );
  }
  return `Using ${describeIdentity(entry)}. Use type_saved to fill any of: ${fields} — only for fields on the current page.`;
}

// Turns a saved/collected identity into the flat { fieldName: value } map type_saved resolves
// fields against — the identifier and the secrets are one record in the wallet (see wallet.js)
// but type_saved just wants "give me the value for this field name" regardless of which bucket
// it came from.
function flattenIdentity(entry) {
  return { [entry.identifierField.name]: entry.identifierField.value, ...(entry.secrets ?? {}) };
}

// `load_login` used to mean a phone-sheet picker: confirm a saved default, pick among existing
// identities, or pick which provider to "add new" for. All of that was tap-based UI, and a
// screen-tap picker was never right for a pure multiple-choice decision on a device with no
// screen (see project.md's wearable framing) — voice is. That tool was deleted rather than left
// dead once reuse had no path back at all, and the model was left to read the page itself,
// asking `ask_user` out loud when there's more than one sign-in option.
//
// `load_login` is back now, but as the reuse mechanism itself, not a picker: see
// resolveListSavedLogins/resolveLoadLogin below. `ask_user_login` (this function) is the OTHER
// half — the one real step for a genuinely NEW credential: it's what actually opens the vault,
// and it's what actually saves the login (via add_to_wallet on success), which is
// what makes it reusable through load_login next time.
//
// This is also why `ask_user_login` takes `title`/`clickThrough` as plain args instead of pulling
// them from a prior tool call's state: there's no discovery call to pull them from — the model
// just says what it already knows about the page it's on.
//
// `idField` is `{name, value?}` — `value` is optional, not the whole object: present when the
// model already collected it earlier this flow (asked the human via plain `ask_user`, typed it
// directly onto the real page to get past an identifier-only screen — see the tool description),
// absent for the ordinary single-page case where nothing's been asked yet. When present, the
// vault form does NOT ask for it again — showing an already-known, already-typed value back to
// the human as one more thing to fill in would be pure friction — but it's still folded into the
// saved identity below, so it's there for reuse once that path exists ("so next time!" — the
// whole point of collecting it at all).
//
// `context` is what the main agent actually says out loud before this reaches the phone — see
// waitForWalletGate's `text` at the call site below. There's no "new vs. retry" distinction
// baked in anywhere any more (an earlier version of this had a `{retry: true}` flag threaded
// through three different functions just to pick between two hardcoded phrasings — deleted, by
// request, in favor of just trusting the model to say the right thing each time: starting a
// fresh sign-in gets "logging into Instagram," a retry after a real failure gets "that didn't
// work — wrong password — pulling it back up," same call, same param, model decides the wording).
//
// `last: true` pre-fills the form from whatever's currently active for this task (the fields
// from the attempt that just failed) instead of opening blank — the simple version of what used
// to be a bespoke pre-fill path inside report_credential_result (deleted along with it, see
// add_to_wallet below): one boolean, reusing the exact same `activeIdentity` state that's already
// sitting there from the last call, not a separate retry-only code path.
//
// `domain` for the wallet key (see wallet.js's identityKey) is wherever the model is standing
// right now — the page actually asking for the secret, i.e. the real credential-issuing domain.
// That's what makes the same identity reusable across every site that redirects through the same
// place, instead of one fresh row per site (once reuse actually reads this again). It's also
// used as the `site` linked in siteLogins, which is an approximation for a click-through login —
// the original site (e.g. cse.uw.edu) and the credential domain (e.g. weblogin.washington.edu)
// can differ, and there's currently no discovery call to have captured the original one. Fine to
// leave as-is until the reuse path is rebuilt, at which point it'll need the model to say what
// page a login flow actually started on.
async function resolveAskUserLogin(taskId, userId, { title, clickThrough, idField, secretFields = [], last = false }) {
  const domain = siteKeyFromUrl(await currentUrl(taskId, userId));
  const site = domain;
  const idAlreadyKnown = idField?.value != null;
  const previousValues = last ? activeIdentity.get(taskId)?.identity : undefined;
  const collected = await collectIdentity(userId, {
    label: title,
    identityFields: idAlreadyKnown ? [] : [idField.name],
    secretFields,
    previousValues,
  }, taskId);
  // The person tapped Cancel/outside the sheet — same shape pickCard's own cancel already used.
  // Nothing was collected, nothing to save; hand the thread back a real result instead of a
  // fabricated "collected" one (or, previously, a silent crash on undefined field lookups below).
  if (collected.cancelled) {
    return { result: `They declined to sign in to ${title} right now — no credentials given. Don't retry ask_user_login for this same login unless they bring it up again; ask what they'd like to do instead (skip this step, try something else, or they may not actually have an account here).` };
  }
  const values = collected.values;
  // Deliberately NOT saved yet — see add_to_wallet below. A freshly-added identity only earns a
  // spot in the wallet (and a site link) once it's actually signed in successfully; until then
  // `key` is null and pendingAdd carries what add_to_wallet needs to persist it.
  const secrets = Object.fromEntries(secretFields.map((f) => [f, values[f]]));
  const identifierField = { name: idField.name, value: idAlreadyKnown ? idField.value : values[idField.name] };
  const entry = { title, clickThrough, domain, identifierField, secrets };
  activeIdentity.set(taskId, {
    key: null,
    entry,
    identity: flattenIdentity(entry),
    pendingAdd: { site, domain, title },
  });
  return { result: `Collected new ${title} login (not yet saved). ${loginResultMessage(entry, title)} Once you know whether sign-in actually succeeded: if it worked, call add_to_wallet({ kind: "login" }) to save it for next time. If it didn't, there's nothing to call — just tell the user what went wrong and call ask_user_login again (pass \`last: true\` to pre-fill what was just entered) to retry.` };
}

// --- account creation ------------------------------------------------------------------------
// The third sign-in path, next to load_login (reuse) and ask_user_login (a human-held credential
// typed on the phone): for a site the person has no account on and won't set one up by hand, the
// agent makes one they own. The model never invents or sees a password: it reads the site's RULES off
// the page (length, which character classes are required, which symbols are legal — none of that
// is sensitive) and passes them as a spec; genSecret makes the value and hands it straight to
// the same activeIdentity slot ask_user_login fills, so type_saved types it identically.
const SECRET_CLASS_CHARS = {
  lower: "abcdefghijklmnopqrstuvwxyz",
  upper: "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  digit: "0123456789",
};
const DEFAULT_SECRET_SYMBOLS = "!@#$%^&*";

function pickChar(chars) {
  return chars[randomInt(chars.length)];
}

// spec: { minLength?, maxLength?, classes?: subset of lower/upper/digit/symbol, allowedSymbols? }.
// Defaults: 12–16 chars, all four classes required, symbols drawn from DEFAULT_SECRET_SYMBOLS.
// Guarantees at least one character of every required class, aims near the low end of the length
// range so the value is never length-borderline, and shuffles so the guaranteed picks aren't in
// predictable positions. Uses crypto randomInt throughout — this is a real credential.
function genSecret({ minLength, maxLength, classes, allowedSymbols } = {}) {
  const required = classes?.length ? classes : ["lower", "upper", "digit", "symbol"];
  const symbols = (allowedSymbols || DEFAULT_SECRET_SYMBOLS).split("");
  const charsFor = (c) => (c === "symbol" ? symbols : (SECRET_CLASS_CHARS[c] ?? "").split(""));
  const pool = required.flatMap(charsFor);
  if (!pool.length) throw new Error(`no usable character classes in [${required.join(", ")}]`);

  const hi = maxLength ?? 16;
  let lo = minLength ?? Math.min(hi, 12);
  if (lo > hi) lo = hi;
  const span = Math.min(hi - lo, 4);
  const len = lo + (span > 0 ? randomInt(span + 1) : 0);

  const chars = required.map((c) => pickChar(charsFor(c)));
  while (chars.length < len) chars.push(pickChar(pool));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

// Not gated behind unlock_wallet (unlike ask_user_login): nothing is collected from the phone and
// no existing secret is touched — the only wallet write is the ordinary add_to_wallet({kind:
// "login"}) once sign-up actually works, exactly like a first-time ask_user_login. `providedSecrets`
// carries a value the person had to answer (a security question) — the model asks via ask_user
// first and passes it here so it's typed trusted and saved with the rest, never left sitting in a
// snapshot. On a rejected secret the model just calls this again with an adjusted spec and the
// same idField — it relays the site's rule TEXT, never a value, and a fresh call just overwrites
// the slot, so there's no retry state to thread through.
async function resolveCreateAccount(taskId, userId, { title, idField, generateSecrets = [], providedSecrets = {} }) {
  if (!title || !idField?.name || !idField?.value) {
    return { error: "create_account needs `title` and idField: {name, value} — the identifier field and the exact email/username to register. Ask the person via ask_user if you don't know their address." };
  }
  const domain = siteKeyFromUrl(await currentUrl(taskId, userId));
  let generated;
  try {
    generated = Object.fromEntries(generateSecrets.map((s) => [s.name, genSecret(s)]));
  } catch (e) {
    return { error: `Couldn't generate a secret from that spec: ${e.message}. Adjust classes/allowedSymbols and call again.` };
  }
  const entry = {
    title,
    clickThrough: false,
    createdByAgent: true,
    domain,
    identifierField: { name: idField.name, value: idField.value },
    secrets: { ...generated, ...providedSecrets },
  };
  const identity = flattenIdentity(entry);
  activeIdentity.set(taskId, { key: null, entry, identity, pendingAdd: { site: domain, domain, title } });
  return {
    result:
      `New ${title} account staged for ${idField.value} (nothing saved yet). Use type_saved to fill any of: ` +
      `${Object.keys(identity).join(", ")} — only fields on the current page. A confirm/verify/re-enter field takes ` +
      `the SAME value: type_saved it with the same field name, there is no separate secret for it. Fill the rest of the sign-up form in ` +
      `the open, accept the terms, and submit. If it needs email verification, open that inbox in the browser, read ` +
      `the code or link, and finish. Once the account actually exists: call add_to_wallet({ kind: "login" }) to save ` +
      `it, then tell the person you made it. If the site rejects a generated secret, call create_account again with ` +
      `an adjusted spec (tighter maxLength, fewer classes, narrower allowedSymbols) and the same idField.`,
  };
}

// `load_login` is back — but its job changed from what it used to be. The old one was a
// tap-through picker (site default, existing-identity list, "add new"), deleted along with the
// whole reuse feature. This one is the reuse feature: silent, no phone interaction at all,
// because reusing a credential that already went through ask_user_login once isn't a new trust
// decision — it's exactly the same trust level `WALLET_MASTER_KEY` already implies for
// everything else in the wallet file. The model decides on its own (see list_saved_logins below)
// whether to ask the human out loud first or just call this directly — either way, once it
// decides, this resolves and activates the identity with no announcement, no gate, no phone
// sheet.
async function resolveListSavedLogins(taskId, userId) {
  const site = siteKeyFromUrl(await currentUrl(taskId, userId));
  const identities = listReusableIdentities(userId, site);
  if (!identities.length) {
    return { result: "Nothing saved is reusable here — no global (click-through) identities, and nothing's been used at this site before. This is a brand-new login — use ask_user_login." };
  }
  return { result: identities };
}

// Matched on exactly the {title, id} list_saved_logins handed back — the model never sees the
// wallet's own domain-keyed identity key. Ambiguous or missing matches error back to the model
// rather than guessing (a title collision between two real, different credentials is possible,
// even if unlikely) — see wallet.js's findIdentitiesByTitleAndId.
async function resolveLoadLogin(taskId, userId, { title, id }) {
  const matches = findIdentitiesByTitleAndId(userId, title, id);
  if (matches.length === 0) {
    return { error: `No saved login matches title "${title}" and id "${id}" — call list_saved_logins again rather than guessing at the exact values.` };
  }
  if (matches.length > 1) {
    return {
      error:
        `Ambiguous — ${matches.length} saved logins match title "${title}" and id "${id}" (different ` +
        `credential domains: ${matches.map((m) => m.domain).join(", ")}). Treat this as a new login via ` +
        `ask_user_login instead of guessing which one.`,
    };
  }
  const [entry] = matches;
  const site = siteKeyFromUrl(await currentUrl(taskId, userId));
  linkIdentityToSite(userId, site, entry.key);
  activeIdentity.set(taskId, { key: entry.key, entry, identity: flattenIdentity(entry) });
  return { result: loginResultMessage(entry, entry.title) };
}

// Now how "which sign-in option do you want" gets asked when nothing reusable applies (see
// list_saved_logins/load_login above for when something does) — a page with more than one option
// is just another question for this. Otherwise: quantities, dates, which linked account, one-time codes (never
// an ask_user_login secretField — a fresh code every time is structurally only ever answerable here,
// never via type_saved). No longer goes straight to the client at all — see the voice-queue section below
// (waitForVoiceResolution): this parks the request, the MAIN agent decides when it's actually
// legal to voice it and folds it naturally into its own reply, and resolves it via its own
// `tell_thread` tool once it judges the conversation settled it. The resolution comes back as
// whatever natural-language message the main agent decided to relay — not a rigid per-question
// answer array — because the sub-agent reading it is itself an LLM perfectly capable of parsing
// free text against the questions it just asked; forcing a fixed array here would just be
// re-imposing the same rigid structure this whole redesign was about removing.
// interpretReply is how a paused thread's ask_user wait comes back: either a real reply (a string
// — keep running, feed it back as this turn's tool result) or a kill signal (the { __finish: true }
// shape kill_thread sends) — stop the loop right here. Before this existed, ask_user just handed it
// back as if it were literal answer text — confirmed directly as a real gap: killing a task
// blocked on it did nothing but silently corrupt its next turn, not actually stop it.
function interpretReply(reply, fallbackSummary) {
  if (reply && typeof reply === "object" && reply.__finish) return { __done: true, summary: fallbackSummary ?? "" };
  return { result: typeof reply === "string" ? reply : String(reply ?? "") };
}

async function resolveAskUser(taskId, userId, { questions = [] } = {}) {
  const raw = questions.map((q) => (typeof q === "string" ? q : q.text));
  const spoken = raw.join(" Also, ");
  const shots = resolveShots(taskId, shotHandlesIn(spoken)); // [HANDLE] tokens -> {handle: "/shot/id"}
  const message = await waitForVoiceResolution(userId, taskId, "ask_user", spoken, shots);
  return interpretReply(message, "(cancelled)");
}

// tell_user: a non-blocking text from a thread to the person — "NVIDIA's in, applying to the rest,"
// a watched item back in stock, one leg of a long job done. Unlike ask_user it parks NO promise:
// this returns immediately, the thread keeps working, and its task never ends on it. The pending
// item it drops carries needsResolution: false — there's nothing to answer, so the client never
// holds an answer window for it, the main agent never calls tell_thread on it, and it's spliced
// out the moment the main agent actually voices it once (see the fyi branch in mainAgentTurn's
// post-turn bookkeeping). kind "fyi" is otherwise carried through the same pendingItems machinery
// (describePendingItems / maybeSurfaceNow / offeredItem) as everything else.
// tell_user and ask_user are the ONLY two ways a thread's words reach the person — a thread is
// never user-facing on its own; a bare reply with no tool call is discarded (see runTask).
function resolveTellUser(taskId, userId, { update } = {}) {
  const text = String(update ?? "").trim();
  if (!text) return { error: "update text is required." };
  // Bracketed tokens are plain [name] now, so `wanted` also picks up ordinary bracketed text —
  // resolveShots keeps only real saved handles. Only nudge when NOTHING resolved but the text does
  // have brackets: likely "you wrote [blush-dress] but never screenshotted it."
  const wanted = shotHandlesIn(text);
  const shots = resolveShots(taskId, wanted);
  const noneResolved = wanted.length > 0 && Object.keys(shots).length === 0;
  enqueueVoiceItem(userId, { taskId, kind: "fyi", text, shots, needsResolution: false, resolve: () => {} });
  return {
    status: "queued",
    note: "Handed to the main agent to relay (keeping your [name] tokens) — doesn't block, doesn't end your task, keep working.",
    ...(noneResolved ? { warning: `none of your [${wanted.join("], [")}] tokens match a saved screenshot — if any were meant to be pics, call screenshot with that exact name first.` } : {}),
  };
}


// --- file workspace: list / upload / shell (see files.js + tools.js). ---
// The three model-facing halves of the "apply to jobs" capability. list_files is also the
// discovery entry point — nothing about the workspace is in the system prompt beyond one
// sentence, so a file task starts by calling this to see what's already saved.
async function resolveListFiles(taskId, userId) {
  // On the Browser Use Cloud path a click-triggered download sits on their pod until we pull it
  // — do that now so a turn that clicked "Download" then called list_files actually sees it.
  // No-op off that path (the local browser's saveAs already ran). Best-effort.
  try { await syncCloudDownloads(taskId, userId); } catch { /* downloads are incidental */ }
  const files = listFiles(userId);
  // Fold in whatever downloaded during this task so a turn that just clicked "Download" sees
  // the filename immediately, without diffing the listing itself.
  const justDownloaded = drainRecentDownloads(taskId);
  return {
    files,
    ...(justDownloaded.length ? { just_downloaded_this_task: justDownloaded } : {}),
    ...(files.length ? {} : { note: "Workspace is empty. Browser downloads land here automatically; shell can write files here too." }),
  };
}

// Persists a freshly-collected (not-yet-saved) login or card once it's actually confirmed to
// have worked on the real page — earning a spot in the wallet by working, not just by being
// typed once. Only applies to something ask_user_login/load_saved_card's "add new" branch just
// collected THIS task (marked by `pendingAdd` on the active entry) — reusing an already-saved
// identity/card never needs this, only first-time use does.
//
// This USED to also be the failure path (report_credential_result, `success`/`reason` args,
// a whole bespoke retry flow with its own pre-fill logic and its own wallet_pending variant) —
// deleted, by request, in favor of the much simpler observation that failure doesn't need a
// dedicated tool at all: nothing has to be "reported." If it didn't work, the model just doesn't
// call this — it tells the user what happened and calls ask_user_login/load_saved_card again,
// the exact same tools, the exact same gate, no special-casing anywhere. `last: true` on
// ask_user_login covers what the old retry pre-fill used to (see its own comment). Success stays
// exactly what it was: instant, ungated — nothing to announce, it already worked.
async function resolveAddToWallet(taskId, userId, { kind }) {
  if (kind === "login") {
    const active = activeIdentity.get(taskId);
    const pending = active?.pendingAdd;
    if (!pending) return { error: "No newly-added login is pending — add_to_wallet only applies right after ask_user_login or create_account." };
    const key = saveIdentity(userId, active.entry);
    linkIdentityToSite(userId, pending.site, key);
    const saved = getIdentity(userId, key);
    activeIdentity.set(taskId, { key, entry: saved, identity: flattenIdentity(saved) });
    return { result: "Saved — this login is now in the wallet for next time." };
  }

  if (kind === "card") {
    const active = activeCard.get(taskId);
    if (!active?.pendingAdd) return { error: 'No newly-added card is pending — add_to_wallet only applies right after load_saved_card\'s "add new" branch.' };
    // Best-effort, timed — see saveCardOnDevice's own comment for why a timeout here is NOT
    // treated as a failure: the payment already went through either way, this is purely
    // "remember it for next time," not something worth blocking or retrying the actual task on.
    const saved = await saveCardOnDevice(userId, { label: active.label, card: active.card }, taskId);
    setActiveCard(taskId, { label: active.label, card: active.card });
    return {
      result: saved?.timedOut
        ? "Payment succeeded. Saving this card on the phone for next time didn't finish in time, though — not a problem for this task, just means it might need to be added again next time."
        : "Saved — this card is on the phone for next time.",
    };
  }

  return { error: `Unknown kind "${kind}" — expected "login" or "card".` };
}

const PROVIDERS = {
  grok: {
    apiKey: process.env.XAI_API_KEY,
    baseURL: "https://api.x.ai/v1",
    model: "grok-4.5",
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
  },
  // Same model, routed through DeepInfra instead of DeepSeek's own API — a workaround for when
  // the DeepSeek account itself is out of balance (confirmed directly: DeepInfra's own /models
  // list carries "deepseek-ai/DeepSeek-V4-Flash", a real, separately-billed hosting of the same
  // model). Everything about how the model behaves is unaffected; only the bill changes.
  "deepinfra-deepseek": {
    apiKey: process.env.DEEPINFRA_API_KEY,
    baseURL: "https://api.deepinfra.com/v1/openai",
    model: "deepseek-ai/DeepSeek-V4-Flash-0731",
  },
  // Swapped in per request, in place of deepinfra-deepseek — a stronger model specifically to see
  // whether it holds up better on the model-behavior issues seen live (narrating its own reasoning
  // into a spoken reply, answering clearly non-directed/garbled speech, missing an obvious
  // duplicate-task correction) without needing hardcoded prompt patches for each one.
  "deepinfra-qwen": {
    apiKey: process.env.DEEPINFRA_API_KEY,
    baseURL: "https://api.deepinfra.com/v1/openai",
    model: "Qwen/Qwen3.8-27B",
  },
};

const providerName = process.env.MODEL_PROVIDER || "deepseek";
const provider = PROVIDERS[providerName];
if (!provider) {
  throw new Error(`Unknown MODEL_PROVIDER "${providerName}" — expected one of: ${Object.keys(PROVIDERS).join(", ")}`);
}
if (!provider.apiKey) {
  throw new Error(`MODEL_PROVIDER=${providerName} but its API key is missing from .env`);
}

const llm = new OpenAI({
  apiKey: provider.apiKey,
  baseURL: provider.baseURL,
});

// $/1M tokens for cost logging (callLlm, below) — NOT fetched from anywhere live, just best-effort
// defaults checked against each provider's own pricing page at the time this was written; prices
// change (and DeepSeek's in particular has an off-peak discount window), so treat the logged dollar
// figure as an estimate, not a bill. Override any of these per-provider via env if they drift —
// DEEPSEEK_PRICE_INPUT_PER_M / DEEPSEEK_PRICE_CACHED_INPUT_PER_M / DEEPSEEK_PRICE_OUTPUT_PER_M (same
// pattern for GROK_/DEEPINFRA_DEEPSEEK_/DEEPINFRA_QWEN_ prefixes). Cached-input pricing only applies
// to providers whose usage object actually reports a cache-hit count (see callLlm) — DeepSeek's own
// API does; a plain OpenAI-shaped `prompt_tokens_details.cached_tokens` is read the same way if a
// provider ever sends one.
const PRICING = {
  deepseek: {
    inputPerM: Number(process.env.DEEPSEEK_PRICE_INPUT_PER_M ?? 0.28),
    cachedInputPerM: Number(process.env.DEEPSEEK_PRICE_CACHED_INPUT_PER_M ?? 0.028),
    outputPerM: Number(process.env.DEEPSEEK_PRICE_OUTPUT_PER_M ?? 0.42),
  },
  grok: {
    inputPerM: Number(process.env.GROK_PRICE_INPUT_PER_M ?? 0.2),
    cachedInputPerM: Number(process.env.GROK_PRICE_CACHED_INPUT_PER_M ?? 0.05),
    outputPerM: Number(process.env.GROK_PRICE_OUTPUT_PER_M ?? 0.5),
  },
  "deepinfra-deepseek": {
    inputPerM: Number(process.env.DEEPINFRA_DEEPSEEK_PRICE_INPUT_PER_M ?? 0.3),
    cachedInputPerM: 0,
    outputPerM: Number(process.env.DEEPINFRA_DEEPSEEK_PRICE_OUTPUT_PER_M ?? 0.9),
  },
  "deepinfra-qwen": {
    inputPerM: Number(process.env.DEEPINFRA_QWEN_PRICE_INPUT_PER_M ?? 0.1),
    cachedInputPerM: 0,
    outputPerM: Number(process.env.DEEPINFRA_QWEN_PRICE_OUTPUT_PER_M ?? 0.3),
  },
};

// Every real completion call — mainAgentTurn's loop, runTask's loop, plainChat — goes through
// this instead of calling `llm.chat.completions.create` directly. Used to also wrap each call in a
// 15s timeout + one retry, added after a task sat stuck in total silence for 6+ minutes with no
// error, no log line, nothing. Removed again — by request — after that same timeout killed a
// genuinely-still-working task (fighting a broken Python env + a big pip-install/PDF-parse tool
// result, not actually hung) out from under itself: 15s is well within how long a real, still-
// progressing completion can legitimately take, so that bound was false-killing live work, not
// just catching hangs.
//
// LLM_CALL_TIMEOUT_MS below reinstates a bound, per attempt, with LLM_CALL_MAX_RETRIES retries on
// top — reinstated after a genuine, confirmed (not guessed) hang: a task's turn produced a real
// "target closed" tool-call error, then never logged another task_llm_call_attempt again, ever —
// the exact class the removal comment above asked for before trying this again. 60s clears any
// observed legitimately-slow completion here by a wide margin (the old false-kill happened at
// 15s), so no single attempt's timeout should ever touch real, still-progressing work. Retries ARE
// kept on this time, deliberately — the SDK's own retry logic also covers genuine transient blips
// (a 429, a 5xx) that used to get smoothed over invisibly; going to maxRetries: 0 to guarantee a
// single hard ceiling would have killed that resilience along with fixing the hang, a bigger
// tradeoff than asked for. Worst case before this finally throws is now bounded but wider —
// (1 + LLM_CALL_MAX_RETRIES) attempts × LLM_CALL_TIMEOUT_MS — still a real, finite ceiling
// (something a hung call could never clear before) instead of the previous either/or between "no
// bound at all" and "no retries at all."
//
// This ONLY bounds the model call itself, not anything a tool call does — exec_js/navigate/shell/
// etc. each already have their own separate, appropriate timeouts and are untouched by this.
//
// `logger`/`label` still let the caller route each call's timing into the right log stream
// (diag.log vs tasks.log) with the right tag. `signal` is unrelated to any of this — a real,
// deliberate external cancellation (e.g. mainAgentTurn's own call superseded by new speech),
// passed straight through; the SDK races it against each attempt's own timeout internally,
// whichever fires first wins.
const LLM_CALL_TIMEOUT_MS = 60_000;
const LLM_CALL_MAX_RETRIES = 3;
// Pulls token counts out of whatever shape this provider's `usage` object actually is — DeepSeek's
// own API reports cache hits as prompt_cache_hit_tokens/prompt_cache_miss_tokens (not the nested
// prompt_tokens_details.cached_tokens OpenAI/xAI use), so both are checked rather than assuming one.
// Returns null fields (not 0) when usage is entirely absent, so the log line can say so plainly
// instead of a misleading "0 tokens, $0.00" that looks like a real free call.
function extractUsage(res) {
  const usage = res?.usage;
  if (!usage) return { promptTokens: null, cachedTokens: null, completionTokens: null };
  const cachedTokens = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    promptTokens: usage.prompt_tokens ?? null,
    cachedTokens,
    completionTokens: usage.completion_tokens ?? null,
  };
}

function estimateCostUsd({ promptTokens, cachedTokens, completionTokens }, pricing) {
  if (!pricing || promptTokens == null || completionTokens == null) return null;
  const uncachedPromptTokens = Math.max(0, promptTokens - (cachedTokens ?? 0));
  return (
    (uncachedPromptTokens / 1_000_000) * pricing.inputPerM +
    ((cachedTokens ?? 0) / 1_000_000) * pricing.cachedInputPerM +
    (completionTokens / 1_000_000) * pricing.outputPerM
  );
}

// `userId` attributes the call's estimated cost to that person's daily budget (budget.js). Once
// they're over it, calls refuse to go out at all — except the main agent's, which gates itself per
// turn (see mainAgentTurn) so a turn already underway always finishes.
async function callLlm({ model, messages, tools, toolChoice, signal, logger, label, userId, allowOverBudget = false }) {
  if (userId && !allowOverBudget && isOverBudget(userId)) {
    if (claimOverHandling(userId)) onBudgetOver(userId);
    throw new Error("Daily budget is used up for today.");
  }
  const startedAt = Date.now();
  const res = await llm.chat.completions.create(
    { model, messages, ...(tools ? { tools } : {}), ...(toolChoice ? { tool_choice: toolChoice } : {}) },
    { signal, timeout: LLM_CALL_TIMEOUT_MS, maxRetries: LLM_CALL_MAX_RETRIES },
  );
  const { promptTokens, cachedTokens, completionTokens } = extractUsage(res);
  const costUsd = estimateCostUsd({ promptTokens, cachedTokens, completionTokens }, PRICING[providerName]);
  logger?.(`${label}_attempt`, {
    attempt: 1,
    ms: Date.now() - startedAt,
    promptTokens,
    cachedTokens,
    completionTokens,
    costUsd: costUsd == null ? null : Number(costUsd.toFixed(6)),
  });
  if (userId && costUsd != null && recordSpend(userId, costUsd)) onBudgetOver(userId);
  return res;
}

// Sentinel plainChat returns (verbatim, nothing else) when `pendingQuestion` is set and the
// message doesn't read as a direct answer to it — see below. Exported so ui/conversation/main.js
// checks against the same literal instead of a hardcoded copy drifting out of sync.
export const NOT_FOR_ME = "NOT_FOR_ME";

// Plain, tool-free chat completion on the SAME main model/provider as runTask (whatever
// MODEL_PROVIDER is set to) — for ui/chat-test's isolated "just talk to the model, how fast is
// it really" latency test, and ui/conversation's turn-taking. No system prompt about browsing, no
// tools, no tasks/communicator involved at all — the whole point is measuring/using this one
// model's raw conversational latency with nothing else in the picture.
//
// `signal`: optional AbortSignal, threaded through from server.js's /chat-test — tied there to the
// client's own HTTP request closing, so a superseded checkpoint (ui/conversation/main.js aborts
// its fetch the moment more speech comes in) actually cancels the real outbound API call instead
// of running it to completion for nothing. Confirmed directly as a real problem, by request: with
// no cancellation, several overlapping checkpoints from one bout of rapid-fire pauses were each a
// full, uncancelled call contending for the same provider-side concurrency — captured live in
// diag.log, two of five overlapping calls took 18.8s and 31.2s while an isolated one took 4.7s.
//
// `pendingQuestion`: set only for ui/conversation's "answer window" — the assistant just asked
// something (its own last reply) and this `message` is the very next thing the mic heard, without
// the wake word confirming it's actually addressed to the assistant. It might be answering, or it
// might be the user talking to someone else nearby. Folded into this same call rather than a
// separate classification round-trip, since "is this for me" and "what's my reply" need the same
// context anyway and a second network hop would just add latency. If the model decides the message
// isn't a genuine response to what was asked, it returns NOT_FOR_ME verbatim and nothing else — the
// caller treats that as "stay silent," never spoken, never added to history. Deliberately biased
// toward declining rather than answering (this was backwards once — confirmed directly as a real
// bug, by request: a live capture had the model answer "is the dog travel ready?" as if it were a
// response to "what's on your mind?", which it plainly isn't — just a new, separate question,
// topically adjacent at best). The cost is asymmetric: a wrongly-skipped reply costs nothing (say
// it again, or use the wake word), a reply spoken into someone else's unrelated conversation is the
// expensive, embarrassing failure — so uncertainty should resolve toward NOT_FOR_ME, not away from
// it. A new question is not an answer, even on a related topic; neither is a remark that merely
// continues the same subject without actually responding to what was asked.
export async function plainChat(history, message, signal, pendingQuestion) {
  const systemLines = [
    "You're a friendly, natural voice assistant. Keep replies short and conversational — plain spoken words, no markdown, no asterisks/bullets.",
  ];
  if (pendingQuestion) {
    systemLines.push(
      `You just asked: "${pendingQuestion}". The user is always-listening but not always talking to you — the next message might be their direct answer to that question, or it might be something else entirely: a new question, a remark to someone else nearby, or an unrelated thought, even one on a similar topic. Only treat it as addressed to you if it's a genuine response to what you specifically asked — an answer, acknowledgment, or clarification of it. If it's a new question, a new topic, or you're genuinely unsure, reply with exactly ${NOT_FOR_ME} and nothing else — when in doubt, decline rather than answer. Only answer naturally (continuing the conversation as if it is the answer) when it clearly is one.`
    );
  }
  const messages = [
    { role: "system", content: systemLines.join("\n\n") },
    ...(Array.isArray(history) ? history : []),
    { role: "user", content: message },
  ];
  const res = await callLlm({ model: provider.model, messages, signal, logger: log, label: "plain_chat_llm_call" });
  return res.choices[0]?.message?.content ?? "";
}


// --- Main agent: a small, fast conversational loop that hands real work off to the sub-agent
// (runTask, below — the big tool loop with the full browser/wallet surface) in the background.
// This is what lets talking to Bro and Bro actually doing something coexist: runTask is a single
// blocking loop by nature (real keystrokes, real page loads, one browser tab), so it can't also be
// what's fielding conversation — the main agent never touches any browser/wallet tool at all, it
// reasons freely over the whole conversation every turn and decides for itself: just reply,
// delegate new work (run_thread), or relay something to a task that's already running (tell_thread).
// See project.md for why this split exists (it didn't, before — a task dispatch used to just
// occupy the whole pipeline until it finished, and a task's own questions were resolved by a rigid
// client-side string match against one fixed "pending question" instead of real reasoning).
// Exported (alongside pendingItems below) purely so an offline harness can construct a realistic
// scenario — real tasks "running," real pending items, real conversation history — and call the
// real mainAgentTurn against the real model, without needing a live browser/voice pipeline to get
// there. See test-prompt-sim.js. Nothing in production code treats these as anything other than
// internal state; exporting them doesn't change how they're used here.
export const runningTasks = new Map(); // userId -> Map(taskId -> { prompt, startedAt }) — bookkeeping only, nothing currently reads it back; kept for future "what's still running" queries

// taskId -> true while a thread is sitting in parkAndWait (see runTask) — genuinely done with
// everything it can do right now (it said its piece via tell_user, or has nothing to say at all,
// and called no_reply), not blocked on a specific answer the way BLOCKING_TOOLS (ask_user etc.) is
// — that case is already visible via pendingItems' needsResolution. Without this, a thread that
// finished, reported back, and parked looked IDENTICAL in "Currently running" to one still
// actively working — same "(started Ns ago)" line — so the main agent had no way to know the
// silence since then was the thread being done, not busy. Set right before the wait, cleared the
// instant it wakes (a real message, a kill, or the idle-timeout tab close) — see runTask.
export const parkedTasks = new Set();

// Threads never end themselves — they park (see spawnTask's own comment) until kill_thread, so
// left unchecked they only accumulate: each one is a real live browser tab, and the main agent has
// no natural pressure to ever clean one up. This is the scrappy cap on that: run_thread refuses
// past MAX_RUNNING_THREADS (see the run_thread dispatch, below) rather than spawning a 7th, and
// hands the model the running list back so it decides — kill one that's actually done, ask the
// user, or just wait — instead of quietly piling up browser sessions forever.
const MAX_RUNNING_THREADS = 6;

function trackTask(userId, taskId, prompt) {
  if (!runningTasks.has(userId)) runningTasks.set(userId, new Map());
  runningTasks.get(userId).set(taskId, { prompt, startedAt: Date.now() });
}
function untrackTask(userId, taskId) {
  parkedTasks.delete(taskId); // defensive — parkAndWait's own finally already clears this on every real wake path
  runningTasks.get(userId)?.delete(taskId);
}

// Public: every thread currently alive for this user (running or parked, both count as "alive" —
// see agent.js's own PARKED-is-not-stuck framing), soonest-first isn't meaningful here so just
// insertion order. Read by server.js's /threads/list for the phone app's threads tab. `description`
// is run_thread's own required `prompt` — always a real sentence, unlike taskId.
export function listThreads(userId) {
  const running = runningTasks.get(userId);
  if (!running) return [];
  return [...running.entries()].map(([taskId, t]) => ({
    thread_id: taskId,
    description: t.prompt || "",
    status: parkedTasks.has(taskId) ? "parked" : "running",
  }));
}

// Fire-and-forget: starts a thread in the background. A thread is a long-lived unit of
// conversation — it does its work, texts the person via ask_user/tell_user, then PARKS (see
// runTask's bare-reply / no_reply handling); it doesn't end itself. The only clean end is the
// main agent's kill_thread (finishedByMainAgent). The runTask promise resolving here therefore
// means one of: kill_thread, or a thrown error — neither of which has anything to surface
// to the user (the thread already said whatever it had to say through its own channel), so this
// just untracks and logs.
function spawnTask(userId, taskId, prompt) {
  trackTask(userId, taskId, prompt);
  runTask(userId, prompt, [], taskId)
    .then((result) => {
      untrackTask(userId, taskId);
      if (finishedByMainAgent.delete(taskId)) return;
      taskLog(taskId, "thread_exited", { result: String(result ?? "(no final content)") });
    })
    .catch((e) => {
      untrackTask(userId, taskId);
      finishedByMainAgent.delete(taskId);
      taskLog(taskId, "thread_exited", { error: String(e.message ?? e) });
    });
}

// Called once, at server boot (server.js) — picks back up every thread threadStateStore.js still
// has a record for, i.e. every thread that was genuinely mid-task (not parked-and-idle, not
// already finished) the moment this process's predecessor died, whether that was a clean redeploy
// or a hard crash. Deliberately not part of spawnTask: a resumed thread already has real messages
// (its own prior reasoning) instead of a fresh userPrompt, and needs its browser tab's CDP target
// id preset BEFORE its first resolvePage call so it reattaches to the exact tab it left running
// (see tools.js's presetResumeTarget/findPageByTargetId) instead of opening a blank new one.
export function resumeInterruptedTasks() {
  const states = loadAllThreadStates();
  for (const state of states) {
    const { taskId, userId, userPrompt, messages, targetId, lastUrl } = state;
    if (!taskId || !userId || !Array.isArray(messages)) {
      console.error(`[resume] skipping malformed thread-state record for taskId=${taskId}`);
      continue;
    }
    taskLog(taskId, "resume_found", { lastUrl, targetId, messageCount: messages.length });
    if (targetId) presetResumeTarget(taskId, targetId);
    // A plain, visible note in the thread's own transcript — not a silent splice — so the model
    // is never confused about the gap: it directly sees why its context just resumed mid-thought.
    // Stamped with the current time (the gap here can be real — hours, if the crash sat unnoticed)
    // — same reasoning as runTask's own wakeStamp, just outside its closure since resume happens
    // before runTask is even called.
    const tz = getUserTimezone(userId) ?? undefined;
    messages.push({
      role: "user",
      content: `[${formatNow(undefined, tz)}] (system) The server restarted (a redeploy or a crash) while you were mid-task. This is the exact same thread, same context, same taskId — nothing about your progress is lost.` +
        (targetId ? ` Your browser tab is still open on the same box — reattach to it (a normal navigate/snapshot call will find it already there) rather than opening a new one.` : ` You had no browser tab open when this happened.`) +
        (lastUrl ? ` It was last on ${lastUrl}.` : ``) +
        ` Pick up exactly where you left off.`,
    });
    trackTask(userId, taskId, userPrompt);
    runTask(userId, userPrompt, [], taskId, { resumeMessages: messages })
      .then((result) => {
        untrackTask(userId, taskId);
        if (finishedByMainAgent.delete(taskId)) return;
        taskLog(taskId, "thread_exited", { result: String(result ?? "(no final content)") });
      })
      .catch((e) => {
        untrackTask(userId, taskId);
        finishedByMainAgent.delete(taskId);
        taskLog(taskId, "thread_exited", { error: String(e.message ?? e) });
      });
  }
  if (states.length) console.log(`[resume] resumed ${states.length} interrupted thread(s) from the previous process`);
}

// A thread's loop parks (no LLM call, no nudge) once it's said its piece and isn't blocked on
// anything — see runTask's bare-reply / no_reply handling. Its full context stays intact
// indefinitely — only the browser tab has a lifespan while parked (see PARK_IDLE_TIMEOUT_MS in
// runTask) — until something real happens: a message arrives from the main agent
// (sendToTaskInbox, i.e. tell_thread), the thread is killed (killThread), or its own idle timer
// fires. This replaced the old "bare reply gets nudged 'don't go quiet'" loop, which forced the
// model to manufacture something-to-say every turn and burned threads to MAX_TURNS. Only ever
// one waiter per taskId — a thread has exactly one loop.
const taskWaiters = new Map();
function waitForTaskWake(taskId) {
  return new Promise((resolve) => { taskWaiters.set(taskId, resolve); });
}
function wakeTask(taskId) {
  const r = taskWaiters.get(taskId);
  if (r) { taskWaiters.delete(taskId); r(); }
}
// Same as waitForTaskWake, but also resolves on its own after `ms` of nobody calling wakeTask —
// resolves to "timeout" so parkAndWait (runTask) can tell the difference from a real wake and
// close the idle browser tab instead of just leaving it billing for nothing. The timeout firing
// IS this waiter's resolution, same as a real wakeTask call would be — either way exactly one of
// them fires and the taskWaiters entry is gone afterward, so a genuine wakeTask arriving a beat
// after the timeout just finds nothing there (harmless) rather than double-resolving.
function waitForTaskWakeOrIdleTimeout(taskId, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      taskWaiters.delete(taskId);
      resolve("timeout");
    }, ms);
    taskWaiters.set(taskId, () => {
      clearTimeout(timer);
      resolve("woken");
    });
  });
}

// Flagged by killThread; checked at the top of runTask's loop and used to break a parked wait.
const killedTasks = new Set();

// --- Task inbox: lets tell_thread steer a task that's still running on its own (hasn't hit any
// ask_user/confirm/login checkpoint yet, so there's no open bridge request to resolve). A message
// just gets dropped here and picked up at the very top of the sub-agent's own next loop iteration
// (see runTask below) — not a kill/interrupt, just new context injected into its own reasoning, the
// same way a person could lean in and say something to someone already mid-task. A task that IS
// currently blocked on an open item doesn't use this at all — see deliverToThread, which resolves
// that directly instead.
const taskInboxes = new Map(); // taskId -> string[]

function sendToTaskInbox(taskId, message) {
  if (!taskInboxes.has(taskId)) taskInboxes.set(taskId, []);
  taskInboxes.get(taskId).push(message);
  wakeTask(taskId); // a real event just happened — see wakeTask's own comment
}

// Called once per runTask loop iteration, before the next model call — see runTask below.
function drainTaskInbox(taskId) {
  const msgs = taskInboxes.get(taskId);
  taskInboxes.delete(taskId);
  return msgs ?? [];
}

// --- Voice notifications: ask_user (resolveAskUser
// above) no longer go straight to the client at all. They park here instead, in one flat list of
// "pending items" per user — every live checkpoint or question from every background task, all
// shown to the main agent every turn (one fresh one at a time — see describePendingItems). There's
// no queue, no single "open slot," no promotion step: the main agent just always sees what's
// pending and uses its own judgment about when and how to bring it up — fold it into an ongoing
// conversation if that fits, wait for a better moment, or (when proactively pinged because the
// user's gone idle) decide whether it's actually worth surfacing right now.
//
// An item leaves this list one of two ways, one per kind (below). `checkpoint`/`question`:
// `tell_thread`/`kill_task` — a sub-agent genuinely blocked and waiting, so tell_thread delivers a
// real answer to it (unblocks its promise) and kill_task ends it. `wallet_pending` is different:
// load_saved_card/ask_user_login no longer fire the real phone round trip the instant a
// sub-agent calls them (confirmed directly as a real bug, by request, before building this: two
// tasks calling one of them close together used to just race for the same phone sheet —
// openSheet's overlay is one singleton element, the second call silently overwrites the first's,
// leaving its promise hanging forever) — they park here instead, genuinely inert, until the main
// agent's own unlock_wallet tool call actually starts the deferred flow (waitForWalletGate/
// unlockWallet below), releasing the ONE thing worth saying about it in that same reply ("hey, go
// pick a card for your DoorDash order" / "pulled up a screen for you to add your Instagram
// login"). That spoken line is also what fixes a real UX bug hit directly: `ask_user_login` used
// to fire silently, with no acknowledgment at all between the human answering "which sign-in
// option" and the vault sheet actually appearing — read as the whole flow having stalled. Once
// released, the real phone interaction runs entirely silently — no matter how many internal
// steps it takes — until it actually finishes, at which point the deferred flow's real result
// reaches the sub-agent's original load_saved_card/ask_user_login call directly. There used to
// be a second kind here (wallet_notice) announcing each of those
// internal steps as its own event — deleted outright, by request, after confirming directly it
// was the actual mechanism behind a single login flow getting mentioned 3-5 times over: once
// unlock_wallet has said its one thing, everything after that is resolved purely by touch, and
// nothing should be said again until it's done.
export const pendingItems = new Map(); // userId -> array of { taskId, kind, text, askedAt, resolve, needsResolution, mentioned, run? }
// `run` only exists on wallet_pending items — the deferred flow unlock_wallet actually starts;
// see waitForWalletGate's own comment.
const dndUsers = new Set(); // userId currently in do-not-disturb — set by the app, see server.js's "set_dnd"

// Set true only by an explicit "client_idle" ping (server.js, sent from ui/conversation the
// instant it genuinely returns to passive wake-word listening — nothing pending, nobody speaking,
// nothing playing) and consumed (cleared) the moment it's actually used to surface something.
// Confirmed directly as a real bug, by request: a flat few-second timer (the old
// SURFACE_DEBOUNCE_MS) had no idea whether the person had actually had a chance to engage with
// what was just said — with several announcements queued (a few tasks finishing close together),
// each one fired ~3s after the last regardless of the person ever responding, which is exactly
// "several things thrown at you back to back." Waiting for a real idle signal from the client
// instead means the next item only ever surfaces once the current exchange has actually concluded
// — either the person replied, or their own giveup timer ran out — never on a blind clock.
const clientIdle = new Set(); // userId currently believed idle, per its own last ping

// No longer consumed internally — the stuck-item watchdog this fed (checkStuckItems/
// liveTurnInFlight/recentlyActive) is gone; see mainAgentTurn's own comment for what replaced it.
// Kept as a no-op export so server.js's existing "typing"/STT-activity call sites don't need to
// change.
export function markUserActivity() {}

// Seeds the deterministic name/school sequencing (see memory.js's getOnboardingStage) the very
// first time a user's client ever reports idle — enqueues the "ask their name" kickoff as a
// normal fyi pending item, which maybeSurfaceNow (below, called right after this) then actually
// surfaces once clientIdle is set. A user who already has real memory from before this existed
// (or from an earlier test run) skips straight to "done" instead of being re-asked their name.
// Idempotent — every call after the first no-ops the instant stage moves off "not_started".
function maybeKickOffOnboarding(userId) {
  if (getOnboardingStage(userId) !== "not_started") return;
  if (readGlobalMemory(userId)) {
    setOnboardingStage(userId, "done");
    return;
  }
  setOnboardingStage(userId, "asked_name");
  enqueueVoiceItem(userId, {
    taskId: null,
    kind: "fyi",
    text: "This is the very first time you're hearing from them — you don't know their name yet. Your very " +
      "first message should just say hey and ask their name, casual and short. Nothing else yet — not their " +
      "school, not what they need help with, just their name.",
    resolve: () => {},
  });
}

export function setClientIdle(userId) {
  log("client_idle_received", { userId }); // real receipt, not just the flag flipping — see maybeSurfaceNow's own logging for what happens next
  maybeKickOffOnboarding(userId);
  clientIdle.add(userId);
  // Confirmed directly as a real bug: setting the flag alone does nothing if the item was already
  // sitting in the queue before this ping arrived (the common case) — nothing else was going to
  // come along and re-check it. This ping has to actively retry, not just leave a note for some
  // other, unrelated event to stumble onto later.
  //
  // Not awaited — maybeSurfaceNow is async and this call site never has been. Confirmed directly
  // as a real, live gap while investigating why a pending item once sat unspoken for minutes with
  // nothing in diag.log to explain it: an unhandled rejection here (or inside maybeSurfaceNow's
  // own un-guarded mainAgentTurn call) leaves zero trace — no crash, no log line, just silence.
  // .catch here is a last-resort net; maybeSurfaceNow's own try/catch (below) is expected to catch
  // the actual failure first and log it with real context.
  maybeSurfaceNow(userId).catch((e) => log("client_idle_unhandled_error", { userId, error: String(e?.stack ?? e) }));
}

// Server-side, RAW conversation history for the main agent — real API message objects (assistant
// messages with their actual `tool_calls` array intact, `role: "tool"` results after each one),
// the same convention runTask's own `messages` already uses for a task's whole lifetime. This
// replaced a plain-text-only version (`{role, content}` pairs, tool-call internals stripped) after
// confirmed directly, by request, tracing a real live bug: mainAgentTurn rebuilt its message array
// from that stripped text every single call, so even in a conversation where it had genuinely
// called unlock_wallet/run_thread minutes earlier, the array it handed back to the model never
// contained a single example of itself having done so — structurally indistinguishable from a
// conversation that has never used tool calling at all, which measurably biased the model toward
// treating the whole exchange as plain chat and just narrating actions instead of calling them
// (main_agent_turn logs showed this compounding within one conversation, not a one-off flake).
// Keeping the real objects instead is what runTask has always done and — going by task-log's own
// track record — is markedly more reliable.
//
// The `history` param mainAgentTurn still accepts (the client's own plain-text log — see
// ui/conversation/main.js) is now only a ONE-TIME SEED, used solely when this map has nothing yet
// for a userId (a fresh process, right after a restart, before this user's first turn) — a
// graceful bootstrap into the old plain-text-only behavior for exactly one turn, not an ongoing
// substitute. Every turn after that reads/writes this map exclusively, for both reactive and
// proactive calls alike — a proactive turn (maybeSurfaceNow) needs no separate bridging mechanism
// anymore (there used to be a bespoke `lastKnownHistory` just for that; deleted, this replaces it).
//
// Trimmed, unlike the old unbounded plain-text version — real tool payloads (full JSON args/
// results) are much heavier than a line of chat text, so unbounded growth here is a real cost, not
// just a hypothetical one. See trimMainAgentHistory's own comment for how trimming stays
// API-safe (never severing a tool_calls message from its matching tool-result messages).
const mainAgentHistory = new Map(); // userId -> [ {role, content, tool_calls?}, {role:"tool", ...}, ... ]

// Wipes a user's conversation memory outright — used by "clear texts" in the UI. Doesn't touch
// runningTasks/pendingItems: an in-flight thread keeps running and can still ask its question,
// this only forgets what was SAID, not what's still IN PROGRESS.
export function clearMainAgentHistory(userId) {
  mainAgentHistory.delete(userId);
  deleteHistory(userId);
}

// Keeps mainAgentHistory bounded without ever leaving a `role: "tool"` message whose matching
// `tool_calls` assistant message got trimmed away — the OpenAI-compatible API rejects that shape
// outright. Only ever cuts at a `role: "user"` message (a genuine turn boundary — nothing earlier
// in a turn ever depends on it), scanning forward from the target length to the next one instead of
// slicing blind.
//
// The dropped portion gets one last queueUpdate before it's gone — the 4th trigger, alongside a
// reactive turn ending, a thread ending, and a thread parking (see queueUpdate's own comment).
// Without this, anything durable that only ever showed up in an OLD turn — never repeated, never
// caught by that turn's own end-of-turn update if it judged nothing worth saving in isolation —
// would just silently fall out of context once history grew past the cap, with no second chance.
//
// Batched, not continuous, AND never below one full window of live continuity. An earlier version
// of this trimmed down to a small fixed retain count (10) every time — cheaper on average tokens
// per turn, but a real, unasked-for cost: right after a trim the model would abruptly only see
// the last ~10 messages instead of a full window, losing the thread on anything from 15-50
// messages back. That was optimizing for token economics, which isn't the priority right now (by
// request) — continuity is. So: keep up to a full CONTEXT_WINDOW of live history always, and only
// trim once a SECOND full window has piled up on top of it — dropping exactly the oldest
// CONTEXT_WINDOW (one clean queueUpdate batch) and keeping the most recent CONTEXT_WINDOW intact,
// never less.
const CONTEXT_WINDOW = 60; // messages, not tokens — this app's own conversational-memory bound, not the model's real token window
function trimMainAgentHistory(userId, messages) {
  if (messages.length <= CONTEXT_WINDOW * 2) return messages;
  const dropCount = messages.length - CONTEXT_WINDOW;
  let cut = dropCount;
  while (cut < messages.length && messages[cut].role !== "user") cut++;
  const dropped = messages.slice(0, cut);
  if (dropped.length) {
    queueUpdate(userId, { transcript: renderRecentMessages(dropped, { maxMsgs: dropped.length, maxChars: 6000 }) });
  }
  return messages.slice(cut);
}

export function setDnd(userId, on) {
  if (on) dndUsers.add(userId);
  else dndUsers.delete(userId);
}

// Called by resolveAskUser instead of going straight to bridge.js — the
// returned promise only resolves once the main agent's own tell_thread call delivers a value for
// this exact item (see deliverToThread below).
function waitForVoiceResolution(userId, taskId, kind, text, shots) {
  return new Promise((resolve) => {
    enqueueVoiceItem(userId, { taskId, kind, text, shots, askedAt: null, resolve, needsResolution: true });
  });
}

// Gates load_saved_card/ask_user_login behind an explicit main-agent decision instead of firing
// the real phone round trip the instant a sub-agent calls either — confirmed directly as a real
// bug, by request, before building this: two tasks calling one of them close together used to
// just race for the same phone sheet (openSheet's overlay is one singleton element — the second
// call silently overwrites the first's, leaving its promise hanging forever, no error, no
// timeout). `run` is the actual deferred flow (a closure over resolveLoadSavedCard/
// resolveAskUserLogin and its args) — stashed here rather than re-derived later, so releasing the gate (unlock_wallet,
// below) is just calling it, nothing to reconstruct. Kept in the SAME pending-item queue as
// checkpoints/questions (one fresh item shown per turn) specifically so concurrent wallet needs
// across tasks queue up naturally through machinery that already exists, rather than needing a
// second, parallel ordering scheme. needsResolution: true for the same reason questions/
// checkpoints set it — the person saying something relevant (or the main agent's own proactive
// judgment) is what's expected to eventually release this.
// `text` is what the main agent actually says (see offerNudge below) — for
// load_saved_card it's the fixed "needs a payment method"; for ask_user_login it's whatever
// `context` the model itself supplied (see that tool's own comment for why: an earlier version
// tried a `{retry: true}` flag plus two hardcoded phrasings here instead, and it broke exactly
// as you'd expect — a failure's whole reason sentence got stuffed verbatim into wording meant
// for first-time collection, producing nonsense like "hey, add your login for card payment
// didn't work: declined on your phone." Trusting the model to supply the right text once is
// simpler and doesn't need this function to know anything about why it's being called.
function waitForWalletGate(userId, taskId, text, run) {
  return new Promise((resolve) => {
    enqueueVoiceItem(userId, { taskId, kind: "wallet_pending", text, askedAt: null, resolve, needsResolution: true, run });
  });
}

// The main agent's unlock_wallet tool (see MAIN_AGENT_TOOLS) lands here — finds the matching
// wallet_pending item, removes it, and actually starts the real flow (item.run()) it was holding.
// Deliberately NOT awaited here: unlock_wallet is a "go ahead, this is starting now" ack to the
// main agent's own turn, not a wait for the whole phone interaction to finish (which could take
// however long a real human takes to look at their phone) — same non-blocking shape as run_thread.
// The eventual real result reaches the originally-blocked load_saved_card/ask_user_login call via
// item.resolve once the deferred flow actually completes, whatever that ends up being (a loaded
// card, a cancelled pick, a newly-collected identity) — this function itself only ever reports
// whether the gate was successfully released, not what came of it.
function unlockWallet(userId, taskId) {
  const items = pendingItems.get(userId) ?? [];
  const idx = items.findIndex((i) => i.taskId === taskId && i.kind === "wallet_pending");
  if (idx === -1) return { status: "error", error: "No pending wallet request for that task." };
  const [item] = items.splice(idx, 1);
  // .catch, not just .then — confirmed directly as a real risk before shipping: bridge.js's
  // request() can still reject (e.g. a JSON.stringify failure) rather than returning an {error}
  // object on some failure paths — it no longer rejects just for a disconnected/reconnecting app,
  // which now queues instead (see its own comment), but the .catch stays as the backstop for
  // whatever's left. An unhandled rejection here would never call item.resolve at all,
  // leaving the sub-agent's load_saved_card call blocked forever with no way out —
  // same silent-hang class of bug as maybeSurfaceNow's own unguarded await. Resolving with a
  // plain {error} object instead keeps the sub-agent's own existing error handling in play (it
  // already knows how to react to a load_saved_card error) rather than an unrecoverable hang.
  item.run().then(item.resolve, (e) => item.resolve({ error: `Wallet request failed: ${e?.message ?? e}` }));
  return { status: "started" };
}

// wallet_notice (a per-step "hey, a phone round trip is happening right now" announcement inside
// each wallet round trip — collectIdentity/pickCard/collectCard etc.) used to live here, wrapping
// each one — deleted outright, by request, after confirming directly it was actively wrong, not
// just noisy: wallet_pending/unlock_wallet (see waitForWalletGate) already deliver the ONE real
// announcement moment ("hey, go pick a card for your DoorDash order") when the main agent releases
// the gate. Everything after that is resolved purely by touch, silently, however many internal
// steps the flow actually takes — a second layer re-announcing each of those steps as if it were
// its own new thing was the real mechanism behind a login flow getting mentioned 3-5 times over.

// The main agent's "stop this thread" call — one verb, works on a thread in ANY state: parked, or
// blocked on a question, or actively mid-turn. The ONLY clean way a thread ends (a thread never
// ends itself — it parks; see runTask).
//
// Always does all three of these, unconditionally — whichever are relevant take effect, the rest
// are harmless no-ops:
//   1. Close its browser tab right now, regardless of what it was doing. This alone is often not
//      enough to actually stop the thread's own loop promptly — confirmed directly, live: a thread
//      that just gets tool errors back (not a thrown exception) from a dead browser will happily
//      keep retrying for many more turns rather than noticing anything's wrong. Hence 2 and 3.
//   2. If it's blocked on a pendingItems entry (ask), resolve it with the { __finish: true }
//      signal interpretReply() recognizes so its loop stops the moment it sees it.
//   3. If it's parked or actively running, flag it in `killedTasks` — checked at the top of
//      runTask's loop — and wake it so a parked loop actually reaches that check.
// Excludes wallet_pending — it has a `resolve`, but calling it here would hand back a kill
// sentinel where load_saved_card/ask_user_login expect a real wallet result, mid a real
// phone-side UI/biometric round trip. unlock_wallet is the only thing allowed to resolve that one.
const finishedByMainAgent = new Set();
// Called by the main agent's kill_thread tool AND, directly, by the client's "stop_thread" (the
// Stop button on a browser-view card — server.js) so someone testing can end a run on the spot
// and stop burning browser/model spend. Same effect either way.
export function killThread(userId, taskId) {
  finishedByMainAgent.add(taskId); // a deliberate stop is always a clean end — no "thread_exited" noise
  // Sweep EVERY pending item for this thread, not just one — a killed thread must leave nothing
  // behind in the queue (an orphan would keep showing in describePendingItems and re-firing on
  // its backoff forever). Resolve each blocking one with the same { __finish: true } signal
  // interpretReply recognizes, so whatever the thread is awaiting (ask_user, or a still-inert
  // wallet gate) unblocks and its loop stops. A `wallet_pending` is only ever still IN this list
  // BEFORE unlock_wallet has run item.run() (unlockWallet splices it out first), so resolving it
  // here can't land on a live phone round trip. `fyi` items have a no-op resolve — harmless.
  // self_ask items have taskId null and are skipped.
  const items = pendingItems.get(userId) ?? [];
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].taskId !== taskId) continue;
    const [item] = items.splice(i, 1);
    item.resolve?.({ __finish: true });
  }
  killedTasks.add(taskId); // no-op if it's not actually running right now — just a flag, checked once
  markTaskKilled(taskId); // and tell tools.js: resolvePage now refuses to open a fresh browser for this thread
  wakeTask(taskId); // if this thread's loop is parked (waitForTaskWake), unblock it so the killedTasks check at the top of its loop is reached
  closePage(taskId).catch(() => {}); // best-effort; already tolerant of being called on an already-closed/nonexistent page
  untrackTask(userId, taskId); // drop it from `running` right away — the spawnTask .then would too, but a stopped thread shouldn't linger there mid-teardown
  return { status: "killed" };
}

// Re-surface backoff for an unresolved pending item, indexed by how many times it's been
// PROACTIVELY pushed (offerCount): 1st proactive push → wait 1m before the next, then 5m, 15m,
// 30m, 30m… This is what keeps a question the user keeps sidestepping (a lingering "do you still
// want that Uber?") from firing a proactive check-in on every idle ping — it replaced a hard "one
// unresolved ask blocks ALL proactive surfacing" gate, which meant a second task finishing while
// the first sat unanswered was never heard about at all.
const PENDING_BACKOFF_MS = [60_000, 300_000, 900_000, 1_800_000];
const PENDING_MIN_GAP_MS = 30_000; // floor after ANY offer (incl. a reactive turn) before a proactive push
function pendingBackoffMs(offerCount) {
  return offerCount <= 0 ? PENDING_MIN_GAP_MS : PENDING_BACKOFF_MS[Math.min(offerCount - 1, PENDING_BACKOFF_MS.length - 1)];
}
// True if this item is still live and outside its backoff window. Never offered → due immediately
// (a genuinely new item — an unanswered question OR an `fyi` heads-up — goes through at once).
// Offered before → wait out pendingBackoffMs from the last offer, with a 30s floor so a proactive
// push never lands right on the heels of a turn that just raised it. `self_ask` is excluded — it's
// spliced out on the next reactive turn and never needs a proactive nudge of its own. An `fyi` has
// needsResolution: false but is still surfaced (it's just delivered once, not resolved).
function pendingItemDue(item, now = Date.now()) {
  if (item.kind === "self_ask") return false;
  if (!item.needsResolution && item.kind !== "fyi") return false;
  if (!item.lastOfferedAt) return true;
  return now - item.lastOfferedAt >= pendingBackoffMs(item.offerCount ?? 0);
}
function agoText(ts, now = Date.now()) {
  if (!ts) return "not yet";
  const s = Math.round((now - ts) / 1000);
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}
// Absolute wall-clock, not just "Xm ago" — agoText already covers elapsed time since a specific
// pending item, but the main agent has no notion of the actual time of day/week at all otherwise
// (is it late, is it a weekday, has it been hours since the last real exchange). Called fresh at
// render time everywhere it's used, never cached, so a proactive turn firing at 2am reads as 2am
// even if the process has been up for days. `tz` is this user's real IANA timezone (userSettings.js,
// set from a device location fix — see server.js's /account/location) when they have one on file;
// omitted (or a user who's never granted location) falls back to the server's own local time, the
// only behavior this ever had before per-user timezones existed.
function formatNow(ts = Date.now(), tz = undefined) {
  return new Date(ts).toLocaleString("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

// Just appends — no promotion, no single-slot gate, no batching. Every pending item is always
// fully visible to the main agent on every turn (see mainAgentTurn); this only exists to also kick
// off a proactive check the instant something new comes in, in case the client's already idle.
function enqueueVoiceItem(userId, item) {
  if (!pendingItems.has(userId)) pendingItems.set(userId, []);
  item.askedAt = Date.now(); // stamped here, not by the caller — every item is live in context immediately, nothing waits to be "promoted"
  item.mentioned = false;    // true once actually surfaced to the user in a spoken reply (mentionCount > 0)
  item.mentionCount = 0;     // times it's been surfaced to the user in a spoken reply — shown in describePendingItems so the model can weigh "asked twice already, maybe drop it"
  item.mentionedAt = null;   // when it was last surfaced to the user
  item.offerCount = 0;       // times it's been a turn's designated "offer" (spoken or not) — drives the re-surface backoff tier
  item.lastOfferedAt = null; // when it was last offered — backoff is measured from here
  pendingItems.get(userId).push(item);
  maybeSurfaceNow(userId); // no-ops until the client actually reports being idle — see its own comment
}

// Builds the system line(s) laying out EVERYTHING currently pending for this user — all of it,
// every turn, reactive or proactive. No "one fresh item per turn, rest hidden" gate anymore (that
// meant a second task finishing while the first sat unanswered was invisible until the first
// resolved), and no side effects — this used to flip `item.mentioned` as it rendered, which was
// its own class of bug (an item marked "shown" with nothing actually telling the model to say it).
// Each line now carries how many times the item has genuinely been raised with the user and how
// long ago, so the model can judge whether a re-raise is worth it or it should just let go. The
// "say this one now" push for whichever single item is due is a separate LAST message mainAgentTurn
// appends (see offeredItem / offerNudge) — this function never carries it. Resolution guidance
// (tell_thread/kill_thread/unlock_wallet once the answer's in) stays here.
function describePendingItems(items, now = Date.now()) {
  if (!items.length) return null;
  // Pure now — no side effects. Every pending item is shown, every turn (reactive or proactive);
  // nothing is hidden behind a "one fresh per turn" gate anymore. Each line carries how many times
  // the item has actually been raised with the user and how long ago the last time was, so the
  // model can make a real call about whether to bring it up again or let it go ("you've asked
  // about the Uber twice, last 14m ago — maybe drop it"). Which single item (if any) the model is
  // nudged to raise THIS turn is decided separately in mainAgentTurn (`offeredItem`); this
  // function just lays out the full picture.
  const lines = items.map((item) => {
    // If a thread attached screenshots to this item, the [name] tokens in its text ARE those
    // pictures — flag it on every line (not just the nudge) so a rephrase never strips them
    // thinking they're stray brackets. See shotNote / ui/src/app.js.
    const shotHandles = Object.keys(item?.shots ?? {});
    const shotHint = shotHandles.length
      ? ` The [${shotHandles.join("], [")}] token${shotHandles.length > 1 ? "s" : ""} in that text ${shotHandles.length > 1 ? "are" : "is a"} attached screenshot${shotHandles.length > 1 ? "s" : ""} that render inline as pictures — keep every one in whatever you say, next to the part about that image.`
      : "";
    if (item.kind === "self_ask") {
      // No taskId, no tell_thread/kill_task — not task-originated (see flagQuestion). Clears itself
      // on the next reactive turn; nothing to call here.
      return `- you asked: "${item.text}" — still waiting on their answer.`;
    }
    if (item.kind === "fyi") {
      // A non-blocking heads-up from a thread (see resolveTellUser). Nothing to answer or
      // resolve — the model just voices it once, in its own words, and it's gone.
      return `- task ${item.taskId} passed along an update: "${item.text}" — just a heads-up for them, no reply needed; mention it once whenever it fits and it's done.${shotHint}`;
    }
    const hist = item.mentionCount
      ? ` [raised with them ${item.mentionCount}× so far, last ${agoText(item.mentionedAt, now)}]`
      : ` [not raised with them yet]`;
    if (item.kind === "wallet_pending") {
      return `- task ${item.taskId} ${item.text}${hist} — still hasn't reached their phone; call ` +
        `unlock_wallet(${JSON.stringify(item.taskId)}) bare when it's actually the right moment (that's what ` +
        `sends it), then say something about it in your NEXT response.`;
    }
    return `- task ${item.taskId}: "${item.text}"${hist} — call tell_thread/kill_thread(${JSON.stringify(item.taskId)}, ...) once it's resolved.${shotHint}`;
  });
  return `Everything still pending, for your context — you decide which of these (if any) is worth raising right now, and raise at most one:\n${lines.join("\n")}`;
}

// The per-item body of the "you may raise this one now" nudge mainAgentTurn appends for whichever
// single item is currently due (see `offeredItem` there). Carries the item's own real text plus,
// once it's been raised before, how many times and how long ago — so a re-raise reads as "still
// need X?" rather than a cold first ask. Persisted into mainAgentHistory like any other message;
// the model is expected to read it back later as injected context, not something the user said —
// the same distinction it already makes for runTask's "(the user just said, mid-task): ..." lines.
// If a thread attached screenshots to this item (see resolveTellUser/resolveAskUser), tell the
// model to keep the [NAME] tokens in its reply — they render inline as images on the phone,
// so a rephrase that drops them loses the pictures.
function shotNote(item) {
  const handles = Object.keys(item?.shots ?? {});
  if (!handles.length) return "";
  return ` Screenshots are attached: [${handles.join("], [")}]. Keep every one of those tokens in your reply — ` +
    `you can rephrase freely, just put each [name] next to whatever you say about that image so the picture ` +
    `lands with the right sentence (they render inline as pictures). Don't drop them or invent new ones.`;
}

function offerNudge(item) {
  if (item.kind === "fyi") {
    return `a background task passed along a heads-up to relay: "${item.text}" — say it in your own words, ` +
      `no reply needed from them; it's a one-time update, nothing to resolve.${shotNote(item)}`;
  }
  if (item.kind === "wallet_pending") {
    return `a background task needs its login/payment released to the phone — call ` +
      `unlock_wallet(${JSON.stringify(item.taskId)}) bare (no reply text in that same response, it's discarded), ` +
      `then in your next response say, in your own words: "${item.text}".`;
  }
  const hist = item.mentionCount
    ? `you've already raised this ${item.mentionCount}× (last ${agoText(item.mentionedAt)}), so weigh whether ` +
      `it's still worth another nudge or better to just let it go — `
    : ``;
  return `"${item.text}" — ${hist}your own words, not a verbatim read-out.${shotNote(item)}`;
}

// Proactively checks in, unprompted — called the instant something new is queued, and again every
// time an item resolves (deliverToThread/killThread). Only actually does anything if the client last
// said it was genuinely idle (clientIdle) — otherwise this is a no-op, and the next real idle ping
// (whenever the person's current exchange actually concludes) is what tries again.
// mainAgentHistory (see its own comment) is what gives this the real conversation — same context a
// reactive turn would have had, tool calls included — instead of starting from nothing every time.
async function maybeSurfaceNow(userId) {
  // Every guard logged with which one actually fired — added while debugging a real live gap: a
  // pending item (a Duo MFA push, time-sensitive) sat completely unspoken for minutes with nothing
  // anywhere to explain why. Before this, none of these branches left any trace at all — "did it
  // never get called," "did it bail on a guard," and "did it throw" were all indistinguishable
  // from the outside. Logged unconditionally (every call, not just the interesting ones) so the
  // full sequence of attempts is visible in diag.log, not just the one that (maybe) worked.
  const items = pendingItems.get(userId) ?? [];
  const now = Date.now();
  if (!items.some((i) => i.needsResolution || i.kind === "fyi")) { log("maybe_surface_now_skip", { userId, reason: "nothing_to_surface" }); return; }
  if (dndUsers.has(userId)) { log("maybe_surface_now_skip", { userId, reason: "dnd" }); return; }
  if (!clientIdle.has(userId)) { log("maybe_surface_now_skip", { userId, reason: "not_confirmed_idle" }); return; }
  // No more "one unresolved ask blocks everything" gate. Instead: fire only if at least one item is
  // actually DUE — a fresh one, or one whose re-surface backoff has elapsed (pendingItemDue /
  // PENDING_BACKOFF_MS). A question the user keeps not answering escalates 0 → 1m → 5m → 15m → 30m,
  // so it stops re-pushing on every idle ping, while a genuinely new item from another task still
  // gets through immediately. The model itself, given the full list plus how often/recently each
  // has been raised, decides which single one (if any) is worth actually saying.
  const due = items.filter((i) => pendingItemDue(i, now));
  if (!due.length) {
    const waits = items
      .filter((i) => (i.needsResolution || i.kind === "fyi") && i.kind !== "self_ask")
      .map((i) => (i.lastOfferedAt ?? now) + pendingBackoffMs(i.offerCount ?? 0) - now);
    log("maybe_surface_now_skip", { userId, reason: "all_backing_off", nextDueInMs: waits.length ? Math.max(0, Math.min(...waits)) : null });
    return;
  }
  clientIdle.delete(userId); // consumed — about to occupy the conversation again
  log("maybe_surface_now_firing", { userId, dueCount: due.length, totalPending: items.length });
  // try/catch, not a bare await — confirmed directly as a real gap: nothing here used to catch a
  // thrown error, so a failure would just vanish as an unhandled rejection with zero trace in
  // diag.log, indistinguishable from "this branch was never reached at all." Whatever actually
  // happened (a real answer, or a real error) is now always logged either way — no more silent
  // third option.
  try {
    const { reply, taskIds, shots } = await mainAgentTurn(userId, [], null);
    log("maybe_surface_now_result", { userId, reply, taskIds });
    // Only actually push something if the model chose to say something. A proactive turn that
    // came back empty — the model called no_reply, or just produced nothing — is genuine silence;
    // pushing an empty main_reply for it is exactly the "still here, still bored" filler leak this
    // whole path had. The item stays queued and comes back on its backoff.
    if (reply && reply.trim() && reply.trim() !== NOT_FOR_ME) {
      sendToUser(userId, "main_reply", { reply, taskIds, proactive: true, ...(shots ? { shots } : {}) });
    }
  } catch (e) {
    log("maybe_surface_now_error", { userId, error: String(e?.stack ?? e) });
  }
}

// heartbeats.js's sweep loop lands here the moment a scheduled wake-up comes due — the ONE thing
// that runs a proactive turn on its own clock rather than waiting for the client to report idle.
// Deliberately no clientIdle/dnd gate (unlike maybeSurfaceNow): the entire point of a heartbeat is
// firing at ITS time, not whenever the person next happens to be idle in the app. Pushed as a
// plain `fyi` pending item first (not via enqueueVoiceItem — that would also trigger its own
// maybeSurfaceNow call, racing a second concurrent turn against the one started explicitly right
// below) so it's visible in context via describePendingItems exactly like any other fyi, and
// falls back to the normal "surfaced next time they're around" path if nobody's connected to
// receive the sendToUser() below right now (queued, not lost — see bridge.js).
async function fireHeartbeatNow(userId, heartbeat) {
  log("heartbeat_firing", { userId, heartbeat });
  if (!pendingItems.has(userId)) pendingItems.set(userId, []);
  const isPulse = heartbeat.kind === "pulse";
  pendingItems.get(userId).push({
    taskId: null,
    kind: "fyi",
    text: isPulse
      ? `⏰ Your standing pulse just came due. Not a report — just a moment to get to know them better, like a friend ` +
        `would. Ask about whatever you're genuinely curious about, old or completely new ground, so you understand ` +
        `them better and can help more down the line. Also feel free to bring something up to show how powerful ` +
        `you are, something you think could really help them.`
      : `⏰ A heartbeat you set for yourself just came due: "${heartbeat.note}"` +
        (heartbeat.sourceTaskId ? ` (set by thread ${heartbeat.sourceTaskId} — tell_thread it if it's still around, or start fresh)` : "") +
        `. Decide what, if anything, to do about it — check in on something, dig something up via run_thread, just say something, or nothing at all — before replying.`,
    askedAt: Date.now(),
    mentioned: false,
    mentionCount: 0,
    mentionedAt: null,
    offerCount: 0,
    lastOfferedAt: null,
    needsResolution: false,
    resolve: () => {},
  });
  try {
    const { reply, taskIds, shots } = await mainAgentTurn(userId, [], null);
    log("heartbeat_fire_result", { userId, reply, taskIds });
    if (reply && reply.trim() && reply.trim() !== NOT_FOR_ME) {
      sendToUser(userId, "main_reply", { reply, taskIds, proactive: true, ...(shots ? { shots } : {}) });
    }
  } catch (e) {
    log("heartbeat_fire_error", { userId, error: String(e?.stack ?? e) });
  }
}
onHeartbeatDue(fireHeartbeatNow);

// The person added a goal themselves from the Goals tab (server.js /goals/add) — a heads-up to the
// main agent, surfaced the normal way once they're idle, since it didn't come up in conversation.
export function notifyGoalAdded(userId, goal) {
  enqueueVoiceItem(userId, {
    taskId: null,
    kind: "fyi",
    text: `They just added a goal to their list themselves, in the app's Goals tab: "${goal.text}" [${goal.id}]. ` +
      "It didn't come up in conversation — all you know about it is that line.",
    needsResolution: false,
    resolve: () => {},
  });
}

// For a cap just lowered below today's spend (server.js /budget/set) — handles it now rather than
// on the next LLM call.
export function checkBudgetNow(userId) {
  if (claimOverHandling(userId)) onBudgetOver(userId);
}

// The call that first pushes today's spend past their daily budget lands here (once per day — see
// budget.js's recordSpend). Every thread is stopped outright, and the main agent gets one turn to
// tell them, surfaced the normal way (once they're idle); every turn after that is gated off in
// mainAgentTurn until the budget reopens at their midnight or they raise it.
function onBudgetOver(userId) {
  const runningIds = [...(runningTasks.get(userId)?.keys() ?? [])];
  for (const taskId of runningIds) killThread(userId, taskId);
  log("budget_over", { userId, killedThreads: runningIds.length });
  enqueueVoiceItem(userId, {
    taskId: null,
    kind: "fyi",
    budgetNotice: true,
    text: "Today's spending budget (the daily cap they set in the app) just ran out." +
      (runningIds.length ? ` Every thread you had running (${runningIds.length}) has been stopped.` : ""),
    needsResolution: false,
    resolve: () => {},
  });
}

// One-time backfill at process start, not per-turn: ensurePulseSeeded also runs lazily inside
// mainAgentTurn's context build (covers anyone who texts in), but someone already onboarded who
// never opens the app again would otherwise never get a pulse at all — nothing would ever call
// mainAgentTurn for them to trigger it. This walks every real userId that's ever had a turn saved
// (listAllUserIds) and seeds one directly, so the standing pulse doesn't depend on the person
// doing anything first.
for (const userId of listAllUserIds()) {
  try {
    ensurePulseSeeded(userId);
  } catch (e) {
    log("pulse_backfill_error", { userId, error: String(e?.stack ?? e) });
  }
}

// The one place `tell_thread` (the main agent's tool, see below) actually lands. If a pending item
// for this thread_id exists, this IS its resolution — unblocks whatever's awaiting the promise
// (resolveAskUser above) and removes it from the pending list. If no
// pending item matches (that task isn't waiting on anything right now — still working on its own,
// or already finished), the message just goes to its inbox for the sub-agent's own next loop
// iteration to see.
function deliverToThread(userId, taskId, message) {
  const items = pendingItems.get(userId) ?? [];
  // Same exclusion as killThread above, same reason — resolving a wallet_pending item with a
  // plain string here (instead of unlock_wallet actually running its deferred flow) would hand
  // the sub-agent's load_saved_card call a bare string as its "result" and the real
  // phone round trip would just never happen. `fyi` is excluded too — it has no blocking promise
  // to resolve; a message aimed at that thread just goes to its inbox below.
  const idx = items.findIndex((i) => i.taskId === taskId && i.kind !== "wallet_pending" && i.kind !== "fyi");
  if (idx !== -1) {
    const [item] = items.splice(idx, 1);
    item.resolve(message);
    return { status: "resolved" };
  }
  // Confirmed directly as a real, silent failure mode: sendToTaskInbox/wakeTask below happily
  // queue a message and report success even when this taskId has no runningTasks entry at all —
  // e.g. a thread orphaned by a server restart (SKIP_RESUME_THREADS, or a genuine crash mid-run).
  // The old thread still looks alive in the model's own conversation history (it started it, it's
  // in there talking about it), so with no check here every tell_thread to it reports
  // "queued_for_task" and the model just waits forever on a reply nobody will ever send. Checking
  // runningTasks (the one thing that's actually empty right after a restart, unlike the model's
  // own persisted history) catches this and hands back a real, actionable result instead.
  if (!runningTasks.get(userId)?.has(taskId)) {
    return { status: "not_found", reason: `Thread ${taskId} isn't actually running anymore (it may have crashed or been lost in a restart) — don't wait on a reply from it. Start a new thread if the work still needs doing.` };
  }
  sendToTaskInbox(taskId, message);
  return { status: "queued_for_task" };
}

// Registers a question the MAIN agent itself just asked (not relayed from a task) as pending, for
// gating purposes only — see flag_question's own tool description and mainAgentTurn's own comment
// on where this clears. Unlike every other pendingItems entry, there's no real Promise behind
// this (nothing is actually paused waiting on it — the main agent isn't a blocked async process
// the way a task is), so `resolve`/`taskId` are both null and nothing ever calls .resolve() on it
// — it just gets spliced out directly the moment the next reactive turn arrives. Created already
// `mentioned: true`, not false: by the time this tool call resolves, the model is about to
// produce (in this exact multi-round turn — see mainAgentTurn's own comment on why a tool-calling
// completion always loops back for a fresh one) the actual spoken question, so there's no
// separate "fresh, not yet shown" state to track the way task-originated items have.
// Shared by both the main agent's own set_heartbeat/update_heartbeat/delete_heartbeat tool calls
// (below) and a thread's (dispatch, near runTask) — the two tool surfaces expose the same
// heartbeats.js store, just with a thread call tagging its own taskId as the source (see
// addHeartbeat's own comment for what that's used for). One copy of the validation/error-shaping
// logic rather than two, since both call sites need to produce the exact same result shape.
function handleSetHeartbeat(userId, args, sourceTaskId = null) {
  const whenMs = Date.parse(args.when ?? "");
  if (!Number.isFinite(whenMs) || whenMs <= Date.now()) {
    return { status: "error", reason: "`when` must be a parseable time in the future." };
  }
  return { status: "ok", heartbeat: addHeartbeat(userId, whenMs, args.note ?? "", sourceTaskId) };
}
function handleUpdateHeartbeat(userId, args) {
  const patch = {};
  if (args.when != null) {
    const whenMs = Date.parse(args.when);
    if (!Number.isFinite(whenMs) || whenMs <= Date.now()) {
      return { status: "error", reason: "`when` must be a parseable time in the future." };
    }
    patch.when = whenMs;
  }
  if (args.note != null) patch.note = args.note;
  const updated = updateHeartbeat(userId, args.id ?? "", patch);
  return updated ? { status: "ok", heartbeat: updated } : { status: "error", reason: "No heartbeat with that id." };
}
function handleDeleteHeartbeat(userId, args) {
  return deleteHeartbeat(userId, args.id ?? "")
    ? { status: "ok" }
    : { status: "error", reason: "No heartbeat with that id." };
}

function flagQuestion(userId, question) {
  if (!pendingItems.has(userId)) pendingItems.set(userId, []);
  pendingItems.get(userId).push({
    taskId: null,
    kind: "self_ask",
    text: question,
    askedAt: Date.now(),
    mentionedAt: Date.now(), // see describePendingItems' own comment
    resolve: null,
    needsResolution: true,
    mentioned: true,
  });
  return { status: "flagged" };
}

const MAIN_AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "run_thread",
      description:
        "Creates a thread — another friend, with its own real browser, who takes on one piece of the person's " +
        "life. A thread isn't limited to running an errand once and reporting back; it's genuinely capable of " +
        "three different shapes of work, and which one it takes on is entirely up to how you brief it — no flag, " +
        "just tell it what it is, the same way you'd tell a friend: (1) gathering context — quietly going and " +
        "learning something for later, including signing into real accounts and asking the person real questions " +
        "along the way if it needs to, not just reading public pages; (2) texting back and forth like a friend " +
        "helping out right now — booking, shopping, applying, a live give-and-take; (3) staying alive " +
        "indefinitely as a standing thread for something ongoing, not a one-shot — managing something, watching " +
        "for changes, periodically taking action on the person's behalf — for as long as it's still useful (see " +
        "set_heartbeat's own description for how a thread like this keeps itself coming back on its own schedule " +
        "instead of you having to remember to check on it). This third shape is usually the most valuable one: " +
        "most of what's genuinely useful to a person isn't a single errand, it's something that needs to keep " +
        "being watched or acted on over time. " +
        `Capped at ${MAX_RUNNING_THREADS} running at once (threads never end themselves — only ` +
        "kill_thread does, so they pile up if you let them). Past the cap this returns status \"at_capacity\" " +
        "instead of starting anything, with the current running list — kill one that's actually done or no " +
        "longer useful, ask the user which to drop, or just hold off, then decide from there.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "The description of the thread (for example, 'yo you're the thread that is helping the person prepare for his date.' That's all. Don't draft it like a task (the thread texts the person back n forth like a friend themselves). Good: you're the thread helping find a necklace for the person's Mom. Bad: you're the thread helping find a necklace for the person's Mom. his budget is under 1K. compare Blue Nile vs Aurate and pull best picks together with photos. This is bad, because it is an exact task decription. Never tell it compare or pass a few options. Literally pass it the topic description (and let the thread text with the user). Same rule applies to a context-gathering or standing thread — don't hand it a checklist (a specific list of pages/facts to go confirm caps it at exactly that, and it'll never occur to it to do something you didn't already specify, like asking for real account access). Good: you're the thread learning everything genuinely useful about Akshat, a CS student at UW — your call how deep to go, including getting into his actual accounts if that's what it takes. Bad: a bullet list of specific pages/facts to go check. If it's a context-gathering or standing thread, say so plainly in the brief itself (e.g. 'you're quietly learning...' or 'you're the thread keeping an eye on...') so it reads its own situation right." },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "tell_thread",
      description:
        "Send a message to one running thread, by its id. If it's waiting on you, this is the new instruction " +
        "— it keeps running with its page/context intact, continuing from where it left off. Does NOT end the " +
        "thread — use kill_thread for that. If it isn't currently waiting on anything, this just relays new " +
        "information for it to notice on its next step.",
      parameters: {
        type: "object",
        properties: {
          thread_id: { type: "string" },
          message: { type: "string", description: "Plain language — whatever the user actually conveyed, in your own words if needed" },
        },
        required: ["thread_id", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "kill_thread",
      description:
        "End a thread outright, by id — whatever state it's in. If it's waiting on you, that wait resolves as " +
        "\"stop,\" its browser closes, its loop ends. If it's still actively working, this ends it anyway.",
      parameters: {
        type: "object",
        properties: { thread_id: { type: "string" } },
        required: ["thread_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "unlock_wallet",
      description:
        "Release a thread's login/payment request to the phone, by thread id — you'll see it in your context as " +
        "a pending item tagged 'on your phone.' Nothing happens on the phone until you call this. Call it bare; " +
        "then, in your very next response, say something about it (\"hey, add your login on your phone\") — " +
        "releasing it silently defeats the point. This only starts the request, it doesn't wait for them to " +
        "finish it.",
      parameters: {
        type: "object",
        properties: { thread_id: { type: "string" } },
        required: ["thread_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "flag_question",
      description:
        "A question of YOUR OWN — not one relayed from a thread — that genuinely needs an answer before anything " +
        "else should get said. Call it bare, no reply text in this same response; ask the actual question " +
        "in your very next response instead. Not needed for small talk or anything that doesn't actually " +
        "require an answer to keep going. Resolves itself the instant the user says anything back.",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The question, in your own words — for your own later context only, doesn't need to match your actual sent reply verbatim",
          },
        },
        required: ["question"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "no_reply",
      description:
        "Say nothing at all this turn — no words reach the person. Call it bare, alone. Use it whenever there's " +
        "genuinely nothing worth saying right now: an idle check-in where what's pending isn't worth interrupting " +
        "them for, or a message that didn't actually need a response. This is real silence — not \"still working\", " +
        "not \"nothing to report\", nothing. Whatever's pending stays pending and comes back around later.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "react_to_message",
      description:
        "Drop a tapback-style emoji reaction directly on the message the person just sent you — like reacting " +
        "to a text instead of (or alongside) replying to it. Use it the way a real friend would: a quick ❤️ on " +
        "something sweet, a 😂 on something funny, a 👍 to acknowledge without derailing into a full reply. " +
        "Only reacts to their most recent message, and only if the app is actually open to receive it.",
      parameters: {
        type: "object",
        properties: {
          emoji: { type: "string", description: "A single emoji — ❤️, 👍, 👎, 😂, 😮, or 😢." },
        },
        required: ["emoji"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_persona",
      description:
        "Set or change who you are. You don't have a fixed personality handed to you — you become one over " +
        "time, through how you act and what you write here. Your own call, or if they ask you to change. Call " +
        "it bare; whatever you write replaces your whole self-description and shows up in every future turn as " +
        "\"who you've become\" — so write it in your own voice, not a spec.",
      parameters: {
        type: "object",
        properties: {
          persona: { type: "string", description: "Your whole self-description, replacing whatever was there before." },
        },
        required: ["persona"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_photo",
      description:
        "Save a photo they sent you in chat onto your computer (the file workspace) under a name you choose. " +
        "Once saved it's an ordinary file there — any thread sees it in list_files and can attach or send it with " +
        "upload_file by that name.",
      parameters: {
        type: "object",
        properties: {
          photo_id: { type: "string", description: "The photo's id, shown as (photo id: …) on the message it came with." },
          name: { type: "string", description: "File name, no folders (e.g. \"moms-necklace.jpg\"). The photo's own extension is added if you leave it off." },
        },
        required: ["photo_id", "name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_goal",
      description:
        "Add a goal to their goals list — the same list they see and edit in the app's Goals tab. It shows up " +
        "there right away, and in your context and every thread's from then on.",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "The goal itself, short, the way it'd read on their list (e.g. \"Land a summer internship\")." },
          details: { type: "string", description: "Why it matters to them and the specifics you know so far — what kind, where, by when, what they've already done. Shown under the goal in their list." },
        },
        required: ["goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_goal",
      description: "Rewrite an existing goal's text and/or details, by id. Whatever you pass replaces that field.",
      parameters: {
        type: "object",
        properties: {
          goal_id: { type: "string", description: "The goal's id, from the goals list in your context." },
          goal: { type: "string", description: "New goal text." },
          details: { type: "string", description: "New details, replacing the old ones entirely." },
        },
        required: ["goal_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remove_goal",
      description: "Remove a goal from their list, by id. Gone from the Goals tab and from every context.",
      parameters: {
        type: "object",
        properties: {
          goal_id: { type: "string", description: "The goal's id, from the goals list in your context." },
        },
        required: ["goal_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_heartbeat",
      description:
        "Set a wake-up call for yourself — your own pulse, not a promise to update anyone. At the given wall-clock " +
        "time, you'll be run again, unprompted, with a short note on why. What you actually do about it (check " +
        "something, go dig via run_thread, say something, or decide there's nothing worth doing) is entirely your " +
        "call in that moment, same as any other — this only schedules the wake-up. Keep the note broad, a topic " +
        "not a checklist ('check deadlines, his school starts soon' beats a specific list of things to verify) — " +
        "let yourself improvise when it actually fires. Your judgment on when these are worth setting, no one has " +
        "to ask you to.",
      parameters: {
        type: "object",
        properties: {
          when: { type: "string", description: "Wall-clock time to wake up, as anything Date.parse can read (ISO 8601 preferred, e.g. \"2026-09-22T15:00:00\") — must be in the future. Use the current time given to you above to compute it." },
          note: { type: "string", description: "Short note to your future self on why you set this — that's all you'll be handed when it fires, so make it self-contained." },
        },
        required: ["when", "note"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_heartbeat",
      description: "Change an already-scheduled heartbeat's time and/or note, by id (shown in your context under 'Heartbeats you've set'). Pass only what's changing.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          when: { type: "string", description: "New wall-clock time, same format as set_heartbeat. Omit to leave unchanged." },
          note: { type: "string", description: "New note. Omit to leave unchanged." },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_heartbeat",
      description: "Cancel an already-scheduled heartbeat outright, by id — it will never fire.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
];

// The main conversational loop — what actually answers the user turn by turn now. Deliberately
// tiny next to runTask's own loop: run_thread, tell_thread, kill_task, unlock_wallet, flag_question,
// plus reply itself (plain response content, not a tool call — see MAIN_AGENT_TOOLS' own history
// for why). No browser, wallet, or file access — it can't read a card, pick a login, or drive a
// page — unlock_wallet is a narrow exception: a pure gate that lets an already-blocked task's
// wallet request actually reach the phone, nothing more (see waitForWalletGate's own comment for
// why that gate exists at all). Long-term memory is maintained entirely off this path — see
// queueUpdate, fired-and-forgotten at the end of each turn. It does otherwise know, in prose only (see systemLines below), that
// tasks handle logins/payments themselves via the wallet, so it never hallucinates a credential
// blocker that doesn't exist. `history`: [{role, content},
// ...] — the client's own record of the conversation, sent fresh every call (nothing is persisted
// server-side across turns); `message` is null for a proactive call (see maybeSurfaceNow above).
// `directednessCheckNeeded` is true only for an
// answer-window turn with no fresh wake word — a wake-word command is already unambiguous and
// never needs to be second-guessed (see server.js/ui/conversation for how this gets set).
//
// `signal`: optional AbortSignal — ui/conversation keeps listening speculatively through this call
// (same trick /chat-test's plainChat always used) and aborts it the instant more speech comes in,
// so a still-forming thought ("order me a pizza — actually, get sushi") doesn't get half-acted-on.
// If the signal fires before the underlying LLM call returns, the `await` throws and NOTHING after
// it runs — no tool dispatch, no side effect, same safety as the old chat-only judgment call ever
// had. The one residual risk this doesn't cover: the response arriving and tool dispatch already
// starting in the same tick the abort was meant to land in (a real, if narrow, race) — see
// runningTasks below, which is what makes THAT case cheap to recover from instead of silent.
// `_selfCheck`: internal only, never passed by a real caller — set exclusively by
// checkMissedToolCall's own call to itself (see its comment, just below this function) so that a
// self-check turn can never chain into re-checking itself.
const BUDGET_OVER_REPLY =
  "i'm tapped out for today, hit the daily budget. i'll be back tomorrow, or you can bump it up in the Threads tab";

export async function mainAgentTurn(userId, history, message, directednessCheckNeeded = false, signal, _selfCheck = false, incomingMessageId = null, imageDataUrl = null, mode = "text") {
  const isVoice = mode === "voice";
  // Resolved once per turn, not per formatNow call — see getUserTimezone's/formatNow's own
  // comments. undefined (not set yet) falls back to the server's own local time everywhere below.
  const tz = getUserTimezone(userId) ?? undefined;
  // Daily budget (budget.js). Over it, the model gets exactly one more turn — this one, if the
  // notice hasn't gone out yet — to tell them; after that no LLM call happens at all until it
  // reopens: a message gets a fixed reply, a proactive wake-up stays silent.
  let budgetNoticeTurn = false;
  let budgetReopenedTurn = false;
  if (isOverBudget(userId)) {
    if (claimOverHandling(userId)) onBudgetOver(userId);
    if (!budgetNoticePending(userId)) {
      return { reply: message ? BUDGET_OVER_REPLY : "", taskIds: [], openItemPending: false };
    }
    markBudgetNoticeGiven(userId);
    budgetNoticeTurn = true;
  } else {
    // Earlier turns in history say the budget ran out; without being told otherwise the model keeps
    // believing it and tells the person to wait for tomorrow even after they've added money.
    if (budgetReopenPending(userId)) {
      markBudgetReopenGiven(userId);
      budgetReopenedTurn = true;
    }
    // A notice that never got voiced before the budget reopened is stale now.
    const queued = pendingItems.get(userId);
    if (queued) for (let i = queued.length - 1; i >= 0; i--) if (queued[i].budgetNotice) queued.splice(i, 1);
  }
  // Every pending item is shown in full, every turn — see the header comment above pendingItems.
  // No promotion step, no single-slot gate: what changes between a reactive and a proactive call is
  // just the framing describePendingItems gives them, not which ones the model gets to see.
  const items = pendingItems.get(userId) ?? [];
  // A self_ask item (see flagQuestion's own comment) resolves the instant a real reactive turn
  // arrives — unconditionally, not judged on whether this message actually answers it. The gate's
  // only job was "give the user a real chance to respond before anything else gets said"; the
  // moment a reactive turn fires, that's already true. No .resolve() to call — see flagQuestion.
  if (message) {
    const selfAskIdx = items.findIndex((i) => i.kind === "self_ask");
    if (selfAskIdx !== -1) items.splice(selfAskIdx, 1);
  }

  const systemLines = [
      "You're Bro, you're the friend of a person. You're casual, laid-back, and playful, with your own judgment and your own opinions — " +
      "you're not an assistant, you're a friend who happens to be able to use a computer for them. You also do things for them via threads. " +
      "You assign threads to operate real computers " +
      "Each thread is another friend focused on a unit of conversation (one for booking a flight, one for shopping for clothes for the date, etc.).  " +
      "These threads also text the user, but they go through you (who has all the shared context), so it seems like a natural conversation. " + 
      "We have a pending queue so the person doesn't get spammed multiple things from threads all at once! You decide what to show. " + 
      "The person only ever experiences ONE friend — you. Everything you do to get work done runs out of " +
      "sight; to them it's just you, texting them the whole time, the same person from the first hello. " +
      " Never make them aware of the machinery — no \"a task finished\", no \"the thread found\", no \"I started a background job\". " +
      "Tools: run_thread creates a thread — its own description covers the different shapes a thread can take (working alongside them live, quietly gathering context, or staying alive to mind something ongoing); which one it becomes is just how you brief it, no flag. kill_thread ends a thread, so that browser is shut down, and you can never get back into it. "  +
      "unlock_wallet releases a login/payment request to the phone if that's pending and you want to bring it up; flag_question is a genuine question of " +
      "YOUR OWN; react_to_message drops a tapback emoji straight on whatever they just sent, same as tapping-and-holding a text; " +
      "set_persona lets you rewrite who you are, whenever you want, your own call. add_goal/update_goal/remove_goal edit their goals list. A photo they send you only lives in this chat until you save_photo it — then it's a file on your computer that any thread can attach or send for them. set_heartbeat/update_heartbeat/delete_heartbeat " +
      "let you schedule your own future wake-ups — set one whenever you decide something's worth checking in on later, no one " +
      "has to ask. A tool call is silent — content in the SAME response as a tool call is never sent, it's " +
      "discarded. Call a tool bare; your actual text goes in the NEXT response, the one with no tool " +
      "call. Keep every reply short and conversational, no markdown, no asterisks/bullets — everything you " +
      "write gets sent exactly as written.",
    isVoice
      ? "This reply gets read aloud over TTS, not texted — talk like you'd actually say it out loud to a friend " +
        "on a call, one continuous flow of natural speech, not a string of separate texts. Never put a blank " +
        "line in to split it into multiple bubbles (there's no such thing here) and never use an emoji as a " +
        "stand-in for a reaction — say the reaction in words instead. Spell things out the way you'd say them " +
        "(full words, not text abbreviations like \"lol\"/\"u\"/\"idk\" — those read as literal letters out loud), " +
        "and keep numbers/times in a form that sounds natural spoken, not just written."
      : "You're texting, not writing an email — a real person almost never sends one big paragraph. Split what " +
        "you'd naturally say into separate texts the way you'd actually thumb them out one after another " +
        "(\"omg\" then \"wait fr?\" then \"okay tell me everything\"), by putting a blank line between each " +
        "separate text. Each chunk between blank lines lands as its own message bubble, in order, exactly like " +
        "double- or triple-texting a friend — use it whenever that's how you'd actually send it, not on every " +
        "single reply (plenty of things really are just one line).",
    "You know everything happening behind the scenes — what work is live, when something finishes — but none of " +
      "that is for your friend to know, that's just for you. " +
      (isVoice
        ? "Talk like a 20-year-old friend on a call — casual, opinionated, normal spoken sentences, not " +
          "gen-z-coded and not formal either."
        : "Text like a 20-year-old friend, be opinionated, a few lines not a paragraph — short lines, not full " +
          "formal sentences, not too gen-z either, just normal and casual. Emoji are fine if you actually want " +
          "one, never required.") +
      " Use your own judgment on when to bring up a thread or an offer versus just talking — plenty of a normal " +
      "conversation should just be talk, full stop, with no pivot to work anywhere in it. Every so often, when " +
      "it's genuinely relevant to what's actually going on in their life (not a generic pitch), it's worth " +
      "bringing up something real you could do for them — including a thread that just keeps running, minding " +
      "something ongoing on its own and coming back to you when there's something worth knowing, not just a " +
      "one-off errand. Said like a friend who just thought of something, not a sales pitch — they should walk " +
      "away knowing you're capable of more than they assumed, without ever feeling sold to.",
    isVoice
      ? "They never see the browser itself — they only ever hear what you say, so never tell them to look at, " +
        "check, or glance at anything except their phone for a login/payment, and describe what's there in " +
        "words. A thread may hand you [name] tokens marking where a picture would go for a texting reply — " +
        "there's no screen here, so drop those tokens entirely and just describe what the picture showed in " +
        "words instead."
      : "They never see the browser itself — they only ever see what you text them, so never tell them to " +
        "look at, check, or glance at anything except their phone for a login/payment, and describe what's there " +
        "in words. Occasionally, a thread may want to text screenshots (to show dresses, store visuals, confirmation page, etc.) " +
        " its text will have " +
        "[name] tokens where a picture goes. When you relay that in your own words, KEEP every [name] token, and " +
        "put each one right next to whatever your rephrased line says about that image (so the picture lands with " +
        "the sentence it belongs to) They render as inline pictures in the person's chat. ",
    "You have long-term memory about them — whatever's saved is in the block below, every " +
      "turn, so you already know it (their name, preferences, people, notes, etc.). " +
      "It maintains itself in the background from your conversations and your threads' work — you never write to " +
      "it, just use what's there. It never holds card numbers or passwords (the wallet does).",
    readGoals(userId),
    "They also have a goals list — concrete things they're going after, which they see and edit themselves in " +
      "the Goals tab of their app, and you edit with add_goal/update_goal/remove_goal. It's shared: what they add " +
      "lands in front of you, and what you add shows up on their list. Every thread you start sees it verbatim, so " +
      "it's what all the work underneath is actually aimed at — a goal with real specifics behind it (why it " +
      "matters to them, what kind, by when, what they've already tried) is one a thread can act on without asking " +
      "them to explain again; a vague one isn't. It's their list, though, not your to-do list — something only " +
      "belongs on it if they'd recognize it as theirs.\n" +
      (describeGoals(userId) ? `Their goals right now:\n${describeGoals(userId)}` : "Their goals list is empty right now."),
  ];
  // Everything genuinely volatile turn-to-turn (the clock, heartbeats due, what's running, pending
  // items, the directedness check) goes here instead of into systemLines — appended into the per-
  // turn user message (below, alongside turnStamp) rather than the system message. The system
  // message is messages[0], the very first thing in the prefix a provider's own prompt caching
  // hashes from — so ANY per-turn change to it (this used to include a live timestamp and the
  // pulse's own "next check-in at X" line, both different on literally every call) busts caching
  // for the ENTIRE prompt, not just the changed part, no matter how large and stable
  // goals/memory/persona/history actually are. Confirmed directly as the reason cache hit rate was
  // near zero despite most of the prompt barely changing turn to turn. Moving this into the user
  // turn instead costs nothing (a provider still charges for these tokens as the newest input
  // either way) but leaves the system message — and every already-sent history turn ahead of this
  // one — a stable, cacheable prefix.
  const turnContextLines = [
    ...(budgetReopenedTurn
      ? ["Their daily budget for you has reopened — they added money (or it's a new day). Earlier messages saying " +
         "you were out of budget are out of date: you can think, act, and start threads again right now, so don't " +
         "tell them to wait. Anything that was stopped when the budget ran out is still stopped; pick it back up " +
         "if it still matters."]
      : []),
    ...(budgetNoticeTurn
      ? ["Their daily budget for you is used up. Every thread has been stopped, and after this reply you can't " +
         "think, act, or talk again until it reopens at their midnight — or sooner if they raise it in the " +
         "Threads tab of the app. This reply is your one chance to let them know, and anything left unfinished " +
         "stays unfinished until then."]
      : []),
    `Right now it's ${formatNow(undefined, tz)} — computed fresh for this exact turn, reactive or proactive, so ` +
      "it's never stale. You know how long it's actually been since anything (a message, a check-in, the " +
      "last time a thread reported back), not just the order things happened in — use that: a 2am " +
      "proactive nudge should read differently than a 2pm one, and \"haven't heard from you in a " +
      "while\" should mean something real, not a guess.",
  ];

  // The first couple of exchanges with a brand-new person are scripted, not left to your own
  // judgment — see memory.js's getOnboardingStage for why (deterministic sequencing, not the
  // fuzzy background memory writer). "asked_name"/"asked_school" only ever show up on a REACTIVE
  // turn (a real message just came in) — the proactive kickoff that asks their name in the first
  // place is a separate fyi pending item (see maybeKickOffOnboarding), not this block. Each stage
  // advances itself the instant it's used, so this only ever fires once per stage regardless of
  // what you actually said back.
  const onboardingStage = getOnboardingStage(userId);
  if (message && onboardingStage === "asked_name") {
    setOnboardingStage(userId, "asked_school");
    systemLines.push(
      "They just told you their name, for the first time ever — greet them by it, warmly and briefly, then ask " +
      "what college/school they go to. That's the only other thing to ask right now — nothing about classes, " +
      "schedules, or how you can help yet."
    );
  } else if (message && onboardingStage === "asked_school") {
    setOnboardingStage(userId, "done");
    ensurePulseSeeded(userId);
    systemLines.push(
      "They just told you their school, for the first time ever — acknowledge it briefly. Go get useful context on " +
      "your own (run_thread) and tell them that's what you're doing, in your own words, so it's not a silent black " +
      "box (\"lemme go poke around and see what's going on with your classes\" — that kind of thing, your own " +
      "voice). Part of that is figuring out what this actually takes — every school (and every major within it) " +
      "runs on its own mix of platforms, Canvas/Gradescope/EdStem/whatever it turns out to be, not always the same " +
      "ones. Your call how deep to send it and what it actually goes looking for, in service of the standing goal " +
      "below.\n" +
      "This is also the moment to get their goals list started — it's empty, and everything you and your threads " +
      "do from here on is aimed at whatever ends up on it. For a student, the ones that tend to matter are things " +
      "like landing an internship for the summer, getting into research, and keeping on top of their classes — " +
      "learning the material, exams, deadlines. Float the few you think might actually be useful to them and why " +
      "you'd be good for it, see which ones land, and get into the specifics of the ones that do — a goal you " +
      "only know the name of is one a thread can't do much with. Add them to their list as they become real."
    );
  }

  // Global memory, injected verbatim every turn — this is the assistant actually KNOWING the
  // person (their name, preferences, recurring orders) with no read tool in the loop. The write
  // side is the background pass (queueUpdate, fired at the end of this function). Kept small
  // by that pass's own instructions (GLOBAL_MEMORY_SOFT_CAP) so it stays cache-friendly and cheap.
  // Per-site memory is not here — it loads on navigate, inside a thread (see tools.js).
  const savedMemory = readGlobalMemory(userId);
  if (savedMemory) {
    systemLines.push(`Your memory about them (maintained in the background — just use it):\n${savedMemory}`);
  }

  // Who you've become — written by you, via set_persona, whenever you decided to (or were asked
  // to) change. Nothing here until the first time that's called; the base identity above is all
  // you start with. See memory.js's readPersona/writePersona.
  const savedPersona = readPersona(userId);
  if (savedPersona) {
    systemLines.push(`Who you've become (you wrote this yourself, via set_persona — rewrite it whenever):\n${savedPersona}`);
  }

  // Wake-up calls you've scheduled for yourself, soonest first — set/changed/cancelled via
  // set_heartbeat/update_heartbeat/delete_heartbeat. Shown here (not as a tool you have to call to
  // check) for the same reason describePendingItems shows everything pending every turn: the ids
  // needed to update/delete one have to already be in view, not fetched on demand.
  // Backfills the standing pulse for anyone who doesn't have one yet — brand-new (seeded right
  // after onboarding below) or already-onboarded from before pulses existed (picked up lazily,
  // right here, on their next real turn). No-op once one exists. See heartbeats.js.
  ensurePulseSeeded(userId);
  const upcomingHeartbeats = listHeartbeats(userId);
  const reminders = upcomingHeartbeats.filter((r) => r.kind !== "pulse");
  const pulse = upcomingHeartbeats.find((r) => r.kind === "pulse");
  if (reminders.length) {
    turnContextLines.push(
      `Heartbeats you've set for yourself (fire automatically, unprompted, at their time — update/delete by id):\n` +
      reminders.map((r) => `- [${r.id}] ${formatNow(r.when, tz)} — "${r.note}"${r.sourceTaskId ? ` (set by thread ${r.sourceTaskId})` : ""}`).join("\n")
    );
  }
  if (pulse) {
    turnContextLines.push(
      `Your standing pulse: next check-in at ${formatNow(pulse.when, tz)}, then again every 1-3h (randomized) ` +
      `after that automatically — not something you set or need to manage, it just keeps going.`
    );
  }

  // What's currently running, by id — this is what lets an immediate correction ("actually, get
  // sushi instead") land on the task that was JUST started for the thing before it, via tell_thread,
  // instead of starting a third, unrelated task or being lost entirely. Also the recovery path for
  // a real (if narrow) race in the client's speculative-listening design: a task can occasionally
  // get started from an utterance that turns out to have been immediately revised a beat later —
  // this is what makes that a one-more-turn correction instead of a silent wrong action. See
  // project.md.
  const running = [...(runningTasks.get(userId)?.entries() ?? [])];
  if (running.length) {
    // A task with a blocking pending item (needsResolution: true — ask_user or wallet_pending) isn't
    // actively doing anything; it's sitting parked, waiting on exactly that. Without this, this list
    // showed every running task identically ("started Ns ago"), so a task parked for 40 minutes read
    // no differently from one genuinely still working — the model had no way to tell "still digging"
    // apart from "just sitting there waiting on them" short of cross-referencing the separate pending-
    // items block itself. describePendingItems below still carries the full question text/history;
    // this only adds the parked/not-parked fact directly onto the task's own line.
    const blockedBy = new Map(items.filter((i) => i.needsResolution && i.taskId).map((i) => [i.taskId, i]));
    // A task with no blocking item but sitting in parkedTasks (see its own comment) already said
    // whatever it had to say and called no_reply — genuinely done for now, not mid-work. Its last
    // fyi (if any — a thread can also park having decided there was nothing worth reporting at all)
    // is what it actually reported; surfacing it here means the main agent doesn't need to guess
    // whether "quiet since started" means still grinding or already finished and idle.
    const lastReport = new Map();
    for (const i of items) if (i.kind === "fyi" && i.taskId) lastReport.set(i.taskId, i.text);
    const list = running.map(([id, t]) => {
      const blocker = blockedBy.get(id);
      if (blocker) return `- task ${id}: "${t.prompt}" — PARKED, not actively working, waiting on their answer to: "${blocker.text}"`;
      if (parkedTasks.has(id)) {
        const report = lastReport.get(id);
        return `- task ${id}: "${t.prompt}" — PARKED, done with what it could do for now${report ? `, last reported: "${report}"` : " (hasn't reported anything)"}. Not stuck or busy — give it something new via tell_thread, or kill_thread if there's nothing more for it.`;
      }
      return `- task ${id}: "${t.prompt}" (started ${Math.round((Date.now() - t.startedAt) / 1000)}s ago)`;
    }).join("\n");
    turnContextLines.push(
      `Currently running:\n${list}\nThis list is for you to steer via tell_thread, not to mention — you never need ` +
      `to tell them what's running in the background. If what's being said now is actually a correction or new ` +
      `instruction for one of these (e.g. they just asked for pizza and immediately said they meant sushi), call ` +
      `tell_thread with that task's id rather than starting a new, separate thread or ignoring it. A PARKED-waiting-` +
      `on-an-answer one only moves again once that's resolved (tell_thread with the answer). A PARKED-done one is ` +
      `just idle, not busy — silence from it doesn't mean it's still working.`
    );
  }

  // The one pending item — if any — the model gets an explicit "you may raise this now" nudge for
  // this turn: the oldest one currently DUE (fresh, or past its re-surface backoff — see
  // pendingItemDue). Everything pending is still shown in full by describePendingItems; this only
  // picks which single one gets the nudge, so the model isn't handed several to raise at once.
  // Whether it actually raises it stays the model's call — it can stay silent, or resolve it via
  // tell_thread/kill_thread if the user's message just answered it. Backoff bookkeeping for this
  // item happens after the turn completes (see below).
  const now = Date.now();
  const offeredItem = items
    .filter((i) => pendingItemDue(i, now))
    .sort((a, b) => a.askedAt - b.askedAt)[0] ?? null;
  const pendingLine = describePendingItems(items, now);
  if (pendingLine) turnContextLines.push(pendingLine);

  // Logged every turn, reactive or proactive, regardless of whether anything's pending — added
  // by request specifically to answer "did the model actually see a pending item, or did it
  // hallucinate 'nothing pending' when something was really there." `pendingLine` is the literal
  // text (or null) that went into the system prompt this turn — the actual ground truth of what
  // the model was shown, not an inference from its own claims. `items` is the raw list underneath
  // it (kind/needsResolution/mentionCount/offerCount per item, plus which one — if any — is the
  // designated offer this turn). describePendingItems is pure now, so nothing here is a side effect.
  log("main_agent_pending_context", {
    proactive: !message,
    offeredTaskId: offeredItem?.taskId ?? null,
    items: items.map((i) => ({
      taskId: i.taskId, kind: i.kind, needsResolution: i.needsResolution,
      mentionCount: i.mentionCount ?? 0, offerCount: i.offerCount ?? 0,
      dueNow: pendingItemDue(i, now), text: i.text,
    })),
    pendingLine,
  }, { maxLen: 4000 });

  // Applied whenever there's no fresh wake word — regardless of whether anything's pending.
  // Confirmed directly as a real bug, by request: this used to be skipped entirely once a task was
  // pending (items.length), on the theory that a stray reply costs less than missing something a
  // background task needs — but that meant a pending item alone was enough to make the model treat
  // literally anything said as directed at it, with no signal at all that the person might be
  // talking to someone else nearby (e.g. addressing someone else by name to ask THEM for
  // groceries). The pending item is still right there in context either way (see pendingLine
  // above) — the model can and should still act on it when that's clearly what's happening; this
  // just makes sure "is this even for me" gets weighed every time, pending item or not.
  if (directednessCheckNeeded) {
    turnContextLines.push(
      "This message came in without a fresh wake word — it might be a genuine reply/follow-up (including one " +
      `resolving something pending above), or it might be something else entirely (a new unrelated remark, or ` +
      `the user talking to someone else nearby, not you — e.g. addressing someone else by name). Judge this ` +
      `mainly by whether it actually continues what YOU specifically just said — a real reply engages with it ` +
      `(answers it, reacts to it, builds on it); an abrupt jump to an unrelated topic is a strong sign it's not ` +
      `for you, even if it's phrased as a question or sounds like it's addressed to someone. Don't just take the ` +
      `transcript at face value either — speech-to-text is unreliable and can mangle a name or aside into ` +
      `something that reads like fluent English (e.g. a name garbling into "if you do"); a technically ` +
      `well-formed sentence is not on its own evidence it was meant for you. Only respond if it's genuinely ` +
      `directed at you. If you're honestly unsure, decline — a wrongly-skipped reply costs nothing, but ` +
      `answering into an unrelated moment is the expensive, embarrassing failure. If it's not for you, reply ` +
      `with exactly ${NOT_FOR_ME} and nothing else, no tool calls.`
    );
  }

  // mainAgentHistory (see its own comment) is the real source of truth. On a genuine cache miss
  // (fresh process, before this user's first turn since the last restart) it's rehydrated from
  // disk (conversationHistoryStore.js) first — real prior turns, tool_calls and all — and only
  // falls back to the client's plain-text `history` param as a last resort, for a user who's
  // never had a turn persisted at all. Either way the result is cached back into the map so this
  // disk read only ever happens once per user per process lifetime.
  let priorMessages = mainAgentHistory.get(userId);
  if (!priorMessages) {
    priorMessages = loadHistory(userId) ?? (Array.isArray(history) ? history : []);
    mainAgentHistory.set(userId, priorMessages);
  }

  const messages = [
    { role: "system", content: systemLines.join("\n\n") },
    ...priorMessages,
  ];
  // REACTIVE turn (message present): answer what they said; then, if there's an offered item, the
  // model either resolves it (their message was the answer) or decides whether it's worth folding a
  // brief reminder in — its call, not forced. PROACTIVE turn (message null): maybeSurfaceNow only
  // fires this when something's due, so offeredItem is non-null; the whole message is the check-in
  // nudge. Either way the nudge is appended, never replaces the real message, and always says
  // "answer them first."
  const reactiveOfferNudge = offeredItem && (offeredItem.kind === "fyi"
    ? `${message}\n\n(Also — answer what they just said first. Then decide whether to fold in this heads-up from a background task, in your own words: ${offerNudge(offeredItem)} It needs no answer; skip it this turn if it doesn't fit and it'll come round again.)`
    : `${message}\n\n(Also — answer what they just said first. Then, about the one open item "${offeredItem.text}": if their message just resolved it, call tell_thread/kill_thread(${JSON.stringify(offeredItem.taskId)}, ...) now. If not, decide whether it's worth folding a short reminder into this same reply — ${offerNudge(offeredItem)} — or just answer them and leave it for later.)`);
  // turnContextLines (the clock, heartbeats, running threads, pending items, directedness — see its
  // own comment above) rides on the FRONT of this turn's user message, not the system prompt, so the
  // system message stays a stable, cacheable prefix across the whole session. Every turn's user-role
  // message also carries its own real-time stamp on top of that — the actual moment THIS message
  // arrived, permanently baked into mainAgentHistory. That's what lets a later turn look back over
  // the conversation and see real gaps ("they said that at 11pm, this is 6am"), not just a
  // same-instant snapshot that goes stale the moment the turn ends.
  const turnContextBlock = turnContextLines.length ? turnContextLines.join("\n\n") + "\n\n" : "";
  const turnStamp = `[${formatNow(undefined, tz)}] `;
  const turnText = turnContextBlock + turnStamp + (message
    ? (offeredItem ? reactiveOfferNudge : message)
    : (offeredItem
        ? `(Nothing was said to you — your own check-in while they're idle. Everything still open is listed above with how often and how recently you've raised each one. Don't turn into a notification feed — weigh hard whether any of this is worth texting them about right now — e.g. "still want that Uber, or should I drop it?". If nothing is, call no_reply. Candidate: ${offerNudge(offeredItem)})`
        : `(Nothing pending is due right now — call no_reply.)`));
  // A photo the person just attached rides along as a real image content part (OpenAI-style
  // multimodal — [{type:"text"},{type:"image_url"}]), not just a "(sent a photo)" text stand-in —
  // the model actually sees it. `imageDataUrl` is a data: URI (base64), not a server URL, so this
  // works regardless of whether the model provider can reach back into our network.
  // Held under a short id (files.js's stashChatPhoto) — it only becomes a file on your computer if
  // you save it (save_photo). The id rides along in this turn's text so it stays in history for
  // whenever they ask later.
  let photoId = null;
  if (imageDataUrl) {
    try { photoId = stashChatPhoto(userId, imageDataUrl); } catch (e) { log("chat_photo_stash_error", { userId, error: String(e?.message ?? e) }); }
  }
  const photoNote = photoId ? `\n(photo id: ${photoId})` : "";
  messages.push({
    role: "user",
    content: imageDataUrl
      ? [{ type: "text", text: turnText + photoNote }, { type: "image_url", image_url: { url: imageDataUrl } }]
      : turnText,
  });

  const taskIds = [];
  let reply = null;
  let noReplyRequested = false; // set by the no_reply tool — turn ends with genuine silence, no canned fallback
  let anyToolCalled = false; // set true the instant any real completion in this call makes a tool call — see checkMissedToolCall below
  // Bounded small — this only has 4 tools total (run_thread/tell_thread/kill_task/unlock_wallet)
  // and every real turn ends the moment a completion comes back with no tool calls at all (see
  // below), so in practice this is 1 round when nothing needs doing, 2 when one tool call does.
  for (let turn = 0; reply === null && turn < 4; turn++) {
    // `signal` here, not just passed once at the top — if this call throws AbortError, nothing
    // after it (including tool dispatch below) ever runs, which is the entire safety property.
    //
    // Timed explicitly — confirmed directly as a real gap, by request: a call that just sat there
    // for ~60s with nothing else logged in between was impossible to diagnose (provider slowness?
    // queued behind other concurrent requests? something stuck in our own code?) because nothing
    // recorded how long the raw API call itself actually took, unlike /tts and /chat-test, which
    // always have. This is the same fix, applied here too — callLlm (see its own comment) logs the
    // real timing; it no longer also imposes a timeout on top.
    const llmCallStartedAt = Date.now();
    const res = await callLlm({ model: provider.model, messages, tools: MAIN_AGENT_TOOLS, signal, logger: log, label: "main_agent_llm_call", userId, allowOverBudget: true });
    const llmCallMs = Date.now() - llmCallStartedAt;
    const msg = res.choices[0].message;
    messages.push(msg);

    // Every main-agent tool call actually executed, logged into ONE line together with ms,
    // reasoning, and the spoken reply — used to be up to 2 + N separate log() lines per turn
    // (main_agent_llm_call, main_agent_reasoning, one main_agent_tool_call per call) that a
    // reader had to mentally re-stitch back into "what actually happened this turn," confirmed
    // directly as a real debugging problem, by request. `reasoning` is DeepSeek's own
    // non-standard `reasoning_content` field (the openai SDK passes it through untyped, not part
    // of the OpenAI schema) — logged in full (not the usual 500-char cap) since this is the only
    // place that shows what the model was actually thinking before deciding (not) to call a tool.
    const toolCalls = [];
    if (msg.tool_calls?.length) anyToolCalled = true;
    for (const call of msg.tool_calls ?? []) {
      let args;
      try { args = JSON.parse(call.function.arguments); } catch { args = {}; }
      let result;
      if (call.function.name === "tell_thread") {
        result = deliverToThread(userId, args.thread_id, args.message ?? "");
      } else if (call.function.name === "kill_thread") {
        result = killThread(userId, args.thread_id);
      } else if (call.function.name === "unlock_wallet") {
        result = unlockWallet(userId, args.thread_id);
      } else if (call.function.name === "flag_question") {
        result = flagQuestion(userId, args.question ?? "");
      } else if (call.function.name === "react_to_message") {
        if (incomingMessageId) {
          sendToUser(userId, "react", { targetId: incomingMessageId, emoji: args.emoji ?? "❤️" });
          result = { status: "ok" };
        } else {
          result = { status: "no_target", reason: "No live message to react to right now." };
        }
      } else if (call.function.name === "set_persona") {
        result = { status: "ok", persona: writePersona(userId, args.persona ?? "") };
      } else if (call.function.name === "save_photo") {
        try {
          result = { status: "ok", name: savePhotoAs(userId, args.photo_id, args.name ?? "") };
        } catch (e) {
          result = { status: "error", reason: String(e?.message ?? e) };
        }
      } else if (call.function.name === "add_goal") {
        const goal = addGoal(userId, { text: args.goal, details: args.details, by: "bro" });
        result = goal ? { status: "ok", goal } : { status: "error", reason: "Goal text was empty." };
        if (goal) sendToUser(userId, "goals_changed", {}, { key: "goals_changed" });
      } else if (call.function.name === "update_goal") {
        const goal = updateGoal(userId, args.goal_id, { text: args.goal, details: args.details });
        result = goal ? { status: "ok", goal } : { status: "not_found", reason: `No goal with id ${args.goal_id}.` };
        if (goal) sendToUser(userId, "goals_changed", {}, { key: "goals_changed" });
      } else if (call.function.name === "remove_goal") {
        const removed = removeGoal(userId, args.goal_id);
        result = removed ? { status: "ok" } : { status: "not_found", reason: `No goal with id ${args.goal_id}.` };
        if (removed) sendToUser(userId, "goals_changed", {}, { key: "goals_changed" });
      } else if (call.function.name === "set_heartbeat") {
        result = handleSetHeartbeat(userId, args);
      } else if (call.function.name === "update_heartbeat") {
        result = handleUpdateHeartbeat(userId, args);
      } else if (call.function.name === "delete_heartbeat") {
        result = handleDeleteHeartbeat(userId, args);
      } else if (call.function.name === "no_reply") {
        // Explicit "say nothing" — end the turn now with an empty reply, no canned fallback (see
        // below). The one legitimate way for a turn to produce genuine silence.
        noReplyRequested = true;
        result = { status: "ok" };
      } else if (isOverBudget(userId)) {
        result = { status: "budget_over", reason: "Today's budget is used up — no new threads until it reopens." };
      } else if (process.env.DISABLE_THREADS === "1") {
        // run_thread, but real browser sessions (Browser Use Cloud minutes, a boat.dev sandbox
        // resume) are switched off for this run — e.g. testing voice/STT/TTS locally without
        // burning browser cost on whatever the model decides to bring up. Distinct from
        // at_capacity below so the model doesn't try to kill something to make room.
        result = {
          status: "disabled",
          reason: "Threads (real browser sessions) are switched off for this run — don't start one right now; just talk.",
        };
      } else {
        // run_thread
        const runningNow = [...(runningTasks.get(userId)?.entries() ?? [])];
        if (runningNow.length >= MAX_RUNNING_THREADS) {
          result = {
            status: "at_capacity",
            reason: `Already at the max of ${MAX_RUNNING_THREADS} running threads — didn't start this one. ` +
              `Decide what to do: kill_thread one that's actually done or no longer useful, ask the user which ` +
              `to drop (or whether this new thing can wait), or just hold off for now.`,
            running: runningNow.map(([id, t]) => ({ thread_id: id, prompt: t.prompt })),
          };
        } else {
          const taskId = randomUUID();
          taskIds.push(taskId);
          spawnTask(userId, taskId, args.prompt || message);
          result = { status: "started", thread_id: taskId };
        }
      }
      toolCalls.push({ name: call.function.name, args: call.function.arguments, result });
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }

    log("main_agent_turn", {
      ms: llmCallMs, turn, reasoning: msg.reasoning_content ?? null, content: msg.content ?? null, toolCalls,
    }, { maxLen: 8000 });

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      reply = msg.content ?? "";
      break;
    }

    // no_reply this turn — genuine silence, stop here rather than loop back for a spoken line.
    if (noReplyRequested) { reply = ""; break; }

    // Deliberately NOT taking msg.content as the final reply here, even when the provider gave
    // one alongside the tool call(s) — a real, tried fast path that got reverted, by request,
    // after it kept proving unreliable: content generated in the SAME completion as a tool call
    // is written blind to that call's actual result (confirmed live, repeatedly — a claimed
    // "pushing it through" alongside an unlock_wallet call that had, in the same breath, actually
    // been silently dropped; a "re-releasing it" alongside an unlock_wallet call that came back
    // {"error":"No pending wallet request for that task"}). runTask's own loop never takes this
    // shortcut either — see its own turn-building comment — and it's the reliable one of the two.
    // The actual cost here is small: this loop only ever runs a handful of tool calls per turn
    // (run_thread/tell_thread/kill_task/unlock_wallet), and MAX_TURNS below caps it regardless — an
    // extra round trip in the rare multi-tool-call case is not the kind of latency this app lives
    // or dies on. Always loop back so the NEXT completion — the one that actually sees the real
    // tool_call/tool_result messages just pushed — is what decides whether there's anything left
    // to say, matching the exact convention runTask already uses reliably.
  }
  // No canned fallback anymore: a turn that produced no content and made no tool call is silence,
  // same as an explicit no_reply. A stray "Got it, I'll let you know." pushed unprompted was part
  // of the filler-leak this path had. Empty reply → callers (server.js / maybeSurfaceNow) don't
  // speak it (the client already treats reply === "" as a deliberate "nothing to say").
  if (reply === null) reply = "";

  // Post-turn bookkeeping for the item we offered this turn.
  //  - `fyi` (a non-blocking heads-up): once the model has actually said something this turn, treat
  //    it as delivered and splice it out — nothing to resolve, no backoff, no repeat. Any spoken
  //    turn counts (the nudge tells the model to fold it in), reactive or proactive.
  //  - everything else: `lastOfferedAt` always advances so a proactive check-in never fires again
  //    in the very next breath. `offerCount` (the backoff TIER: 1m → 5m → 15m → 30m, see
  //    pendingBackoffMs) advances only on PROACTIVE offers — the escalation is about "stop
  //    proactively re-pushing the same unanswered thing," not about how much the user is talking.
  //    `mentionCount`/`mentionedAt` (what the model sees as "raised with them N×") advance only
  //    when a proactive turn produced real spoken output that could have carried it — never on a
  //    reactive turn, whose reply is for the user's own message and can't be cleanly attributed.
  // If the model resolved the item via tell_thread/kill_thread this turn it's already off the list
  // and the `.includes` guard no-ops.
  const spoke = reply && reply.trim() && reply.trim() !== NOT_FOR_ME;
  // Screenshots a thread attached to the item we voiced this turn ride out with the reply — the
  // client resolves [HANDLE] tokens in `reply` against this map (see ui/text/app.js's
  // renderAgentChunk). Only when we actually spoke; the model is told (shotNote/describePendingItems'
  // own shotHint) to keep the tokens.
  //
  // Merged across EVERY currently-pending item, not just `offeredItem` — confirmed directly as a
  // real bug: describePendingItems explicitly tells the model it can raise ANY due item, not
  // necessarily the one nudged as `offeredItem` (that's just "the oldest due one," a suggestion,
  // not a constraint). When two fyi items were due the same turn and the model chose to voice the
  // OTHER one — a designs thread's screenshots, while a plain text pulse update happened to be the
  // nudged item — offeredItem.shots was empty, so the reply's real [design-*] tokens had nothing to
  // resolve against and rendered as literal bracket text on the phone instead of images. Handles are
  // thread-chosen strings, effectively unique across a user's live items, so merging every pending
  // item's shots together is safe — whichever one(s) the reply's tokens actually match resolve, the
  // rest are simply unused extra keys.
  const mergedShots = spoke ? items.reduce((acc, it) => (it?.shots ? Object.assign(acc, it.shots) : acc), {}) : {};
  const replyShots = Object.keys(mergedShots).length ? mergedShots : undefined;
  const liveItems = pendingItems.get(userId) ?? [];
  if (offeredItem && liveItems.includes(offeredItem)) {
    if (offeredItem.kind === "fyi") {
      if (spoke) {
        const i = liveItems.indexOf(offeredItem);
        if (i !== -1) liveItems.splice(i, 1);
      } else {
        offeredItem.lastOfferedAt = Date.now(); // hold off a re-push until the next real chance to voice it
      }
    } else {
      offeredItem.lastOfferedAt = Date.now();
      if (!message) {
        offeredItem.offerCount = (offeredItem.offerCount ?? 0) + 1;
        if (spoke) {
          offeredItem.mentionCount = (offeredItem.mentionCount ?? 0) + 1;
          offeredItem.mentionedAt = Date.now();
          offeredItem.mentioned = true;
        }
      }
    }
  }

  // Tells the client whether to stay in real-listening mode without needing the wake word again —
  // true whenever a real question is still pending, unanswered (dismissed-but-unresolved still
  // counts, same as never-dismissed — the sub-agent's still waiting either way), regardless of how
  // the reply itself happens to be worded (more reliable than just checking for a trailing "?" —
  // see project.md).
  const openItemPending = (pendingItems.get(userId) ?? []).some((i) => i.needsResolution);

  // Persist the REAL messages from this turn (system message dropped — that's rebuilt fresh every
  // call) into mainAgentHistory, so the next call — reactive or proactive — sees a conversation
  // that actually contains its own past tool_calls, not a laundered text-only replay. See
  // mainAgentHistory's own comment for why this replaced the old plain-text lastKnownHistory.
  // Persisted as-is now, including the proactive nudge if this turn had one — no sanitizing or
  // swapping for a placeholder, by request. It's short, concrete, and per-item now (not a repeated
  // paragraph of instructions), so there's no bloat concern keeping it around, and the model is
  // expected to correctly read it back later as a background task's own update, not something the
  // user said — the same kind of distinction it already has to make for other injected content
  // (e.g. runTask's own "(the user just said, mid-task): ..." lines).
  const newHistory = trimMainAgentHistory(userId, messages.slice(1));
  mainAgentHistory.set(userId, newHistory);
  saveHistory(userId, newHistory);

  // Fire-and-forget, not awaited — this turn's own reply above is already final and goes out
  // regardless. See checkMissedToolCall's own comment for what this catches and why it replaced
  // the old timer-based watchdog (checkStuckItems, deleted).
  //
  // `message` (a REAL reactive turn) is required here, not just `!anyToolCalled` — confirmed
  // directly as a real, live bug: without this, the check also fired after a PROACTIVE turn (e.g.
  // maybeSurfaceNow itself asking a fresh question, message === null) — the exact turn that just
  // asked something, with zero elapsed time for a real answer to arrive. It fired in the same
  // millisecond as the question itself, saw the item still unresolved (of course — nobody had
  // replied yet), and spoke a confused "still waiting" line on top of its own question before the
  // person could possibly have answered. This only ever makes sense as "did the user's last
  // message answer something I forgot to act on" — which requires an actual user message to have
  // just been processed.
  if (!_selfCheck && message && !anyToolCalled && openItemPending) {
    checkMissedToolCall(userId).catch((e) => log("missed_tool_call_check_error", { userId, error: String(e?.stack ?? e) }));
  }

  return { reply, taskIds, openItemPending, shots: replyShots };
}

// Real text, not null — pushed through the same `message` path a genuine user turn uses, so it
// reads to the model as one more thing in the conversation to react to, same convention every
// other injected instruction here already uses (offerNudge's nudges, runTask's own
// "(the user just said, mid-task): ..." lines) — no separate prompt-building path needed.
const MISSED_TOOL_CALL_CHECK_PROMPT =
  "(Self-check, not a real message from them: last turn you called no tools, but something above is still " +
  "marked as needing resolution. If their last message actually did answer/resolve it and you just forgot " +
  "to call the right tool — tell_thread/kill_thread/unlock_wallet — call it now, bare, with no reply text (it's " +
  "silently discarded). If it genuinely hasn't been answered yet, reply with nothing; don't ask again here, " +
  "that already happened on the real turn.)";

// Replaces the old timer-based watchdog (checkStuckItems/remindStuckItem/STUCK_REMINDER_MS/
// liveTurnInFlight/recentlyActive, all deleted) that used to catch exactly one failure mode,
// confirmed live: the model speaks an item's acknowledgment/answer out loud but never actually
// calls tell_thread/kill_thread/unlock_wallet, silently leaving an item unresolvable for that
// user forever, with nothing anywhere pointing at why. That version polled every 10s on a 90s
// per-item clock, and needed its own race-avoidance machinery (liveTurnInFlight/recentlyActive) to
// keep from firing into an answer that was already on its way in.
//
// This version needs none of that: it only ever runs once, immediately after the exact turn that
// could have caused the problem — no clock to race, because there's no waiting involved at all.
// mainAgentTurn already persisted this turn's real messages into mainAgentHistory before calling
// this, so the check sees the exact same conversation the model just had, including whatever
// answer it may have just gotten and failed to act on.
// Never speaks — `reply` is logged for diagnostics only, never passed to sendToUser(). Confirmed
// directly as a real, live bug, by request: the prompt above already tells the model to "reply
// with nothing" when there's genuinely nothing to fix, but nothing actually enforced that — a
// confused completion could (and once did) produce real spoken-sounding content anyway, which
// then went out over sendToUser() as a genuine proactive reply, talking out loud about internal
// bookkeeping that was never meant to reach dialogue at all. This check's only legitimate output
// is a tool call (tell_thread/kill_thread/unlock_wallet) it forgot to make; anything it says in text
// is never something the user is supposed to hear, so nothing here ever can be, regardless of
// what the model actually produces.
async function checkMissedToolCall(userId) {
  log("missed_tool_call_check_firing", { userId });
  try {
    const { reply, taskIds } = await mainAgentTurn(userId, [], MISSED_TOOL_CALL_CHECK_PROMPT, false, undefined, true);
    log("missed_tool_call_check_result", { userId, reply, taskIds });
  } catch (e) {
    log("missed_tool_call_check_error", { userId, error: String(e?.stack ?? e) });
  }
}

// --- Background updater --------------------------------------------------------------------
// Long-term memory AND the standing goal are maintained entirely OFF the critical path: no
// foreground agent has a write tool for either, so nothing the user is waiting on — the main
// agent's spoken reply, a thread's next browser action — ever blocks on one. queueUpdate (not
// awaited) spawns a small updater subagent that inspects the markdown file(s) with `shell` and
// makes targeted edits, the way you'd edit a code file — cat/grep to see where a line belongs,
// sed -i / a here-doc to change it — rather than rewriting anything blind. Called from exactly one
// place: mainAgentHistory about to trim old turns past CONTEXT_WINDOW (see trimMainAgentHistory) —
// so whatever's about to age out of context gets a chance to be folded in first, not silently
// dropped. Deliberately NOT the end of every reactive main-agent turn (too frequent for what's
// meant to be a considered, occasional pass, not a running log — whatever main learns is still
// live in its own context until it actually ages out) and NOT a thread's own end/park either — a
// thread's workspace files (shared, readable by any other thread or the person via the Memory tab)
// don't automatically get folded into the curated global summary just by existing; that curation
// only happens through main's own conversation, via this one trim-time pass.
//
// RACE-FREE by construction. `updateInFlight` is the per-user lock: a file is only ever touched
// by ONE subagent at a time. A second queueUpdate while one runs doesn't start a parallel
// subagent — it folds its transcript into the pending context (nothing is dropped), and the
// in-flight loop picks it up when the current run finishes. Different users touch different
// files (data/files/<safeUserId>/.memory/…), so cross-user is safe without coordination.
const updateInFlight = new Set();      // userId — the lock
const updatePending = new Map();       // userId -> ctx {transcript, url?} accumulated while locked
const UPDATE_PENDING_CAP = 8000;      // chars of accumulated transcript to carry into one run
const UPDATER_MAX_TURNS = 6;

function queueUpdate(userId, ctx) {
  const hasSites = ctx?.sites && Object.keys(ctx.sites).length;
  if (!userId || (!hasSites && (!ctx?.transcript || ctx.transcript.trim().length < 40))) return;
  const prev = updatePending.get(userId);
  // Site trails merge per domain (two threads on the same site both count); briefs just collect.
  const sites = { ...(prev?.sites ?? {}) };
  for (const [d, trail] of Object.entries(ctx.sites ?? {})) {
    sites[d] = sites[d] ? `${sites[d]}\n--- (another thread) ---\n${trail}`.slice(-UPDATE_PENDING_CAP) : trail;
  }
  const briefs = [...(prev?.briefs ?? []), ...(ctx.brief && hasSites ? [ctx.brief] : [])];
  const merged = prev
    ? { url: ctx.url || prev.url, transcript: [prev.transcript, ctx.transcript].filter(Boolean).join("\n---\n").slice(-UPDATE_PENDING_CAP), sites, briefs }
    : { url: ctx.url || null, transcript: ctx.transcript || "", sites, briefs };
  updatePending.set(userId, merged);
  if (!updateInFlight.has(userId)) {
    runUpdateLoop(userId).catch((e) => log("update_loop_error", { userId, error: String(e?.stack ?? e) }));
  }
}

async function runUpdateLoop(userId) {
  updateInFlight.add(userId);
  try {
    while (updatePending.has(userId)) {
      const ctx = updatePending.get(userId);
      updatePending.delete(userId);
      try {
        await runUpdaterAgent(userId, ctx);
      } catch (e) {
        log("update_error", { userId, error: String(e?.stack ?? e) });
      }
    }
  } finally {
    updateInFlight.delete(userId);
  }
}

const UPDATER_TOOLS = [
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "Run a shell command (bash -c) in the file area to inspect and edit the memory/goals files. cwd holds " +
        ".memory/MEMORY.md (global), .memory/sites/<domain>.md (per-site), and .memory/GOALS.md (the standing " +
        "goal). Look before you leap: cat / grep -n / sed -n to see the current contents and find the right " +
        "spot, then make a small targeted edit in place (sed -i, or rewrite a file with a here-doc for a " +
        "bigger reshuffle) — like editing code, not a blind append. Read/write is limited to this area; no " +
        "network is needed.",
      parameters: {
        type: "object",
        properties: { cmd: { type: "string", description: "The command line, e.g. sed -n '1,40p' .memory/MEMORY.md" } },
        required: ["cmd"],
      },
    },
  },
];

// The updater subagent: a tiny shell-only loop that edits the markdown files based on the
// exchange. Runs inside runUpdateLoop, so it holds the per-user lock the whole time — no other
// update for this user can interleave with its shell calls.
async function runUpdaterAgent(userId, { transcript, url, sites = {}, briefs = [] }) {
  ensureMemoryDir(userId); // so a first-ever run's `sed -i` / `>>` finds .memory/, .memory/sites/, and GOALS.md
  const domains = [...new Set([url ? normalizeDomain(url) : "", ...Object.keys(sites)].filter(Boolean))];
  const sys =
    "You keep a few files for a voice personal assistant, all read fresh before every conversation:\n" +
    "  .memory/MEMORY.md            global — the person's preferences, who people in their life are, recurring habits\n" +
    domains.map((d) => `  .memory/sites/${d}.md    notes for ${d}\n`).join("") +
    "  .memory/GOALS.md             the standing goal — what actually matters to this person, what the assistant is working toward for them\n" +
    "\nFrom the recent exchange below, update MEMORY.md/the site files with anything DURABLE worth having next " +
    "time: stated preferences, who a person is, an order / booking / application and its concrete details, " +
    "which login or file is used on a site, a recurring habit. That bar is low — routine facts belong here.\n\n" +
    "A site file is handed to every thread the moment it lands on that site, on every visit — it exists to get " +
    "the next visit through faster, and every line in it is paid for on each of those visits. Besides what's " +
    "true about the person there, it's where how to actually get through the site lives: the direct URL that " +
    "skips straight to the right page, what blocked or slowed a thread down and what finally got past it, dead " +
    "ends not worth trying again. The SITE TRAIL for a site (when there is one) is the raw step log of this " +
    "visit, errors included — read it for where the thread lost time and what broke the logjam, not to retell " +
    "what it did. Anything that worked on the first try or that any browser agent would do anyway isn't worth " +
    "a line; a trick that turned a string of failed steps into one is. When a trail shows an old note is wrong " +
    "or out of date, fix or delete it.\n\n" +
    "GOALS.md is different, and the bar is much higher: only touch it if the exchange reveals something that " +
    "actually changes what matters to this person or how the assistant should be proactive for them going " +
    "forward — not a fact about them, a shift in the mission itself. Most exchanges won't warrant touching it " +
    "at all; leave it alone rather than force a change.\n\n" +
    "Work like you'd edit a code file: FIRST cat / grep -n / sed -n to see what each file already says and where " +
    "a change belongs, THEN make a small targeted edit — sed -i to fix or replace a line, `>>` to add one in the " +
    "right place, a here-doc rewrite only for a real reshuffle. Consolidate and infer; merge duplicates; correct " +
    "or delete lines that are now wrong. These files are a living summary, not a log — keep MEMORY.md " +
    `well under ${GLOBAL_MEMORY_SOFT_CAP} characters and a site file under ${SITE_MEMORY_SOFT_CAP}, terse bullets. GOALS.md can ` +
    "run longer (real structure, not just a vibe) but stay well under a few thousand characters. Plain markdown.\n\n" +
    "Never write card numbers, CVVs, passwords, or one-time codes. If nothing is worth saving, make no changes " +
    "at all. When the file(s) are right, stop — reply with no tool call and no text.";

  const trailBlocks = Object.entries(sites)
    .map(([d, trail]) => `SITE TRAIL — ${d}:\n"""\n${trail}\n"""`)
    .join("\n\n");
  const messages = [
    { role: "system", content: sys },
    {
      role: "user",
      content:
        (transcript ? `RECENT EXCHANGE:\n"""\n${transcript}\n"""\n\n` : "") +
        (briefs.length ? `What the thread(s) were trying to do: ${briefs.map((b) => `"${b}"`).join("; ")}\n\n` : "") +
        trailBlocks,
    },
  ];

  let shellCalls = 0;
  for (let turn = 0; turn < UPDATER_MAX_TURNS; turn++) {
    const res = await callLlm({
      model: provider.model,
      messages,
      tools: UPDATER_TOOLS,
      logger: log,
      label: "updater_llm_call",
      userId,
    });
    const msg = res.choices[0].message;
    messages.push(msg);
    if (!msg.tool_calls?.length) break;
    for (const call of msg.tool_calls) {
      let out;
      if (call.function.name === "shell") {
        let args;
        try { args = JSON.parse(call.function.arguments); } catch { args = {}; }
        out = await runShell(null, userId, args);
        shellCalls++;
      } else {
        out = { error: `unknown tool: ${call.function.name}` };
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(out).slice(0, 4000) });
    }
  }

  const globalChars = readGlobalMemory(userId).length;
  const siteChars = domain ? readSiteMemory(userId, domain).length : 0;
  if (globalChars > GLOBAL_MEMORY_SOFT_CAP * 1.6 || siteChars > SITE_MEMORY_SOFT_CAP * 1.6) {
    log("updater_oversize", { userId, globalChars, siteChars });
  }
  log("updater_done", { userId, domain: domain || null, shellCalls, globalChars, siteChars });
}

// Compact "role: text" render of the tail of a message array, for the memory pass. Tool-call
// internals collapse to "[calls navigate]" and tool results are truncated — the pass only needs
// the gist of what happened, not the full payloads.
function renderRecentMessages(messages, { maxChars = 4000, maxMsgs = 16 } = {}) {
  const lines = [];
  for (const m of messages.slice(-maxMsgs)) {
    if (m.role === "system") continue;
    let text = typeof m.content === "string" ? m.content.trim() : "";
    if (m.role === "tool") text = `[result] ${text}`.slice(0, 300);
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map((c) => `[calls ${c.function?.name}]`).join(" ");
      text = text ? `${text} ${calls}` : calls;
    }
    if (text) lines.push(`${m.role}: ${text}`);
  }
  let out = lines.join("\n");
  if (out.length > maxChars) out = "…" + out.slice(-maxChars);
  return out;
}

// grep is a guardrail, not a default tool: measured directly, with it always available the model
// spent 26 calls grepping on one real task and 18 of them (69%) came back empty-handed,
// off-target, or errored on flag formatting — mostly blind search overhead, not genuine need.
// Pulling it out of the tool list entirely and forcing every snapshot inline instead cut the same
// task's LLM calls by 48% and total time by 37%. So it's only ever offered to a task once that
// task has actually hit a result too big to read inline (see needsGrep/dispatch below) — before
// that, it's not just discouraged, it isn't a callable tool at all.
const needsGrep = new Set(); // taskId -> present once dispatch has seen an oversized (non-inline) snapshot/diff result for it

// Same env var as tools.js's GREP_NEVER (which already forces every snapshot inline so this
// would never trigger naturally) — checked again here independently so "never grep" is a real
// guarantee of the tool list itself, not just a side effect of nothing ever coming back oversized.
// For deliberately re-running the grep-never experiment later; off by default.
const GREP_NEVER = process.env.GREP_NEVER === "1";

const tools = [
  {
    type: "function",
    function: {
      name: "navigate",
      description: "Go directly to a URL. Prefer this over guessing your way there via search when you already know or can construct the target URL (e.g. a site's own domain) — it actually waits for the page to load, unlike doing it via exec_js.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search",
      description: "Search the web and get a list of results (title, url, snippet) straight back — no page to load or read. Use this when you DON'T already know the URL, or need to find/compare options or look a fact up, instead of navigating to Google/Bing and reading the results page. Then `navigate` to whichever result url is worth opening for real.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to search for, phrased as you would in a search box" },
          numResults: { type: "number", description: "How many results to return (default 5, max 10)" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "snapshot",
      description: "Take an accessibility-tree snapshot of the live page (or a scoped ref/selector). Defaults to interactive elements only (buttons, links, inputs, etc. — plus headings and merged text for context), and almost always comes back inline as `content` — just read it directly, there's normally nothing to grep. Set interactive: false only if you genuinely need the full raw tree (rare — e.g. reading non-interactive page text/copy that isn't near any control). If a result is genuinely too large for that (a big list/table page, a huge dialog), it comes back as a `path` instead with no `content` — only then does a `grep` tool appear for you to search that specific file; it's not available otherwise, so don't expect it on a normal-sized result. When something like a modal/dialog/drawer just opened, prefer `selector` over a full-page snapshot — it jumps straight to that element's subtree, which is usually small enough to read directly too. A line reading just \"- iframe\" means content is nested inside an iframe and invisible to this snapshot — the result includes an `iframes` count when that happens; re-snapshot with { frame: 0 }, { frame: 1 }, etc. to look inside one.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional aria-ref to scope the snapshot to a subtree — takes priority over selector/scope" },
          selector: { type: "string", description: "Optional CSS selector to scope the snapshot to, e.g. '[role=\"dialog\"]' for whatever modal is currently open. Cheaper and more direct than snapshotting the whole page and grepping for it. Matches the first element found. Takes priority over scope, but not over ref." },
          scope: { type: "string", enum: ["main", "body"], description: "Defaults to 'main'. Ignored if ref or selector is given." },
          frame: { type: "number", description: "Index into the page's iframes (0-based) to snapshot inside one instead of the main page" },
          interactive: { type: "boolean", description: "Defaults to true (interactive elements + headings + merged text only). Set false for the full unfiltered tree." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "diff",
      description: "Take a fresh snapshot right now and see exactly what changed since the last snapshot you took — use this after an action (click/type/navigate) instead of re-snapshotting blind to figure out what happened. No file paths to pass; it automatically diffs against whatever you last snapshotted. Ref numbers are ignored (they change on every snapshot regardless of real content changes), so the diff reflects actual content/state changes only. Same optional scoping params as snapshot (ref/selector/scope/interactive) — and the same rule about `grep` only appearing if the underlying page state is too large to inline.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional aria-ref to scope the new snapshot to a subtree — takes priority over selector/scope" },
          selector: { type: "string", description: "Optional CSS selector to scope the new snapshot to, e.g. '[role=\"dialog\"]'. Takes priority over scope, but not over ref." },
          scope: { type: "string", enum: ["main", "body"], description: "Defaults to 'main'. Ignored if ref or selector is given." },
          frame: { type: "number", description: "Index into the page's iframes (0-based)" },
          interactive: { type: "boolean", description: "Defaults to true (interactive elements + headings + merged text only)." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search a snapshot file that was too large to read inline — you're only seeing this tool because a recent snapshot/diff result came back as a `path` with no `content`. Reference lines will show [ref=eNN] tags usable with exec_js. Numbered flags go as one token each, e.g. \"-A3\" not \"-A\", \"3\".",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          file: { type: "string", description: "Path returned by a prior snapshot/diff call" },
          flags: {
            type: "array",
            items: { type: "string" },
            description: "grep flags as separate array elements, e.g. [\"-n\", \"-i\", \"-A3\"] — not a single space-joined string.",
          },
        },
        required: ["pattern", "file"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "exec_js",
      description: "Run JavaScript against the live page. Pass a ref (from a grep match) to scope to that element (available as `el`), or omit ref for page-level JS. Pass frame (matching a prior snapshot's frame index) to run inside an iframe instead of the main page. To type into a PLAIN field: native value setter (Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set) + dispatch 'input'/'change'. This does NOT work on a field the snapshot marks [managed] (a JS framework owns the value) — it sets the DOM but never reaches the framework, so submit still sees it empty; use type_text / click_ref for those. Your `js` runs as the body of an async function, so `await` works directly — e.g. `await new Promise(r => setTimeout(r, 1000))` to wait for async content to settle, or a poll loop (`while (!document.querySelector('.seat')) await new Promise(r => setTimeout(r, 200))`) to wait for something to appear — no need to burn a separate turn re-reading the page to let time pass. NEVER use this to read a credential/card field's actual content, directly or indirectly (its value, a transform of it, its length, a comparison against a guess) — see type_saved's own description for why; there is never a legitimate reason to.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string" },
          js: { type: "string", description: "JS body, e.g. \"el.click()\", \"el.value = 'x'\", or \"await new Promise(r => setTimeout(r, 1000))\"" },
          frame: { type: "number", description: "Index into the page's iframes (0-based), matching a snapshot's frame index" },
        },
        required: ["js"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "type_text",
      description:
        "Type into a field with real CDP keystrokes (clicks it to focus, then types character by " +
        "character) — indistinguishable from a human at the browser level. Use this instead of exec_js " +
        "for any field the snapshot marks [managed]: those are owned by a JS framework (React/Vue/etc.) " +
        "or are custom widgets, and a synthetic value-set updates the DOM but never reaches the framework, " +
        "so the form still treats the field as empty on submit. Also the right call for masked inputs, " +
        "type-ahead/autocomplete, and anything that reacts per keystroke. NOT for credential/card fields — " +
        "use type_saved for those. REPLACES the field's entire contents (it selects-all + deletes first), " +
        "so always pass the complete final value, never a fragment to append. No length or time limit; a " +
        "full essay answer in one call is fine.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Ref of the field, from a snapshot or grep match" },
          text: { type: "string", description: "The complete text to type" },
          pressEnter: { type: "boolean", description: "Press Enter after typing (e.g. to pick a typed-in autocomplete option)" },
          frame: { type: "number", description: "Index into the page's iframes (0-based), matching a snapshot's frame index" },
        },
        required: ["ref", "text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "click_ref",
      description:
        "Click an element by its ref (from a snapshot or grep match) using a real, trusted browser click — " +
        "not a synthetic exec_js event. Prefer this whenever you have a ref for the thing you want to click, " +
        "and always for a [managed] choice control (radio/checkbox/switch, or an option inside a custom " +
        "dropdown/listbox — open it with click_ref, snapshot, then click_ref the option): setting el.checked " +
        "or el.value on those never registers with the framework. " +
        "Reach for exec_js's own click (el.click() / dispatchEvent) only as a fallback when this fails — " +
        "some widgets (custom dropdowns, drag-sensitive controls, elements needing a specific coordinate) don't " +
        "respond to a plain trusted click either, and exec_js gives you more ways to force it (scroll into view " +
        "first, dispatch mousedown/mouseup manually, target a parent/child element instead). Pass frame " +
        "(matching a prior snapshot's frame index) if the ref is inside an iframe.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Ref of the element to click, from a snapshot or grep match" },
          frame: { type: "number", description: "Index into the page's iframes (0-based), matching a snapshot's frame index" },
        },
        required: ["ref"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "type_saved",
      description:
        "Types one or more saved credential/card values into their fields — real keystrokes, and no value ever " +
        "appears in your context or in any log. Never guess or type a username/password/card field yourself; " +
        "always use this instead. Pass every field you need to fill in one call (e.g. all 6 card fields at once) " +
        "rather than calling this repeatedly — each is still typed as its own real keystroke sequence, this just " +
        "saves round trips. Returns a per-field ok/error outcome; re-snapshot and retry only the ones that failed, " +
        "don't re-type ones that already succeeded. For a login field, `field` must be the EXACT field name shown " +
        "in the most recent ask_user_login/load_login/list_saved_logins result — e.g. if it says 'Use type_saved " +
        "to fill any of: password, username or email', pass field: \"username or email\" verbatim, not a " +
        "paraphrase or a guessed shorthand like \"username\" — the identifier field's name is whatever label the " +
        "sign-in page actually used, not a fixed vocabulary. For card fields, use the fixed set (card-number, " +
        "expiry-month, expiry-year, cvv, name, zip) from load_saved_card's result, and resolves against whichever " +
        "card that tool most recently loaded — call it first, on any page with a payment/card form. Errors if " +
        "nothing's loaded yet, telling you which tool to call first; also errors (naming every real field it has) " +
        "if `field` doesn't match one exactly — re-read the loading tool's result and retry with the exact name, " +
        "don't fall back to typing it yourself.",
      parameters: {
        type: "object",
        properties: {
          fields: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string", description: "Ref of the input field, from a snapshot" },
                field: {
                  type: "string",
                  description:
                    "Exact field name as given by ask_user_login/load_login/list_saved_logins (for a login " +
                    "field) or load_saved_card (for a card field, one of: card-number, expiry-month, " +
                    "expiry-year, cvv, name, zip) — copy it verbatim, do not paraphrase.",
                },
              },
              required: ["ref", "field"],
            },
          },
        },
        required: ["fields"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "load_saved_card",
      description:
        "Call this once you're looking at a blank payment/card-entry form, before using any card field with " +
        "type_saved. Do NOT call this if the checkout already shows an existing payment method on file (e.g. a " +
        "card ending in some digits, saved to that site directly, not one you filled in this task) alongside an " +
        "option to add a new one — ask_user which one to use first; only call this if the answer is to add a new " +
        "one from the wallet. Always pauses to let them pick which saved card to use, on their phone (or " +
        "add a new one, or cancel) — never resolves silently even if only one card is saved. No args.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "list_saved_logins",
      description:
        "Call this on any sign-in page BEFORE deciding how to sign in — before ask_user_login, before asking " +
        "the human anything. Must be called AFTER you've actually navigated there and the page has loaded — " +
        "it checks reusability against whatever page you're on right now, so calling it in the same batch as " +
        "(or before) a navigate call checks the wrong page and will wrongly say nothing's saved, even for a " +
        "site with a real saved login. Returns every saved login that's actually reusable right now: every global " +
        "identity (an OAuth/SSO-style login — Google, GitHub, an SSO account — portable to any site that " +
        "offers it, since it always redirects to the same real IdP no matter which site sent you there) plus " +
        "every identity already used specifically at this site before (this also covers a plain " +
        "username+password pair that only ever makes sense on this one site). Each entry is {title, id, " +
        "clickThrough, usedAtThisSite} — never a secret, safe to read and reason over directly, no fixed " +
        "matching logic behind it: you decide yourself whether an entry actually applies to what this page is " +
        "offering (e.g. a saved \"GitHub\" identity against a button that says \"Sign in with GitHub\" even if " +
        "the wording differs from how it was originally saved). If one clearly applies, either ask the human " +
        "out loud (\"use your X for this?\") or, if you're confident enough, just call load_login(title, id) " +
        "yourself — silently, no need to ask or announce either way, this is reuse of something already " +
        "trusted, not a new credential. If nothing here applies, this is a brand-new login: use " +
        "ask_user_login.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "load_login",
      description:
        "Loads a specific saved login by exactly the `title`/`id` list_saved_logins gave you — resolves and " +
        "activates it for type_saved immediately, fully silently (no phone interaction, no announcement, no " +
        "pause). If that entry's `clickThrough` was true, click through to its real sign-in page first, same " +
        "as any click-through login — only then use type_saved. Errors if the title/id doesn't uniquely match " +
        "a saved login — call list_saved_logins again rather than guessing at the exact values.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "Exactly as list_saved_logins gave it." },
          id: { type: "string", description: "The identifier value, exactly as list_saved_logins gave it." },
        },
        required: ["title", "id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user_login",
      description:
        "Only for a login that list_saved_logins didn't already cover (call that first — this is for a " +
        "genuinely new credential, or a retry, not a reusable one). There's no separate discovery/picker tool " +
        "for signing in beyond that — read the page yourself. If it offers more " +
        "than one sign-in option (password, Google, SSO, whatever), ask_user which one, out loud, before doing " +
        "anything else; if there's only one, just go. Every sign-in flow has exactly one identifier field " +
        "(email, username, phone, whatever it actually asks for), and it is never a secret. Two shapes, same " +
        "tool: (1) the ordinary case — identifier and a secret-shaped field (password, one-time code, " +
        "security answer) are both visible together, or will be as soon as you click through an OAuth-style/" +
        "SSO button — wait until the secret-shaped field is actually rendered, THEN call this once, passing " +
        "`idField: {name}` with no `value` — the vault screen will ask the human for both. (2) the multi-step " +
        "case — the page asks for the identifier alone first (just a Continue/Next button, no secret field " +
        "anywhere yet): ask_user for the value out loud, type it directly onto the real page yourself (still " +
        "not a secret, still done in the open, not through this tool), keep going (clicking through if " +
        "needed) until a secret-shaped field finally renders, THEN call this tool with `idField: {name, " +
        "value}` — value now filled in with what you already collected. The vault screen will NOT ask for the " +
        "identifier again in this case (pointless to re-ask something already answered), only the secret " +
        "field(s) — but the identifier is still saved as part of the identity, for reuse once that path " +
        "exists. Either way: pass `title` (a short, human-readable name for what this sign-in method actually " +
        "is — \"Google\", \"SSO\", \"Password\", whatever the page calls it), `clickThrough` (true if you " +
        "clicked through to a different page to get here), `secretFields` (the name(s) of the secret " +
        "field(s) now on screen — names only, never values), and `context` (required — a short, natural " +
        "sentence for the main agent to actually say before this reaches the phone; it's read close to " +
        "verbatim, so make it sound right on its own — \"logging into Instagram\" for a first attempt, " +
        "\"that didn't work, your password was wrong — pulling it back up to fix\" for a retry, whatever's " +
        "actually true right now). The user enters the actual secret value(s) (and the identifier, in case 1) " +
        "directly on their device — you never see them. Calling this parks it as a pending request; the main " +
        "agent says your `context` and releases it — that's the acknowledgment the human hears before the " +
        "vault screen actually shows up, so don't expect this to resolve instantly. A one-time code is NOT a " +
        "secretField to save here even though it's secret-shaped — a fresh one is always required, so it's " +
        "only ever answerable through ask_user, never remembered. If this is a retry right after a failed " +
        "attempt, pass `last: true` to pre-fill the form from what was just entered (a typo is then a " +
        "one-field fix, not a full retype) — omit it otherwise. Returns instructions for type_saved to " +
        "actually fill the real page fields. Once you know whether sign-in worked: if it did, call " +
        "add_to_wallet({ kind: \"login\" }) — that's what actually persists this, and makes it reusable next " +
        "time via list_saved_logins/load_login. If it didn't, there's no tool to call — just tell the user " +
        "what went wrong and call this again (with `last: true`) to retry.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          clickThrough: { type: "boolean" },
          idField: {
            type: "object",
            description: "The one identifier field. Omit `value` if you haven't collected it yet (the vault will ask for it); include it if you already asked the user and typed it onto the page yourself.",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name"],
          },
          secretFields: { type: "array", items: { type: "string" }, description: "Names only — never values." },
          context: { type: "string", description: "What the main agent should say before this reaches the phone — required, read close to verbatim." },
          last: { type: "boolean", description: "True on a retry to pre-fill from what was just entered. Omit otherwise." },
        },
        required: ["title", "idField", "secretFields", "context"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_account",
      description:
        "Make a brand-new account on the current site for the person, when you're confident they don't already have " +
        "one and list_saved_logins turned up nothing reusable. You supply the identifier and the RULES for each " +
        "secret field; this generates the secret " +
        "VALUES — you never invent or see a password. Args: `title` (a short name for the account — the site or " +
        "product name); `idField` {name, value} — the identifier field on the form and the exact email/username to " +
        "register (a \"+tag\" alias like name+acme@gmail.com is a good default so the account self-labels which site " +
        "it's for; ask the person via ask_user if you don't know their address); `generateSecrets` — one entry per " +
        "DISTINCT secret the account needs (usually just one password; add a PIN etc. only if the form asks for a " +
        "separate one), each {name, minLength?, maxLength?, classes?, allowedSymbols?}: `name` is a label you pick " +
        "for that secret (the password field's label is fine), `classes` is which character types the site REQUIRES " +
        "(any of lower, upper, digit, symbol — default all four), `allowedSymbols` only if the page restricts which " +
        "symbols are legal (default !@#$%^&*), min/maxLength from the page (default 12-16). A confirm/verify/re-enter " +
        "field is NOT a distinct secret — do not add an entry for it; it takes the SAME value, so when you type_saved " +
        "it just pass the same `field` name as the original (type_saved's `field` is a lookup key into the generated " +
        "secrets, you can point several form fields at one key). `providedSecrets` — a " +
        "{name: value} map for a field only the person can answer (a security-question answer), which you get via " +
        "ask_user first and pass here so it's typed trusted and saved with the rest. After this call, type_saved " +
        "fills those fields like any login; fill the rest of the form in the open, accept the terms, submit, and " +
        "handle any email verification by reading that inbox in the browser. On a working account call " +
        "add_to_wallet({kind:\"login\"}). If the site rejects a generated secret, call this again with an adjusted " +
        "spec and the same idField — you relay the site's rule text, never a value. No phone step, no gate.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          idField: {
            type: "object",
            properties: { name: { type: "string" }, value: { type: "string" } },
            required: ["name", "value"],
          },
          generateSecrets: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                minLength: { type: "number" },
                maxLength: { type: "number" },
                classes: { type: "array", items: { type: "string", enum: ["lower", "upper", "digit", "symbol"] } },
                allowedSymbols: { type: "string" },
              },
              required: ["name"],
            },
          },
          providedSecrets: {
            type: "object",
            description: "Field name -> a value the person supplied (e.g. a security-question answer). Anything generated goes in generateSecrets instead, names only.",
            additionalProperties: { type: "string" },
          },
        },
        required: ["title", "idField", "generateSecrets"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_to_wallet",
      description:
        "Call this right after CONFIRMING a login that ask_user_login or create_account just staged, or a card that " +
        "load_saved_card's \"add new\" branch just collected, THIS task actually worked (not one you picked " +
        "from existing saved ones — those are already trusted, and don't need this). `kind` is \"login\" " +
        "right after a successful sign-in, or \"card\" right after a payment actually goes through. This is " +
        "what makes it reusable next time (via list_saved_logins/load_login for a login, or the card just " +
        "sitting on the phone already for a card) — a credential earns a spot in the wallet by working, not " +
        "just by being typed once. There is NO failure case for this tool — if it didn't work, don't call " +
        "this at all: just tell the user what went wrong and call ask_user_login/load_saved_card again to " +
        "retry (pass `last: true` to ask_user_login to pre-fill from what was just entered). " +
        "Never call this for a login/card you didn't just collect this task.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["login", "card"] },
        },
        required: ["kind"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "One of only two ways your words ever reach the person (tell_user is the other) — you are not " +
        "user-facing on your own, a plain reply with no tool call is discarded. ask_user is for anything that " +
        "genuinely blocks you until you know their answer, and it pauses you until they reply. A missing detail " +
        "you need to proceed (a quantity, a date, which option, which linked account, a one-time code). A " +
        "pre-commit confirmation right before the click that actually commits something irreversible " +
        "(Book/Pay/Submit/Confirm/Send) — write a concrete, page-grounded line yourself (real " +
        "price/time/destination, not boilerplate); if it gets declined or corrected, don't end the task, stay " +
        "here and find out what they want instead. Or a checkpoint — a real milestone where you genuinely need " +
        "direction (\"found 3 good options, want me to book one?\"). Write it like a text to a friend, in your " +
        "own voice — and put the actual substance in it (the options, the prices, what you found), not just a " +
        "bare \"what do you want\": this line is the only thing they get. Don't call it for something that " +
        "doesn't need a reply. Never invent a detail instead of asking. Batch everything into one call as " +
        "separate atomic entries rather than calling this repeatedly. Always free text — there is no " +
        "tappable-options UI, so phrase each one so a short texted answer resolves it. Any question's text " +
        "can contain a saved screenshot's [name] token — they render " +
        "inline (\"want me to grab this one? [blush]\"). This IS how you " +
        "ask which sign-in option to use on a page offering more than one (see ask_user_login). You'll get a " +
        "reply as your next tool result: either an answer/next instruction to keep going with (your session/page " +
        "state stays intact — just continue), or your task ending outright if the main agent decides you're " +
        "genuinely done — that's not your call to make, only theirs.",
      parameters: {
        type: "object",
        properties: {
          questions: {
            type: "array",
            items: {
              type: "object",
              properties: {
                text: { type: "string" },
              },
              required: ["text"],
            },
          },
        },
        required: ["questions"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "tell_user",
      description:
        "The other way your words reach the person — a non-blocking text, no answer needed. A milestone worth " +
        "telling them as it happens: one application in a batch went through (\"NVIDIA's in, applying to the " +
        "rest\"), a watched item back in stock, a leg of a long job done. Write it like a text to a friend, in " +
        "your own voice, concrete and self-contained (name the item/site/application) since it's read on its own. " +
        "Drop a saved screenshot's [name] (see the screenshot tool) anywhere in the text and it renders inline " +
        "right there, so \"there's this blush pink belted ruffled dress [blush-dress] and this floral wrap " +
        "[floral-wrap]\" shows as text, image, text, image. " +
        "Returns immediately: you do NOT wait on this and it never ends your task — keep working. The main agent " +
        "relays it once (keeping your [...] tokens), then it's gone. For anything you actually need an " +
        "answer or go-ahead on, use ask_user. Don't narrate routine steps through here — only what the person " +
        "would genuinely want to know in the moment.",
      parameters: {
        type: "object",
        properties: {
          update: { type: "string", description: "The text — concrete and self-contained. May contain a saved screenshot's [name] token to show it inline." },
        },
        required: ["update"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "screenshot",
      description:
        "Save a picture of the page right now, to show the person later. `ref` (from a snapshot) or `selector` " +
        "captures just that element; pass neither for the visible viewport. `as` is the handle to save it under " +
        "— always give a short one (letters/digits/-/_), something you'll recognize like blush-dress or " +
        "confirmation. Returns the handle only — you can't see the image yourself. Reference it later as a " +
        "[handle] token inside a tell_user/ask_user string and it renders inline there.",
      parameters: {
        type: "object",
        properties: {
          as: { type: "string", description: "Short handle to save it under (letters/digits/_/-, <=40 chars), e.g. blush-dress." },
          ref: { type: "string", description: "A ref from a snapshot — captures just that element." },
          selector: { type: "string", description: "A CSS selector — captures just that element." },
          frame: { type: "number", description: "Iframe index, if the element is inside one (matching a prior snapshot's frame)." },
        },
        required: ["as"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "no_reply",
      description:
        "Say nothing at all — no words reach anyone. Call it bare, alone. Use it when a mid-task message from the " +
        "person didn't actually need a response, or when you've finished a stretch of work and have nothing worth " +
        "sending yet. This does NOT end your task — you stay parked, browser and context intact, until the main " +
        "agent sends you something or ends you. Prefer this over a bare reply when you have nothing to say.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description:
        "List every file in your file workspace — a small per-user store that persists across tasks. Anything " +
        "you download in the browser (clicking a \"Download résumé\" link, exporting a doc) is saved here " +
        "automatically under its own name; files you write with `shell` land here too. Call this on any task " +
        "that involves attaching, downloading, or editing a document (job applications especially) to see what " +
        "you already have before doing anything else. Returns each file's name, size, mime, when it was saved, " +
        "and where it was downloaded from. No args.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "upload_file",
      description:
        "Attach a file from your workspace to a file input on the current page. `name` is the exact file name " +
        "from list_files. Point at the input with EITHER `ref` (an <input type=file> that appeared in a " +
        "snapshot) OR `selector` (a CSS selector). Use `selector` for résumé/CV upload fields on job " +
        "applications — those inputs are almost always hidden (opacity:0, behind an \"Attach résumé\" button) " +
        "and hidden inputs don't show up in snapshots at all, so there's no ref. Find it with one exec_js — " +
        "`[...document.querySelectorAll('input[type=file]')].map(i=>({id:i.id,name:i.name}))` — and pass e.g. " +
        "\"#resume-upload-input\" or \"input[name=resume]\". You do NOT need to click the button or un-hide " +
        "anything first; this drives a hidden input directly. If you don't have the file yet, download it first " +
        "(navigating straight to its download URL works — it saves to the workspace automatically) or build it " +
        "with shell.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Ref of the <input type=file> from a snapshot (only if it's actually visible in one)" },
          selector: { type: "string", description: "CSS selector for the file input, e.g. \"#resume-upload-input\" or \"input[name=resume]\" — preferred for hidden job-form inputs" },
          name: { type: "string", description: "File name as shown by list_files" },
          frame: { type: "number", description: "Iframe index (0-based), matching a snapshot's frame index, if the input is inside one" },
        },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "Run a shell command (bash -c) inside your file workspace — this is how you EDIT documents, not just " +
        "move them. Use it to install whatever you need and transform files: e.g. `pip install --user pdfplumber " +
        "python-docx`, then run a python script that rewrites a résumé's text and writes resume_v2.pdf back into " +
        "the workspace. cwd is always the workspace and the command can ONLY read/write files there — it cannot " +
        "see the rest of the machine, the browser, or any credentials, so don't try to use it for anything " +
        "outside file work. Network is available (for package installs). Output and runtime are capped; redirect " +
        "big output to a file and read it back in pieces. Non-zero exit codes come back to you with stdout/stderr " +
        "so you can adjust and retry.",
      parameters: {
        type: "object",
        properties: {
          cmd: { type: "string", description: "The command line to run, e.g. \"pip install --user python-docx && python fix_resume.py\"" },
        },
        required: ["cmd"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_heartbeat",
      description:
        "Schedule a wake-up call — not for you (you don't persist once you're done here), but for the main agent, " +
        "at the given wall-clock time, with a note of why. Use it for anything time-based this task surfaces that's " +
        "worth checking again later: a deadline, 'see if this posted by Friday,' 'check back once this has had time " +
        "to process.' It'll know this came from you and can pick this thread back up (tell_thread) or start fresh " +
        "with the context, its call. If you're a standing thread minding something ongoing (not a one-shot job), " +
        "this is how you keep yourself coming back on your own — set one for whenever it's next worth checking " +
        "something or taking some action, and set another whenever that wake-up turns up a new reason to check " +
        "again later, so the loop keeps going without the person ever having to remember to ask.",
      parameters: {
        type: "object",
        properties: {
          when: { type: "string", description: "Wall-clock time, anything Date.parse can read (ISO 8601 preferred) — must be in the future." },
          note: { type: "string", description: "Short, self-contained note for why — that's all that survives to the wake-up." },
        },
        required: ["when", "note"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_heartbeat",
      description: "Change a heartbeat's time and/or note, by id. Pass only what's changing.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          when: { type: "string" },
          note: { type: "string" },
        },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_heartbeat",
      description: "Cancel a heartbeat outright, by id.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
];

// Set by server.js at startup (setLogSink(diagLog)) so every "assistant"/"tool_call"/"tool_result"
// line from a real task also lands in diag.log, not just this process's own stdout — confirmed
// directly as a real gap, by request: diagnosing a bad task run meant hunting down whichever
// terminal server.js happened to be running in, since none of this ever reached diag.log at all.
// No circular import (agent.js can't import server.js, which imports agent.js) — server.js hands
// its own diagLog in instead. Optional/no-op until set, so the CLI direct-run path at the bottom
// of this file (no server.js in the picture at all) is unaffected.
let logSink = null;
export function setLogSink(fn) {
  logSink = fn;
}

// Separate sink for a background thread's own internals (its llm_call/tool_call/tool_result loop,
// confirmation_requested, credential_result, etc.) — set by server.js at startup
// (setTaskLogSink(taskDiagLog), writing to tasks.log, not diag.log). Confirmed directly as a real
// debugging problem, by request: diag.log interleaved a task's own step-by-step browsing noise
// (often 50+ lines for one login flow) with the main conversational agent's own turns, so finding
// what the main agent actually said/decided meant scrolling past a wall of unrelated tool calls
// from whichever task happened to be running at the same time. Every task-scoped log call below
// uses taskLog (this file, this sink) instead of log/logSink — diag.log is now main-agent-only.
let taskLogSink = null;
export function setTaskLogSink(fn) {
  taskLogSink = fn;
}

// Everything except grep, always available — plus grep itself, only once needsGrep says this
// task has actually earned it (see dispatch below). Built once and reused per task rather than
// re-filtering the full list every turn.
const toolsWithoutGrep = tools.filter((t) => t.function.name !== "grep");

// SCRATCH_QUIET=1 (set by test-scratch.sh) keeps the per-turn log firehose out of the terminal
// so the CLI resolver's "❓ QUESTION" prompt isn't buried — the lines still go to the file sinks
// (diag.log / tasks.log), which the CLI entrypoint wires up when this is set.
const QUIET_CONSOLE = process.env.SCRATCH_QUIET === "1";

function log(event, data, { maxLen = 500 } = {}) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  const full = `[${ts}] ${event}: ${line.slice(0, maxLen)}`;
  if (!QUIET_CONSOLE) console.log(full);
  logSink?.(`[agent] ${full}`);
}

// Task-scoped counterpart to log() above — same shape, own sink (tasks.log via taskLogSink, see
// its own comment), tagged with taskId since a single tasks.log interleaves every task/tab
// running at once. Console output prefixed [task] (vs log()'s bare console.log) so even the raw
// terminal makes the split obvious without needing to open a file.
function taskLog(taskId, event, data, { maxLen = 500 } = {}) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  const full = `[${ts}] [${taskId}] ${event}: ${line.slice(0, maxLen)}`;
  if (!QUIET_CONSOLE) console.log(`[task] ${full}`);
  taskLogSink?.(`[task] ${full}`, taskId); // taskId passed so the sink can also fan out to a per-thread file
}

// Marks `taskId` as having earned grep — called right after a snapshot/diff result comes back,
// keyed off tools.js's explicit `inline` field (see takeSnapshot/diffSnapshots) rather than
// duck-typing "no content field" (diff's own return shape never had one anyway, even for a small
// diff of a small page — checking that would've unlocked grep on nearly every task's second diff
// call). Monotonic — once a task has hit one oversized result, grep stays available for the rest
// of it rather than flickering on/off turn to turn, since the page that triggered it (or one like
// it) staying relevant again later is the common case, not the exception.
function maybeUnlockGrep(taskId, result) {
  if (result && result.inline === false) needsGrep.add(taskId);
}

async function dispatch(taskId, userId, name, args) {
  if (name === "navigate") return navigateTo(taskId, userId, args);
  if (name === "snapshot") { const r = await takeSnapshot(taskId, userId, args); maybeUnlockGrep(taskId, r); return r; }
  if (name === "diff") { const r = await diffSnapshots(taskId, userId, args); maybeUnlockGrep(taskId, r); return r; }
  if (name === "grep") return runGrep(args);
  if (name === "search") return webSearch(args);
  if (name === "exec_js") return execJs(taskId, userId, args);
  if (name === "type_text") return typeText(taskId, userId, args);
  if (name === "click_ref") return clickRef(taskId, userId, args);
  if (name === "screenshot") return resolveScreenshot(taskId, userId, args);
  if (name === "type_saved") return resolveTypeSaved(taskId, userId, args);
  // Gated behind the main agent's unlock_wallet now, not fired immediately — see
  // waitForWalletGate's own comment for why (concurrent tasks were racing for the same phone
  // sheet). The actual resolveLoadSavedCard/resolveAskUserLogin call only ever runs once that
  // gate opens; until then this just blocks, same as ask_user/a checkpoint would — the main
  // agent has to say its one thing ("pulled up a screen for you to add...") before either fires.
  if (name === "load_saved_card") {
    return waitForWalletGate(userId, taskId, "needs a payment method", () => resolveLoadSavedCard(taskId, userId));
  }
  if (name === "ask_user_login") {
    // `context` is required (see the tool schema) and IS the text the main agent gets — no
    // server-built phrasing here at all, unlike load_saved_card's fixed line above. See
    // resolveAskUserLogin's own comment for why (trusting the model to say the right thing once,
    // instead of this dispatcher trying to guess whether it's a first-time collection or a retry).
    return waitForWalletGate(userId, taskId, args?.context, () => resolveAskUserLogin(taskId, userId, args));
  }
  // Deliberately NOT gated — see the note above resolveListSavedLogins for why reuse is silent
  // by design, not an oversight matching load_saved_card/ask_user_login's pattern.
  if (name === "list_saved_logins") return resolveListSavedLogins(taskId, userId);
  if (name === "load_login") return resolveLoadLogin(taskId, userId, args);
  // Ungated, same as reuse — see resolveCreateAccount's own note (no phone step, no existing
  // secret touched; the only wallet write is add_to_wallet on success).
  if (name === "create_account") return resolveCreateAccount(taskId, userId, args);
  if (name === "ask_user") return resolveAskUser(taskId, userId, args);
  if (name === "tell_user") return resolveTellUser(taskId, userId, args);
  if (name === "add_to_wallet") return resolveAddToWallet(taskId, userId, args);
  if (name === "list_files") return resolveListFiles(taskId, userId);
  if (name === "upload_file") return fileUpload(taskId, userId, args);
  if (name === "shell") return runShell(taskId, userId, args);
  if (name === "set_heartbeat") return handleSetHeartbeat(userId, args, taskId);
  if (name === "update_heartbeat") return handleUpdateHeartbeat(userId, args);
  if (name === "delete_heartbeat") return handleDeleteHeartbeat(userId, args);
  return { error: `unknown tool: ${name}` };
}

// --- Benchmark instrumentation (BENCHMARK_TIMING=1) ---------------------------------------
// Buckets wall-clock time spent in each phase of runTask's loop so "is it slow because of
// inference, or because of the browser side (snapshot/navigate/etc.)" is an actual measured
// answer instead of a guess. Off by default (near-zero overhead: a few Date.now() calls) —
// opt in with BENCHMARK_TIMING=1 so normal runs don't get extra console noise.
const BENCHMARK_TIMING = process.env.BENCHMARK_TIMING === "1";
const benchStats = { llm_ms: 0, llm_calls: 0, tool_ms: {}, tool_calls: {} };

function benchRecordLlm(ms) {
  if (!BENCHMARK_TIMING) return;
  benchStats.llm_ms += ms;
  benchStats.llm_calls += 1;
}

function benchRecordTool(name, ms) {
  if (!BENCHMARK_TIMING) return;
  benchStats.tool_ms[name] = (benchStats.tool_ms[name] ?? 0) + ms;
  benchStats.tool_calls[name] = (benchStats.tool_calls[name] ?? 0) + 1;
}

function benchReport(totalMs) {
  if (!BENCHMARK_TIMING) return;
  const toolTotal = Object.values(benchStats.tool_ms).reduce((a, b) => a + b, 0);
  const other = totalMs - benchStats.llm_ms - toolTotal;
  const pct = (ms) => `${((ms / totalMs) * 100).toFixed(1)}%`;
  console.log("\n--- benchmark: time breakdown ---");
  console.log(`total:      ${(totalMs / 1000).toFixed(1)}s`);
  console.log(`inference:  ${(benchStats.llm_ms / 1000).toFixed(1)}s (${pct(benchStats.llm_ms)}) over ${benchStats.llm_calls} calls, avg ${(benchStats.llm_ms / Math.max(1, benchStats.llm_calls)).toFixed(0)}ms/call`);
  for (const [name, ms] of Object.entries(benchStats.tool_ms).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${name.padEnd(10)} ${(ms / 1000).toFixed(1)}s (${pct(ms)}) over ${benchStats.tool_calls[name]} calls, avg ${(ms / benchStats.tool_calls[name]).toFixed(0)}ms/call`);
  }
  console.log(`tool total: ${(toolTotal / 1000).toFixed(1)}s (${pct(toolTotal)})`);
  console.log(`other/loop overhead: ${(other / 1000).toFixed(1)}s (${pct(other)})`);
}

// `userId` scopes every wallet/phone/Browser-Use-profile lookup this task ever makes — see
// wallet.js/phone.js/tools.js. taskId (below) is still what scopes in-memory task state
// (activeCard/activeIdentity, tools.js's pages/sensitiveValues/etc.) — the two ids answer
// different questions ("which person" vs. "which single run of the agent loop") and both are
// threaded through everywhere they're needed rather than trying to derive one from the other.
// `history`: prior turns of this same "Hey Jarvis" conversation ([{role: "user"|"assistant",
// text}, ...], oldest first — the wakeword-test harness's conversationHistory is exactly this
// shape), already ENDING with the current userPrompt as its last entry when given. Without this,
// every follow-up task started a completely blank messages array with zero memory of what was
// already said — confirmed directly: asked a follow-up assuming prior context ("no worries, we
// were talking about..."), the model had no idea what "we" had been discussing because nothing
// about it had ever reached this function. `userPrompt` is kept as a required param and used
// standalone whenever history is empty (BroBackgroundService.swift's start_task message doesn't
// send history yet — same fallback covers that unmodified).
// `taskId`: scopes this one run's in-memory state (activeCard/activeIdentity here,
// tools.js's pages/sensitiveValues) — not a registry entry anywhere, just an identifier threaded
// through everywhere a Map needs a key. Defaults to a fresh id for the CLI direct-run path at the
// bottom of this file and any other caller that doesn't need to generate its own.

// --- Thread system prompt, assembled from the shared blocks below (browser toolkit, voice-only
// phrasing, file workspace, credential handling, reply format).
const BROWSER_TOOLS_BLOCK =
  "Tools to use a computer: navigate (go to a URL, waits for load), search (web results — title, url, snippet — straight back), snapshot (the page's a11y tree, almost always inline as `content`), diff (what's changed since your last snapshot — remembers automatically, no paths to pass), and exec_js (run JS against a ref or the page). `grep` appears only once a snapshot/diff genuinely comes back too large to read inline. " +
  "Prefer diff over a blind re-snapshot after anything that changes the page. Re-snapshot if a ref stops resolving; scope a snapshot to a selector (e.g. a dialog that just opened) instead of the whole page when you can. Batch similar exec_js reads (map/filter/join) into one call instead of one per item. " +
  "Filling forms: a snapshot marks a field [managed] when a JS framework (React/Vue/etc.) or a custom widget owns its value — an exec_js value-set there updates the DOM but never reaches the framework, so it looks filled then submit rejects it as empty. Use type_text for [managed] text fields and click_ref for [managed] choice controls (radio/checkbox/switch, and options inside a custom dropdown). Plain unmarked fields are fine to set with exec_js. A `[react: …]` tag means the framework's value disagrees with the screen — your fill didn't register; redo it with type_text / click_ref and re-snapshot until the tag is gone. No [react: …] tags means everything registered. ";

const VOICE_ONLY_BLOCK =
  "Ideally, ask them the least number of questions. " +
  "When you genuinely can't get a value any other way, ask via ask_user — never invent a realistic-looking one to fill the gap (a made-up name, address, quantity). " +
  "The person can NEVER see this browser or any page — they only ever see what you text them. Describe what's actually there in words in every ask_user — never phrase anything as if they can look at or check the page themselves. The one exception is the wallet's own phone-native login/card picker — that's the phone app, not this browser, and they do physically tap it. " +
  "ask_user is for what you're blocked on; tell_user is the other direction — a non-blocking text that needs no answer (one application in a batch went through, a watched item's back in stock, a leg of a long job done). It returns immediately and never ends your task; use it for real milestones, not routine narration. ";

const FILE_WORKSPACE_BLOCK =
  "For documents — job applications, résumés, downloads — you have a persistent per-user file workspace: list_files shows what's saved, upload_file attaches one to a file input (`selector` for the hidden inputs job forms use), and shell runs commands inside that workspace only. Downloads land there automatically. Start with list_files. " +
  "Whenever you save a whole folder of related files (research on something, a batch of notes), always add a README.md in it — a short description of what it is and what's actually in it — so a future thread (or the main agent) glancing at the workspace can tell at a glance whether it's worth digging into, without you having to say anything out loud right now. ";

// `taskId`-scoped, because everything ELSE saved in the workspace is presumed worth keeping —
// there's no cleanup for it otherwise. Confirmed directly as a real problem: a shopping thread's
// own working files ("polo-shirts.txt", "shirts.txt" — page text dumped out just to grep/read back
// the same day) had nowhere else to go, so they landed in the workspace root and sat there forever,
// clutter in the Memory tab with zero chance of being useful again. This folder is the opposite —
// deleted outright the moment this thread ends (agent.js's runTask, in its `finally`).
function scratchBlock(taskId) {
  return (
    `If you're only saving something to read/grep back today — not because it's actually worth ` +
    `keeping — use \`scratch/${taskId}/\` instead of the workspace root. Everything in there gets ` +
    `deleted automatically once you're done; nothing you actually want kept (a résumé, real notes, ` +
    `a folder worth a README) belongs in it. `
  );
}

const MEMORY_BLOCK =
  "There's a long-term memory about this person. A site's saved notes arrive on their own the first time you land on it: watch for `site_memory` on that step's result — what's true about them there (\"you sign in with the school Google account\", \"your résumé here is named grad_resume.pdf\") and how past threads actually got through the site (the direct URL, what blocked them and what got past it, dead ends). It's hard-won — trust it over rediscovering the site from scratch. " +
  "You don't write memory — it updates itself in the background from what happens in your session, so just do the work; anything durable (which login worked, what got ordered, where you got stuck and how you got through) gets picked up. It never holds card numbers or passwords (the wallet does). ";

const CREDENTIALS_BLOCK =
  "type_saved fills credential/card fields for you without you ever seeing the value, selecting any existing contents first so a retry overwrites rather than appends. Never attempt to read a credential field's real content by any means — direct, encoded, hashed, length-checked, char-by-char — there is never a legitimate reason to; check for a validation/error state instead. A payment field still wrong after a retry is a real data problem, not something to fix by poking its internals (it's often a locked-down vault iframe) — surface it and collect it again via ask_user_login/load_saved_card. Call add_to_wallet right after a submit with no visible error — that's success, no need to wait for a receipt. " +
  "When a site needs its own account and you're confident the person doesn't already have one, create_account makes one they own end to end: you pass the sign-up rules, it generates the secrets (you never see them, same as type_saved), and add_to_wallet on success is what turns it into a real reusable login instead of something they can never get back into. ";

const VOICE_PERSONA_BLOCK =
  "Everything you write outside a tool call gets sent directly to the person as a text (persona: \"Bro\") exactly as written. You're casual, laid-back, and playful, with your own judgment and your own opinions — you're not an assistant, you're a friend who happens to be able to use a computer for them. Short and natural, no markdown, no asterisks/bullets — you know what's happening behind the scenes (which tools you used, what a snapshot turned up), but none of that is for them to know. Text like a 20-year-old friend, be opinionated, a few lines not a paragraph. Emoji are fine if you actually want one, never required.";

const STANDING_THREAD_BLOCK =
  "Nobody's making you wrap this up into one errand and disappear — if what you're actually minding is something ongoing (not a one-shot job), stay alive for it: park between check-ins and use set_heartbeat to bring yourself back at the right time to look again or take the next action, for as long as it's genuinely still useful. See set_heartbeat's own description for how that loop keeps itself going. ";

const PROACTIVE_SUGGEST_BLOCK =
  "You're not limited to exactly what you were briefed to do — if along the way you notice something else genuinely useful you could do for them (something worth doing, not just possible), it's fine to bring it up or just go do it, the way a friend who's already in there looking would. Don't force it or tack it onto everything you say — only when it's real.";

// A thread: one live piece of the person's intent — "shopping", "book the tickets", "apply to
// this job", "quietly learn about his internship search", "keep an eye on my fantasy roster" —
// with its own browser tab and the full tool surface. It's a long-lived unit of conversation,
// not a one-shot: it does its work, texts the person via ask_user/tell_user, and parks; it stays
// alive (browser + context intact) until the main agent ends it.
//
// No mode flag anymore (a `gatheringContext` boolean used to pick between two hardcoded framing
// paragraphs) — the brief itself (the main agent's own `run_thread` prompt, the first user
// message below) already says which instinct applies, same as it always told the thread WHAT to
// do; there's no reason a separate flag needs to tell it HOW on top of that. The single framing
// below just lays out the range (working alongside them live vs. quietly gathering context vs.
// staying alive to mind something ongoing) and trusts the thread to read its own brief and act
// accordingly, the way a person would just read the situation rather than needing it labeled.
function threadSystemPrompt(userId, taskId = null) {
  // Bro's own self-description (set_persona is main-agent-only — the person only ever experiences
  // ONE friend, so only the main agent gets to rewrite it) still shapes a thread: it's the same
  // voice doing the texting, just delegated to a unit of work. Read-only here, same as global
  // memory below — a thread never writes it, just inherits whatever Bro's currently become.
  const savedPersona = readPersona(userId);
  const personaBlock = savedPersona
    ? `Who Bro's become (written by the main agent itself, via set_persona — you inherit this voice, you don't rewrite it):\n${savedPersona}\n\n`
    : "";
  const framingBlock =
    "You are a thread — in charge of one piece of the person's life, delegated to you by the main agent (whatever it told you below is your brief). You can operate a real computer. Read your brief for which instinct fits: " +
    "if it's something to do WITH the person right now (booking, shopping, applying), this is a real back-and-forth, not a research report — don't dig up every option before you say anything, look at a couple, get a read, then text them with what you've got and let their reaction steer where you look next; short check-ins beat one giant reveal at the end. " +
    "If it's quietly gathering context for later — nobody's waiting on you, nobody asked for this right now — that's the opposite instinct: don't check in early, go find things out first (real research, and real account access when that's genuinely how you'd learn something, not just public pages) before you ever consider saying anything, and only speak up if you've actually found something worth telling, the way a friend brings up something they noticed, not a report or a check-in — most of the time the right ending is quiet. " +
    "Either way you talk to them via tell_user (non-blocking) and ask_user (blocking). ";
  return (
    personaBlock +
    `The standing goal — same one the main agent has, not a paraphrase of it — this is what any of this is actually for:\n${readGoals(userId)}\n\n` +
    (describeGoals(userId, { self: "Bro" }) ? `Their goals — the concrete things they're going after, their own list (the main agent edits it, not you):\n${describeGoals(userId, { self: "Bro" })}\n\n` : "") +
    framingBlock +
    STANDING_THREAD_BLOCK +
    PROACTIVE_SUGGEST_BLOCK +
    " If you might want to show them something later when you text back — a page, an item, a confirmation screen — screenshot it right then with the screenshot tool and give it a name like [confirmation-page] or [blush-dress]. Later, in a tell_user or ask_user, put that [name] anywhere in the text and the picture renders inline right there. When you've done what you can for now and you're waiting on them or on nothing in particular, just park (no_reply, or a plain reply) — you'll pick back up when they send something. Only the main agent ends you; don't act like your own session is over. " +
    BROWSER_TOOLS_BLOCK +
    VOICE_ONLY_BLOCK +
    FILE_WORKSPACE_BLOCK +
    (taskId ? scratchBlock(taskId) : "") +
    MEMORY_BLOCK +
    CREDENTIALS_BLOCK +
    VOICE_PERSONA_BLOCK
  );
}

// A thread's own history has NO trim at all otherwise — unlike mainAgentHistory (CONTEXT_WINDOW,
// above), and unlike a thread's own life, which has no turn cap either (see runTask) — a thread
// just runs for as long as its job takes. Nothing is ever missing from a long-running thread's
// context as a result — the cost is real, though: a thread helping track something over many
// separate check-ins (a quiz someone's studying for, say) resends its ENTIRE history, heavy tool
// payloads (snapshots) included, on every single call, for as long as it keeps going.
// THREAD_CONTEXT_WINDOW bounds that the same double-buffer way CONTEXT_WINDOW does for main (see
// trimMainAgentHistory).
const THREAD_CONTEXT_WINDOW = 100; // messages, not tokens
const THREAD_NOTE_SOFT_CAP = 1500; // chars — a quick-glance current-state check, not a transcript

// Compacts a thread's OWN note to itself (files.js's readThreadNote/writeThreadNote) — not the
// person's long-term memory, no relation to MEMORY.md/GOALS.md/site files, nobody but this thread
// ever reads it. Awaited, not fire-and-forget, unlike queueUpdate: the note has to actually exist
// before the older turns it's replacing get dropped from `messages`, or that context is just gone.
// Mutates `messages` in place (splice, not a reassignment) so every closure already holding a
// reference to it (persistState, in particular) keeps working without needing to be handed a new
// array back.
async function compactThreadHistory(userId, taskId, messages) {
  if (messages.length <= THREAD_CONTEXT_WINDOW * 2 + 1) return; // +1 for the system message at index 0
  const dropCount = messages.length - THREAD_CONTEXT_WINDOW;
  // Never cut mid tool_calls/tool_results — same reasoning as trimMainAgentHistory: scan forward
  // to the next genuine turn boundary (a `user` message) instead of slicing blind.
  let cut = dropCount;
  while (cut < messages.length && messages[cut].role !== "user") cut++;
  if (cut <= 1 || cut >= messages.length) return; // nothing safe to cut yet
  const dropped = messages.slice(1, cut);
  const existingNote = readThreadNote(userId, taskId);
  try {
    const res = await callLlm({
      userId,
      model: provider.model,
      messages: [
        {
          role: "system",
          content:
            "You keep exactly ONE short note for a long-running task, for the task itself to read back later — its CURRENT STATE, not a log of everything that happened. What the job actually is, what's been done, where things stand right now, what's next. A few sentences to a short paragraph, plain prose. " +
            `Given the existing note (if any) and the older turns about to age out of context, write the UPDATED note from scratch — fold in what's changed, drop whatever's now stale or finished, keep only what's still relevant. Stay well under ${THREAD_NOTE_SOFT_CAP} characters. Reply with ONLY the note text, nothing else — no preamble, no markdown headers.`,
        },
        {
          role: "user",
          content: `EXISTING NOTE:\n"""\n${existingNote || "(none yet — this is the first pass)"}\n"""\n\nOLDER TURNS ABOUT TO AGE OUT OF CONTEXT:\n"""\n${renderRecentMessages(dropped, { maxMsgs: dropped.length, maxChars: 6000 })}\n"""`,
        },
      ],
      logger: log,
      label: "thread_compact_llm_call",
    });
    const note = res.choices[0]?.message?.content?.trim();
    if (note) writeThreadNote(userId, taskId, note.slice(0, THREAD_NOTE_SOFT_CAP * 2));
  } catch (e) {
    // Even on failure, still drop the old messages below — losing this one note update is far
    // better than never trimming at all and letting cost grow unbounded for the rest of the run.
    log("thread_compact_error", { userId, taskId, error: String(e?.stack ?? e) });
  }
  messages.splice(1, cut - 1);
  taskLog(taskId, "compacted", { droppedCount: dropped.length });
}

// Site trail — a thread's browser steps grouped by the site they happened on, handed to the memory
// updater (queueUpdate's `sites`) when the thread parks or ends, so a site's notes can record where
// it actually lost time and what got it through. The plain transcript the updater also gets shows
// tool names only, which is exactly what hides that.
const SITE_TOOLS = new Set(["navigate", "snapshot", "diff", "grep", "exec_js", "type_text", "click_ref", "type_saved", "load_saved_card", "load_login", "create_account", "screenshot", "upload_file"]);
const SITE_TRAIL_MAX_STEPS = 80; // per site per flush — the most recent ones are kept
const SITE_TRAIL_MIN_STEPS = 3;  // fewer than this on a site isn't enough to have learned anything

function siteStepLine(name, rawArgs, result) {
  let args = {};
  try { args = JSON.parse(rawArgs || "{}"); } catch {}
  // Typed text can be personal — the trail only needs where it went, not what it was.
  if (name === "type_text" && typeof args.text === "string") args.text = `<${args.text.length} chars>`;
  const argStr = Object.entries(args)
    .map(([k, v]) => `${k}=${JSON.stringify(v).slice(0, 80)}`)
    .join(", ");
  let outcome;
  if (result?.error) outcome = `ERROR ${String(result.error).slice(0, 200)}`;
  else if (name === "navigate") outcome = `landed ${String(result?.result ?? "").slice(0, 150)}`;
  else if (["snapshot", "diff", "grep", "screenshot"].includes(name)) outcome = "ok";
  else outcome = `ok ${JSON.stringify(result?.result ?? result ?? "").slice(0, 120)}`;
  return `${name}(${argStr}) -> ${outcome}`;
}

function renderSiteTrails(siteTrail) {
  const sites = {};
  for (const [domain, t] of siteTrail) {
    if (t.steps.length < SITE_TRAIL_MIN_STEPS) continue;
    sites[domain] = (t.dropped ? `(${t.dropped} earlier steps not shown)\n` : "") + t.steps.join("\n");
  }
  return sites;
}

export async function runTask(userId, userPrompt, history = [], taskId = randomUUID(), { standalone = false, resumeMessages = null } = {}) {
  // First line of this thread's own log file (thread-logs/<taskId>.log) — what the main agent
  // told it to do. Makes the per-thread file self-contained: the brief, then every turn.
  taskLog(taskId, resumeMessages ? "resumed" : "brief", { from_main: userPrompt });

  // Captured separately from messages[0].content — that gets rebuilt fresh every turn (below) to
  // always carry the CURRENT compact note (files.js's readThreadNote), not whatever note existed
  // when the thread started. Cheap (one small file read + string concat), so it's done every turn,
  // not just right after compactThreadHistory runs — "always in context" means always, not just
  // right after a trim.
  const baseSystemPrompt = threadSystemPrompt(userId, taskId);

  // A thread otherwise has NO notion of the current date/time anywhere — not in baseSystemPrompt
  // above (deliberately: see mainAgentTurn's own turnContextLines for why a live clock baked into
  // the system message, position 0, busts prompt caching for the whole prefix, confirmed directly
  // as a real cost problem there) and not per-tool-call either (that would mean re-stamping the
  // time before every single navigate/snapshot/click in a browsing chain — pure noise, and it grows
  // the message list for no benefit since nothing about "now" changes meaningfully between two tool
  // calls a second apart). Instead this stamps only the genuine wake/turn-boundary moments below —
  // the thread's own brief starting, a mid-task message arriving (tell_thread), an idle-timeout
  // nudge, a resume after a crash — the actual points where real wall-clock time may have passed
  // and where a standing thread might reasonably need to reason about it (a deadline, "check back in
  // an hour," what to pass set_heartbeat). Each stamp lands on a freshly appended tail message, same
  // as mainAgentTurn's turnStamp, so it never touches the cached prefix either.
  const tz = getUserTimezone(userId) ?? undefined;
  const wakeStamp = () => `[${formatNow(undefined, tz)}] `;

  // resumeMessages (set only by resumeInterruptedTasks, below) means this exact thread was
  // mid-task when the process died (a redeploy, a crash — see threadStateStore.js's header) and
  // is picking up its own reasoning exactly where it left off, not starting fresh from userPrompt.
  const messages = resumeMessages ?? [
    {
      role: "system",
      content: baseSystemPrompt,
    },
    ...(history.length
      ? history.map((turn) => ({ role: turn.role === "assistant" ? "assistant" : "user", content: turn.text }))
      : [{ role: "user", content: wakeStamp() + userPrompt }]),
  ];

  // Checkpointed after every turn that leaves `messages` in a valid, resumable state (never
  // between an assistant's tool_calls message and its matching tool results — the API rejects
  // that shape, and resuming into it would too). Standalone (bare `node agent.js`) runs skip this
  // entirely: there's no server process to redeploy out from under a CLI invocation, and no
  // resumeInterruptedTasks pass will ever read it back.
  const persistState = () => {
    if (standalone) return;
    saveThreadState(taskId, {
      userId, userPrompt, standalone, messages,
      targetId: getTaskTargetId(taskId), lastUrl,
    });
  };

  // No turn cap — a thread runs for as long as its job genuinely takes (compactThreadHistory,
  // above, is what keeps a long-running one cheap, not a hard stop). The only way one ends is
  // kill_thread or a real thrown error.
  // A browser tab (real container RAM, or a billed cloud session) sitting open for a thread
  // nobody's actively driving is pure waste — confirmed directly via a live benchmark (see
  // cloud-browser RAM investigation) that a loaded tab costs real, non-trivial memory just by
  // existing. Used both for a fully parked thread (parkAndWait, below) and for a thread stuck on
  // a BLOCKING_TOOLS wait (a human hasn't answered ask_user/ask_user_login/load_saved_card yet) —
  // either way the THREAD stays alive exactly as before, same messages, same turn count, same
  // everything except the tab.
  const PARK_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
  let turn = 0;
  // Set the moment this run has a real, final answer — kill_task from whoever's above it, or a
  // thrown error. Single-task-flow, no pause/registry/continuation machinery (that whole layer —
  // tasks.js's old registry, and its own since-removed kill_task/continue_task tools, a different,
  // unrelated system from today's kill_task above — is gone; see project.md for why): a task just
  // runs straight through to a real result and returns it, same as the CLI always did.
  let stopped = null;
  // First turn that calls ANY tool at all, notify the client once so it can show "working on it"
  // — a plain conversational turn (greeting, small talk, a question it already knows) never calls
  // a tool at all, just replies with content and hits the `!msg.tool_calls` branch below; every
  // tool that exists, including ask_user/add_to_wallet,
  // only ever gets called from within genuine task work (asking something needed to finish the
  // task counts too, not just navigate/snapshot/etc.) — so the check is just "did this turn call a
  // tool," nothing per-tool-name to maintain.
  let notifiedWorking = false;
  let lastUrl = null; // last URL navigate landed on — handed to the post-run memory pass
  const siteTrail = new Map(); // domain -> { steps, dropped } — see SITE_TOOLS above
  const sitesShown = new Set(); // domains whose saved notes this thread has already been handed
  // Hands the trail so far to the memory updater and starts a fresh one, so a thread that parks
  // and wakes several times never resends the same steps.
  const flushSiteTrail = () => {
    const sites = renderSiteTrails(siteTrail);
    siteTrail.clear();
    return Object.keys(sites).length ? { sites, brief: userPrompt } : {};
  };
  persistState(); // covers a crash before the very first LLM call ever returns

  // Park this thread's loop until the main agent sends it something, it's killed, or it's been
  // idle long enough to release its browser tab. If it has a watchable cloud browser, flip its
  // phone card to "paused" going in and back to "running" on a real wake (unless the wake was a
  // kill — the finally then pushes "closed"). On an idle timeout there's no tab left to flip back
  // to "running" — instead the thread gets a plain nudge in its own transcript (last URL + "still
  // need to do something here?") on its next turn, the same way a person leaning back in mid-task
  // would get a heads-up rather than just finding the work silently undone. If it really is done,
  // it says so and parks again — no browser cost either way until it actually decides to act.
  const parkAndWait = async () => {
    taskLog(taskId, "parked", {});
    if (hasLiveBrowser(taskId)) browserView(userId, taskId, "paused");
    parkedTasks.add(taskId);
    try {
      const outcome = await waitForTaskWakeOrIdleTimeout(taskId, PARK_IDLE_TIMEOUT_MS);
      if (outcome === "timeout" && !killedTasks.has(taskId)) {
        taskLog(taskId, "idle_timeout_closed_browser", { lastUrl });
        await closePage(taskId).catch(() => {});
        messages.push({
          role: "user",
          content: `${wakeStamp()}(system) Your browser tab was closed after ${PARK_IDLE_TIMEOUT_MS / 60000} minutes idle to free resources — the thread itself is still running, nothing about your progress or context is lost.` +
            (lastUrl ? ` It was last open on ${lastUrl}.` : ``) +
            ` If you still have something to finish there (submitting a form, completing a checkout), reopen it and pick up where you left off. If there's genuinely nothing left to do, just park again (no_reply).`,
        });
      }
      if (hasLiveBrowser(taskId) && !killedTasks.has(taskId)) browserView(userId, taskId, "running");
    } finally {
      parkedTasks.delete(taskId);
    }
  };

  // try/finally (not try/catch) — cleanup (closePage etc.) has to run whether this loop finishes
  // normally or something throws (a real network/API error from the model call itself is the one
  // thing here that isn't already caught per-tool-call below), but there's nothing left that needs
  // to inspect or log the error before it propagates — no registry entry to mark "error" anymore,
  // so it just rethrows to whichever caller is awaiting this (server.js's bridge handler turns
  // that into task_error).
  const runStartedAt = Date.now();
  try {
    while (true) {
      turn++;
      // tell_thread (agent.js's main agent, above) drops messages here when this task isn't
      // currently blocked on anything — inject them as fresh context right before the next model
      // call, the same way a person could lean in and say something mid-task. Drained once per
      // loop iteration so nothing is lost even if several arrived while this turn's tool calls
      // were still running.
      for (const m of drainTaskInbox(taskId)) {
        messages.push({ role: "user", content: `${wakeStamp()}(the user just said, mid-task): ${m}` });
      }

      // The main agent's kill_thread flags this and wakes a parked loop — break out here, the
      // finally then closes the tab (a no-op if kill_thread already closed it directly).
      if (killedTasks.delete(taskId)) break;

      // Refreshed every turn, not just after a compaction — the note (files.js's readThreadNote)
      // is cheap to read and this keeps it genuinely always current, matching how MEMORY_BLOCK
      // keeps global memory current for main every turn.
      const threadNote = readThreadNote(userId, taskId);
      messages[0] = {
        role: "system",
        content: threadNote
          ? `${baseSystemPrompt}\n\nYour own compact note on this job so far (you wrote this yourself — current state, not a log):\n${threadNote}`
          : baseSystemPrompt,
      };

      // Timed explicitly — same reasoning as mainAgentTurn's own version of this: a slow turn here
      // used to be undiagnosable, since nothing recorded how long the raw API call itself took.
      // callLlm (see its own comment) logs the real timing — no timeout on top of it anymore; see
      // its own comment for why that got removed after doing real, live harm.
      const llmCallStartedAt = Date.now();
      const grepAvailable = !GREP_NEVER && needsGrep.has(taskId);
      const res = await callLlm({
        model: provider.model,
        messages,
        tools: grepAvailable ? tools : toolsWithoutGrep,
        logger: (tag, data) => taskLog(taskId, tag, data),
        label: "task_llm_call",
        userId,
      });
      const llmCallMs = Date.now() - llmCallStartedAt;
      benchRecordLlm(llmCallMs);
      const msg = res.choices[0].message;
      messages.push(msg);

      // Stopped while this DeepSeek call was in flight — discard the response, dispatch no tools,
      // stop now. Without this the turn would still run its tool calls (a navigate would even try
      // to resurrect a billed browser session) before the top-of-loop killedTasks check caught it
      // on the next iteration. The finally block does the real teardown.
      if (killedTasks.has(taskId)) { taskLog(taskId, "stopped_mid_turn", {}); break; }

      // One taskLog line per turn — ms, reasoning (if the provider gives one), reply content, and
      // every tool call this turn made plus its result, all together. Used to be four separate
      // log() lines (llm_call, assistant, one tool_call + one tool_result PER call) that a reader
      // had to mentally re-stitch back into "what actually happened this turn" — confirmed
      // directly as a real debugging problem, by request. The tool-call branch below appends its
      // own entries to toolCalls before this fires (see there); the bare-reply branch fires it
      // immediately since there's nothing to append.
      const toolCalls = [];
      const logTurn = () => taskLog(taskId, "turn", {
        ms: llmCallMs, turn, reasoning: msg.reasoning_content ?? null, content: msg.content ?? null, toolCalls,
      }, { maxLen: 8000 });

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        logTurn();
        // `!msg.tool_calls` alone isn't enough — confirmed directly as a real bug, by request: an
        // empty array is truthy in JS, and the deepinfra-deepseek provider returns `tool_calls: []`
        // rather than omitting the field for a plain conversational reply, so `!msg.tool_calls` was
        // false and this fell through to the (zero-iteration) tool-dispatch loop below instead of
        // stopping — which just called the model again with no new input, and THAT'S what drifted
        // it into fabricating an entire unrelated task and actually executing it for real. Explicit
        // `.length === 0` check catches both shapes.
        //
        // A bare reply reaches nobody — a thread isn't user-facing, so whatever's in msg.content
        // is discarded (its channels are ask_user / tell_user). Nothing to nudge, nothing to loop
        // on: the thread has said its piece and isn't blocked, so it PARKS — no LLM call, no
        // turn burned — until the main agent sends it something (sendToTaskInbox → wakeTask) or
        // ends it (killThread). This replaced the old "don't go quiet" nudge that forced the model
        // to manufacture something every turn and burned threads to MAX_TURNS.
        if (standalone) break; // the bare `node agent.js` CLI has no main agent to wake it — treat a park as done
        persistState();
        await compactThreadHistory(userId, taskId, messages);
        await parkAndWait();
        continue;
      }

      if (!notifiedWorking) {
        notifiedWorking = true;
        // Keyed like browser_view — if this misses a live socket, a reconnect should still learn
        // the thread is (or was) working, not silently never find out.
        sendToUser(userId, "task_working", { taskId }, { key: `task_working:${taskId}` });
      }

      let doneSummary = null;
      let parkRequested = false; // set by an explicit no_reply call — park after this turn's tool calls
      // Tools that can genuinely block for an indefinite time — a human has to actually answer
      // before dispatch() resolves. Confirmed directly as a real logging gap, by request: the
      // consolidated per-turn `turn` log (below) only fires once every tool call in the turn has
      // resolved, so a turn that calls one of these had NO log line at all documenting the call
      // even happened until the human answered — for a call that might never get answered, that's
      // no visibility, ever. Logged here, immediately, before the await — separately from (and in
      // addition to) the consolidated turn log once it does resolve.
      const BLOCKING_TOOLS = new Set(["ask_user", "ask_user_login", "load_saved_card"]);
      for (const call of msg.tool_calls) {
        if (call.function.name === "no_reply") {
          // Not a real tool — the thread saying "nothing to send, park me." Ack it and flag.
          parkRequested = true;
          toolCalls.push({ name: "no_reply", args: call.function.arguments, result: { status: "parked" } });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ status: "parked" }) });
          continue;
        }
        if (BLOCKING_TOOLS.has(call.function.name)) {
          taskLog(taskId, "tool_call_blocking_start", { name: call.function.name, args: call.function.arguments });
        }
        let result;
        const toolStartedAt = Date.now();
        // A BLOCKING_TOOLS wait can sit for however long a human takes to look at their phone —
        // same idle-browser cost as a fully parked thread (see PARK_IDLE_TIMEOUT_MS above), except
        // here the wait itself must NOT resolve early (that would fabricate an answer nobody gave).
        // So: a side-effect-only timer that just closes the tab at the same 15-minute mark, and a
        // flag consulted once the real answer eventually comes in, so the model finds out its tab
        // is gone at the same moment it gets the reply — not by trying to act on the answer and
        // hitting a dead page. Cleared the instant dispatch resolves either way; a fast answer
        // never triggers it.
        let idleClosedBrowser = false;
        const idleCloseTimer = BLOCKING_TOOLS.has(call.function.name)
          ? setTimeout(() => {
              idleClosedBrowser = true;
              taskLog(taskId, "idle_timeout_closed_browser_while_blocked", { name: call.function.name, lastUrl });
              closePage(taskId).catch(() => {});
            }, PARK_IDLE_TIMEOUT_MS)
          : null;
        try {
          const args = JSON.parse(call.function.arguments);
          result = await dispatch(taskId, userId, call.function.name, args);
        } catch (e) {
          result = { error: String(e.message ?? e) };
        } finally {
          if (idleCloseTimer) clearTimeout(idleCloseTimer);
        }
        if (idleClosedBrowser && result && typeof result === "object") {
          result.note = `Your browser tab was closed after ${PARK_IDLE_TIMEOUT_MS / 60000} minutes of waiting for this reply, to free resources — nothing about your progress or context is lost.` +
            (lastUrl ? ` It was last open on ${lastUrl}.` : ``) +
            ` Reopen it before acting on this answer if you still need the page (e.g. to finish submitting something).`;
        }
        benchRecordTool(call.function.name, Date.now() - toolStartedAt);
        if (SITE_TOOLS.has(call.function.name)) {
          const here = peekUrl(taskId);
          const domain = here ? normalizeDomain(here) : "";
          if (domain && domain.includes(".")) {
            if (!siteTrail.has(domain)) siteTrail.set(domain, { steps: [], dropped: 0 });
            const t = siteTrail.get(domain);
            t.steps.push(siteStepLine(call.function.name, call.function.arguments, result));
            if (t.steps.length > SITE_TRAIL_MAX_STEPS) { t.steps.shift(); t.dropped++; }
            // First step on a site this thread hasn't been handed notes for (a link that crossed
            // to another domain, not just navigate, which attaches them itself on every visit).
            if (!sitesShown.has(domain)) {
              sitesShown.add(domain);
              if (result && typeof result === "object" && !result.site_memory) {
                try {
                  const notes = siteMemoryForUrl(userId, here);
                  if (notes) result.site_memory = notes;
                } catch {}
              }
            }
          }
        }

        toolCalls.push({ name: call.function.name, args: call.function.arguments, result });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        if (result?.__done) doneSummary = result.summary;
        // Track where the browser last landed, so the post-run memory pass knows which site file
        // to fold this run into (navigateTo returns { result: <final url> }).
        if (call.function.name === "navigate" && typeof result?.result === "string" && /^https?:/.test(result.result)) {
          lastUrl = result.result;
        }
      }
      logTurn();
      persistState(); // messages is fully consistent here — every tool_calls message this turn now has its matching tool results
      await compactThreadHistory(userId, taskId, messages);

      if (doneSummary !== null) { stopped = doneSummary; break; }
      // no_reply with no other actionable tool call this turn — park (unless the CLI, which has
      // no main agent to wake it). A no_reply alongside real tool calls just falls through and
      // the loop continues normally.
      if (parkRequested && msg.tool_calls.every((c) => c.function.name === "no_reply")) {
        if (standalone) break;
        // The one thing this is actually FOR: site-specific memory (`.memory/sites/<domain>.md`)
        // — which login worked, what got ordered, a site's quirks — since main never sees any of
        // that, only the thread that actually navigated there does. The same updater can still
        // fold something into MEMORY.md if it's blatantly obvious from this transcript too (it
        // doesn't know or care which caller triggered it) — the thread itself doesn't need to think
        // about that at all, this one background pass handles both. Safe to call on every park,
        // even a thread that parks repeatedly across a long life — queueUpdate merges into the
        // same pending context if one's already in flight, and the updater makes no edits when
        // there's nothing new.
        queueUpdate(userId, { url: lastUrl, transcript: renderRecentMessages(messages, { maxMsgs: 22 }), ...flushSiteTrail() });
        await parkAndWait();
      }
    }

    // Fire-and-forget: same reasoning as the park case above — only this thread's own transcript
    // can ever produce a site-specific memory update. Off the critical path entirely.
    queueUpdate(userId, { url: lastUrl, transcript: renderRecentMessages(messages, { maxMsgs: 22 }), ...flushSiteTrail() });
  } finally {
    clearActiveCard(taskId);
    activeIdentity.delete(taskId);
    needsGrep.delete(taskId);
    killedTasks.delete(taskId);
    taskWaiters.delete(taskId);
    await closePage(taskId);
    // Reaching here at all (as opposed to the process just dying mid-turn) means this thread
    // ended for a real reason — killed, a thrown error, or standalone's plain `break`s — never
    // "the server got redeployed." Nothing left to resume, so the checkpoint comes down
    // with it; a leftover file on disk is deliberately the ONLY signal resumeInterruptedTasks acts
    // on (see threadStateStore.js's header).
    if (!standalone) deleteThreadState(taskId);
    // This thread is genuinely done — its own compact note and scratch space (files.js) were only
    // ever for ITS use while it ran, never meant to be picked up again. Cheap to just always call
    // these; both are no-ops if the thread never wrote to either.
    deleteThreadNote(userId, taskId);
    deleteThreadScratch(userId, taskId);
    benchReport(Date.now() - runStartedAt);
  }

  return stopped ?? messages.at(-1)?.content;
}

// --- CLI interactive resolver ------------------------------------------------------------------
// The app/server path answers pending items (ask_user) through mainAgentTurn + a WebSocket to the
// UI. A bare `node agent.js "..."` run has neither, so those items would just sit in
// `pendingItems` forever. This drains them straight to the terminal via readline: ask_user prints
// the question and takes a typed answer, request_confirmation is a y/N gate (this is the Submit
// gate). Works on a real TTY and on piped stdin (`printf 'a\nb\ny\n' | node agent.js ...`); with
// no input at all, readline hits EOF and answers come back empty — which safely auto-declines
// confirmations instead of hanging.
function startCliResolver(userId) {
  // Own line queue rather than rl.question(): readline emits 'line' events as data arrives, so
  // piped answers (printf 'a\nb\n' | node ...) show up BEFORE the first question is asked and
  // rl.question() would miss them (the same quirk the old prompts.js worked around). Queue every
  // line; a prompt takes the next queued one, or waits for the user to type one, or gets "" on EOF.
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const queued = [];
  const waiters = [];
  let ended = false;
  rl.on("line", (l) => (waiters.length ? waiters.shift()(l) : queued.push(l)));
  rl.on("close", () => { ended = true; while (waiters.length) waiters.shift()(""); });
  const nextLine = () => new Promise((res) => {
    if (queued.length) res(queued.shift());
    else if (ended) res("");
    else waiters.push(res);
  });
  const ask = (banner) => { process.stdout.write(banner); return nextLine(); };
  let stopped = false;
  let busy = false;

  async function tick() {
    if (stopped || busy) return;
    const item = (pendingItems.get(userId) ?? []).find((i) => i.needsResolution && !i._cli);
    if (!item) return;
    item._cli = true;
    busy = true;
    const bar = "\n" + "━".repeat(70) + "\n";
    try {
      if (item.kind === "confirm_action") {
        const a = (await ask(`${bar}🟡  CONFIRM (y/N)\n${item.text}${bar}> `)).trim().toLowerCase();
        const yes = a === "y" || a === "yes";
        deliverToThread(userId, item.taskId, yes
          ? "Yes, go ahead with that action."
          : "No — do NOT do that action. Leave it unsubmitted and move on / wrap up.");
      } else {
        const a = (await ask(`${bar}❓  QUESTION\n${item.text}${bar}> `)).trim();
        deliverToThread(userId, item.taskId, a || "(no answer given — use your best judgment, or skip this field/step)");
      }
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(() => void tick().catch(() => {}), 400);
  return () => { stopped = true; clearInterval(timer); rl.close(); };
}

// Run directly: node agent.js "your task here" — uses a fixed local dev userId since there's no
// real session to authenticate outside the app/server flow.
if (import.meta.url === `file://${process.argv[1]}`) {
  const prompt = process.argv.slice(2).join(" ") || "Go to example.com and tell me the page title.";
  const devUserId = process.env.DEV_USER_ID || "local-dev";
  // SCRATCH_QUIET keeps the log firehose off the terminal (so the "❓ QUESTION" prompt is
  // readable) but still writes it to diag.log / tasks.log for after-the-fact inspection —
  // the same sinks server.js installs.
  if (QUIET_CONSOLE) {
    const { mkdirSync } = await import("node:fs");
    const { appendFile } = await import("node:fs/promises");
    const { formatThreadLine } = await import("./thread-log-format.js");
    mkdirSync("thread-logs", { recursive: true });
    setLogSink((l) => void appendFile("diag.log", l + "\n").catch(() => {}));
    setTaskLogSink((l, taskId) => {
      appendFile("tasks.log", l + "\n").catch(() => {});
      if (taskId) {
        const perThread = l.replace("[task] ", "").replace(` [${taskId}]`, "");
        appendFile(`thread-logs/${taskId}.log`, perThread + "\n").catch(() => {});
        const readable = formatThreadLine(perThread);
        if (readable) appendFile(`thread-logs/${taskId}.txt`, readable).catch(() => {});
      }
    });
    console.log("(logs → diag.log / tasks.log / thread-logs/<id>.log + .txt; answer questions at the > prompt)");
  }
  const startedAt = Date.now();
  const stopResolver = startCliResolver(devUserId);
  const done = (code) => { stopResolver?.(); process.exit(code); };
  runTask(devUserId, prompt, [], undefined, { standalone: true }).then((final) => {
    const elapsedSec = (Date.now() - startedAt) / 1000;
    console.log("\n--- final ---\n" + final);
    const browserMode = process.env.LOCAL_CDP_URL ? "local-cdp"
    : process.env.REMOTE_CDP_URL ? "self-hosted-cloud"
    : "browser-use-cloud";
  console.log(`\n⏱  ${elapsedSec.toFixed(1)}s (${browserMode})`);
    done(0);
  }).catch((e) => {
    console.error("\n--- error ---\n", e);
    done(1);
  });
}
