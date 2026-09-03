import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import readline from "node:readline";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage, typeSecret, currentUrl, fileUpload, runShell, drainRecentDownloads, clickRef } from "./tools.js";
import { listFiles } from "./files.js";
import { webSearch } from "./search.js";
import {
  siteKeyFromUrl,
  linkIdentityToSite,
  getIdentity,
  saveIdentity,
  describeIdentity,
  listReusableIdentities,
  findIdentitiesByTitleAndId,
} from "./wallet.js";
import { collectIdentity, pickCard, collectCard, saveCardOnDevice, notify } from "./bridge.js";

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
// commands at all — that's unavoidable given this process is the one driving Browserbase), it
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
  const values = await collectIdentity(userId, {
    label: title,
    identityFields: idAlreadyKnown ? [] : [idField.name],
    secretFields,
    previousValues,
  }, taskId);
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
// `tell_task` tool once it judges the conversation settled it. The resolution comes back as
// whatever natural-language message the main agent decided to relay — not a rigid per-question
// answer array — because the sub-agent reading it is itself an LLM perfectly capable of parsing
// free text against the questions it just asked; forcing a fixed array here would just be
// re-imposing the same rigid structure this whole redesign was about removing.
// Shared by every task-facing call that pauses waiting on a reply from whoever's above it (main,
// or a spawn_parallel worker's own owner task) — ask_user, request_confirmation, and a checkpoint/
// bare-reply pause all funnel through here. Whoever resolves the wait can hand back either a real
// reply (a string — keep running, feed it back as this turn's tool result) or a kill signal (the
// same { __finish: true } shape a cooperative finish already used, now also sent by kill_task —
// see its own comment) — stop the loop right here, regardless of which of the three tools was
// actually blocking. Before this existed, only the checkpoint path checked for a kill signal at
// all; ask_user/request_confirmation just handed it back as if it were literal answer text —
// confirmed directly as a real gap: killing a task blocked on either of those did nothing but
// silently corrupt its next turn, not actually stop it.
function interpretReply(reply, fallbackSummary) {
  if (reply && typeof reply === "object" && reply.__finish) return { __done: true, summary: fallbackSummary ?? "" };
  return { result: typeof reply === "string" ? reply : String(reply ?? "") };
}

async function resolveAskUser(taskId, userId, { questions = [] } = {}) {
  const raw = questions.map((q) => (typeof q === "string" ? q : q.text));
  const spoken = raw.join(" Also, ");
  const message = await waitForVoiceResolution(userId, taskId, "ask_user", spoken);
  return interpretReply(message, "(cancelled)");
}

// --- file workspace: list / upload / shell (see files.js + tools.js). ---
// The three model-facing halves of the "apply to jobs" capability. list_files is also the
// discovery entry point — nothing about the workspace is in the system prompt beyond one
// sentence, so a file task starts by calling this to see what's already saved.
function resolveListFiles(taskId, userId) {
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

// Declining does NOT end the task. A "no" here means "not that specific action," not "abort
// everything": the browser tab, the conversation, and everything already figured out (which
// theatre, which flight) all stay alive. The system prompt tells the model to treat a decline as
// a cue to ask what to do differently (try another option, a different site) and keep going in
// the same task. Same voice-queue path as resolveAskUser above — the sub-agent gets back whatever
// natural-language resolution the main agent relayed (e.g. "yes, go ahead" or "no, try a
// different theatre") and reads it itself rather than a pre-parsed boolean.
async function resolveRequestConfirmation(taskId, userId, { summary }) {
  taskLog(taskId, "confirmation_requested", summary);
  const spoken = `${summary} Ask them to confirm yes or no.`;
  const message = await waitForVoiceResolution(userId, taskId, "confirm_action", spoken);
  return interpretReply(message, "(cancelled)");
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
    if (!pending) return { error: "No newly-added login is pending — add_to_wallet only applies right after ask_user_login." };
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

// The bare no-tool-call-reply path in runTask (below) routes here. There's no separate end_task
// tool any more (deleted, by request: a task that wants to report progress or check in just calls
// ask_user/request_confirmation like it would for anything else, e.g. "toilet paper's in the
// cart, want me to check out?" — one mechanism, not a distinctly-behaving second one). But a task
// still never gets unilateral authority to end itself just by going quiet — a bare reply always
// pauses and waits (waitForCheckpoint, below), for a top-level task exactly like it always has.
// Only kill_task, called by whoever's above it, actually ends it. Checking in (ask_user/
// request_confirmation) is entirely the model's own initiative now, not something the harness
// forces by distinguishing "genuinely done" from "just has nothing to say this turn" — it's told
// (see the system prompt) to reach for ask_user itself the moment it wants to check whether to
// keep going, but nothing bad happens if it doesn't; it just stays open until told otherwise.
//
// A CHILD task (spawn_parallel, depth > 0) is different: its "am I done" judgment is delegated to
// its OWNER task agent, not the person directly — the owner is itself an LLM perfectly able to
// decide whether to keep a worker going, and ask_user/request_confirmation from a worker still
// goes straight to the person as always (a worker can't invent a salary or approve a charge), just
// not this "should this branch keep existing" call. There's no "ask_user, but addressed to my
// owner instead of the person" tool, so a worker's bare reply still reports to its parent and
// pauses (reportToParent) — a real, structurally different relationship from depth 0's, not a
// leftover "checkpoint" concept kept around for its own sake.
async function endOrCheckpoint(taskId, userId, summary, depth) {
  if (depth > 0) {
    // A spawn_parallel worker: report to the parent task agent and pause (tab + context intact).
    // The parent resumes it with a next step (tell_worker -> a string) or ends it (kill_task ->
    // { __finish: true }, same signal either level uses).
    const reply = await reportToParent(taskId, userId, summary);
    return interpretReply(reply, summary);
  }
  // A bare reply from a top-level task always parks and waits — never a self-decided end, whether
  // or not it has outstanding spawn_parallel workers. main can reach it via tell_task/kill_task,
  // and (if it does have outstanding workers) reportToParent's own wake — see its own comment —
  // resolves this the instant any worker reports, without needing main to nudge it at all.
  const reply = await waitForCheckpoint(userId, taskId, summary ?? "");
  return interpretReply(reply, summary);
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
    model: "deepseek-v4-flash",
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

// Every real completion call — mainAgentTurn's loop, runTask's loop, plainChat — goes through
// this instead of calling `llm.chat.completions.create` directly. Used to also wrap each call in a
// 15s timeout + one retry, added after a task sat stuck in total silence for 6+ minutes with no
// error, no log line, nothing. Removed again — by request — after that same timeout killed a
// genuinely-still-working task (fighting a broken Python env + a big pip-install/PDF-parse tool
// result, not actually hung) out from under itself. The real lesson: we never confirmed the
// original silent-hang was actually an unbounded LLM call in the first place — that was a guess,
// not a diagnosis — and neither the task loop nor the voice/main-agent loop has shown a real
// unbounded hang since. A speculative fix for an unconfirmed cause isn't worth false-killing real,
// slow-but-progressing work. If a genuine hang shows up again, diagnose that specific instance
// first (this file's own logging — task_llm_call_attempt, main_agent_llm_call_attempt — makes a
// real one easy to spot now) rather than reintroducing a blanket timeout on a guess.
// `logger`/`label` still let the caller route each call's timing into the right log stream
// (diag.log vs tasks.log) with the right tag — that visibility stays, only the timeout/retry
// wrapping is gone. `signal` is unrelated to any of this — a real, deliberate external
// cancellation (e.g. mainAgentTurn's own call superseded by new speech), passed straight through.
async function callLlm({ model, messages, tools, toolChoice, signal, logger, label }) {
  const startedAt = Date.now();
  const res = await llm.chat.completions.create(
    { model, messages, ...(tools ? { tools } : {}), ...(toolChoice ? { tool_choice: toolChoice } : {}) },
    { signal },
  );
  logger?.(`${label}_attempt`, { attempt: 1, ms: Date.now() - startedAt });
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
// delegate new work (run_task), or relay something to a task that's already running (tell_task).
// See project.md for why this split exists (it didn't, before — a task dispatch used to just
// occupy the whole pipeline until it finished, and a task's own questions were resolved by a rigid
// client-side string match against one fixed "pending question" instead of real reasoning).
// Exported (alongside pendingItems below) purely so an offline harness can construct a realistic
// scenario — real tasks "running," real pending items, real conversation history — and call the
// real mainAgentTurn against the real model, without needing a live browser/voice pipeline to get
// there. See test-prompt-sim.js. Nothing in production code treats these as anything other than
// internal state; exporting them doesn't change how they're used here.
export const runningTasks = new Map(); // userId -> Map(taskId -> { prompt, startedAt }) — bookkeeping only, nothing currently reads it back; kept for future "what's still running" queries

function trackTask(userId, taskId, prompt) {
  if (!runningTasks.has(userId)) runningTasks.set(userId, new Map());
  runningTasks.get(userId).set(taskId, { prompt, startedAt: Date.now() });
}
function untrackTask(userId, taskId) {
  runningTasks.get(userId)?.delete(taskId);
}

// Fire-and-forget: starts the sub-agent in the background. Normal completion always goes through a
// real checkpoint first (killTask) — see resolveEndTaskCheckpoint — which already speaks the
// result to the person the moment the main agent decides to actually finish it, and folds it in via
// the same pending-items list as everything else. The rare paths that never go through a checkpoint
// at all — hitting MAX_TURNS, or the sub-agent throwing — are a known, deliberately unhandled edge
// case for now (just logged, not surfaced to the user) rather than a separate "announcement"
// pending-item kind, which existed here before and was confusing enough (a second, mostly-dormant
// concept alongside real checkpoints) to just delete rather than keep half-explaining.
function spawnTask(userId, taskId, prompt) {
  trackTask(userId, taskId, prompt);
  runTask(userId, prompt, [], taskId)
    .then((result) => {
      untrackTask(userId, taskId);
      if (finishedByMainAgent.delete(taskId)) return;
      taskLog(taskId, "task_ended_without_checkpoint", { result: String(result ?? "Done.") });
    })
    .catch((e) => {
      untrackTask(userId, taskId);
      finishedByMainAgent.delete(taskId);
      taskLog(taskId, "task_ended_without_checkpoint", { error: String(e.message ?? e) });
    });
}

// --- spawn_parallel: a task agent fans its work out across several child agents that run at the
// SAME time, each in its own browser tab, then collects their results. "check these 5 theaters",
// "fill these 3 job applications" — genuinely independent chunks, not one linear flow split up.
//
// A child is just another runTask with its own fresh taskId at depth+1. tools.js already keys the
// live Page (and every per-task map: snapshots, sensitive refs, cleanups, ...) by taskId, so a
// distinct taskId is a distinct tab with zero extra plumbing — N children = N real concurrent
// browsers (own Chrome each under LOCAL_STORAGE_STATE_FILE; own Browserbase session otherwise).
// activeCard/activeIdentity/taskInboxes/pendingItems are all taskId-keyed too, so children don't
// step on each other or on the parent.
//
// This call BLOCKS until every child has finished (each child's own genuine completion, or its
// owner ending it via kill_task — see endOrCheckpoint), then returns one entry per child. A child that
// needs the user (ask_user / request_confirmation) parks a pending item under its OWN taskId; the
// main agent sees it, answers with tell_task(<that childId>, ...) — the childId is right there in
// the pending-item text — and the child unblocks and continues. Nesting is capped at one level:
// a child has no spawn_parallel tool.
const MAX_PARALLEL = 6;

// taskId -> short human label for a child, so a child's checkpoint/question reads
// "[Regal LA Live] which showtime?" instead of a bare UUID when the user hears it.
const taskLabels = new Map();

// --- spawn_parallel workers: the task agent (depth 0) is to its parallel workers exactly what the
// conversational main agent is to tasks. spawn_parallel returns immediately; each worker runs in
// its own tab, and when it checks in with a bare reply (no tool call — see endOrCheckpoint) it
// REPORTS to the parent and pauses (tab + context intact) instead of dying — a real ask_user/
// request_confirmation still goes straight to main/the person, same as always, only the "is this
// branch done" judgment is delegated to the parent. The parent sees the report on its next loop
// turn, then either
// tell_worker(label, "<next step>") to resume it, or kill_task(label) to end it. A bare reply from
// the parent while any worker is still outstanding checkpoints up to main like any other pending
// item (see runTask's own comment on this — a worker reporting in the meantime just waits in
// workerReports until the checkpoint is resolved and this loop's next turn drains it).
// Everything still open is force-ended when the parent task itself ends.
//
//   workers:        parentTaskId -> Map(childId -> { label, status:"running"|"paused"|"done", report, resolve })
//   workerReports:  parentTaskId -> [{ label, summary }]  — drained at the top of the parent's loop
//   workerParent:   childId -> parentTaskId
//   workerPromises: parentTaskId -> [Promise]             — so the parent can await a clean shutdown
//   workerKilled:   Set(childId)                          — a running worker breaks its loop on next turn
// A real per-user browser/tab resource cap would slot in here later (cloud desktop = finite
// browsers × tabs); for now MAX_PARALLEL is the only limit, per spawn_parallel call.
const workers = new Map();
const workerReports = new Map();
const workerParent = new Map();
const workerPromises = new Map();
const workerKilled = new Set();

function workerRoster(parentTaskId) {
  return [...(workers.get(parentTaskId)?.values() ?? [])]
    .filter((w) => w.status !== "done")
    .map((w) => `[${w.label}] ${w.status}`);
}
function hasOutstandingWorkers(parentTaskId) {
  return [...(workers.get(parentTaskId)?.values() ?? [])].some((w) => w.status !== "done");
}
function drainWorkerReports(parentTaskId) {
  const r = workerReports.get(parentTaskId) ?? [];
  workerReports.delete(parentTaskId);
  return r;
}

// A worker calls this from endOrCheckpoint (depth > 0): queue the report for the parent, mark the
// worker paused, and block until the parent resumes it (tell_worker -> a string) or ends it
// (kill_task / parent-task-end -> { __finish: true }).
//
// Also wakes the owner immediately if it's currently just sitting parked with nothing else to do
// (a "checkpoint" pending item — a bare reply, "waiting on my workers") — otherwise a report just
// sat in `workerReports` until the owner's loop happened to resume for some OTHER reason (main
// nudging it via tell_task), which could be an arbitrarily long wait even though the owner had
// everything it needed to decide right then. The owner doesn't need every sibling back before it
// can act — Metreon reporting good seats is reason enough to tell the user and kill_task the
// others, without waiting on Regal/Cinemark too. Deliberately narrow: only a "checkpoint" item
// gets auto-resolved this way — if the owner is instead parked on a real question it asked the
// user on its own behalf (ask_user/confirm_action), a worker reporting isn't an answer to THAT,
// so it's left alone and just queues normally.
function reportToParent(childId, userId, summary) {
  const parentTaskId = workerParent.get(childId);
  const w = workers.get(parentTaskId)?.get(childId);
  const label = w?.label ?? taskLabels.get(childId) ?? "worker";
  if (!workerReports.has(parentTaskId)) workerReports.set(parentTaskId, []);
  workerReports.get(parentTaskId).push({ label, summary: summary ?? "" });
  const items = pendingItems.get(userId) ?? [];
  const idx = items.findIndex((i) => i.taskId === parentTaskId && i.kind === "checkpoint");
  if (idx !== -1) {
    const [item] = items.splice(idx, 1);
    item.resolve(`(worker [${label}] just reported back — see below)`);
  }
  return new Promise((resolve) => {
    if (w) { w.status = "paused"; w.report = summary ?? ""; w.resolve = resolve; }
  });
}

async function resolveSpawnParallel(parentTaskId, userId, { tasks = [] } = {}, depth = 0) {
  if (depth > 0) return { error: "spawn_parallel can't be nested — a worker has no spawn_parallel tool." };
  const specs = (Array.isArray(tasks) ? tasks : [])
    .map((t) => (typeof t === "string" ? { task: t } : t))
    .filter((s) => s && typeof s.task === "string" && s.task.trim())
    .slice(0, MAX_PARALLEL);
  if (!specs.length) return { error: "spawn_parallel needs a non-empty `tasks` array of { task, label } (or task strings)." };

  const reg = workers.get(parentTaskId) ?? new Map();
  workers.set(parentTaskId, reg);
  if (!workerPromises.has(parentTaskId)) workerPromises.set(parentTaskId, []);
  const taken = new Set([...reg.values()].map((w) => w.label.toLowerCase()));

  specs.forEach((s, i) => {
    const childId = randomUUID();
    let label = (s.label && String(s.label).trim()) || `worker ${reg.size + i + 1}`;
    while (taken.has(label.toLowerCase())) label = `${label} (2)`;
    taken.add(label.toLowerCase());
    reg.set(childId, { label, status: "running", report: null, resolve: null });
    workerParent.set(childId, parentTaskId);
    trackTask(userId, childId, `[${label}] ${s.task}`);
    // Fire and forget — the worker talks back via reportToParent, not this promise. Kept only so
    // the parent's finally can await a clean shutdown.
    const p = runTask(userId, s.task, [], childId, depth + 1, label).catch((e) => {
      taskLog(childId, "worker_crashed", { label, error: String(e?.message ?? e) });
    });
    workerPromises.get(parentTaskId).push(p);
  });
  taskLog(parentTaskId, "spawn_parallel", { started: workerRoster(parentTaskId) });

  return {
    started: [...reg.values()].filter((w) => w.status === "running").map((w) => w.label),
    workers: workerRoster(parentTaskId),
    note: "Workers are running, each in its own tab. Their reports arrive as messages as they finish — a bare reply from you now just waits for the next one. Use tell_worker(label, ...) to give a paused worker its next step, kill_task(label) when a branch is done. You can call spawn_parallel again to add more.",
  };
}

// tell_worker — the task agent's own tell_task, for its spawn_parallel workers. Resolves a paused
// worker's checkpoint so it continues with the given next step (its page + context intact); if the
// worker is still running, drops the message in its inbox for its next loop iteration.
async function resolveTellWorker(parentTaskId, { label, message } = {}) {
  const reg = workers.get(parentTaskId);
  const hit = [...(reg?.entries() ?? [])].find(
    ([, w]) => w.status !== "done" && w.label.toLowerCase() === String(label ?? "").toLowerCase(),
  );
  if (!hit) return { error: `No active worker "${label}". Open: ${workerRoster(parentTaskId).join(", ") || "none"}` };
  const [childId, w] = hit;
  const msg = String(message ?? "");
  if (w.status === "paused" && w.resolve) {
    const r = w.resolve;
    w.resolve = null; w.status = "running"; w.report = null;
    r(msg);
    return { status: "resumed", label: w.label, workers: workerRoster(parentTaskId) };
  }
  sendToTaskInbox(childId, msg);
  return { status: "queued", label: w.label, workers: workerRoster(parentTaskId) };
}

// kill_task — an owner task's own version of the main agent's kill_task, same judgement: don't
// end a branch just because it reported back, only once its work is actually complete or you've
// decided you don't need it any more (e.g. one sibling found a good enough answer). Ends the named
// worker(s) by label(s) or all — paused -> resolve with __finish so interpretReply (see its own
// comment) stops its loop and its finally closes its tab; running -> flag it to break on its next
// turn AND close its tab right now directly, same two-pronged approach the main-agent-level
// kill_task uses, so a still-working worker's browser dies immediately rather than waiting for it
// to next notice the flag.
async function resolveKillTask(parentTaskId, { label, labels, all } = {}) {
  const reg = workers.get(parentTaskId);
  if (!reg || ![...reg.values()].some((w) => w.status !== "done")) {
    return { error: "No open worker tabs — nothing from a spawn_parallel to end." };
  }
  const want = [label, ...(Array.isArray(labels) ? labels : [])].filter(Boolean).map((l) => String(l).toLowerCase());
  const targets = [...reg.entries()].filter(([, w]) => w.status !== "done" && (all || want.includes(w.label.toLowerCase())));
  if (!targets.length) return { error: `No worker matched. Open: ${workerRoster(parentTaskId).join(", ") || "none"}` };

  const closed = [];
  for (const [childId, w] of targets) {
    if (w.status === "paused" && w.resolve) {
      const r = w.resolve;
      w.resolve = null; w.status = "done";
      r({ __finish: true });
    } else {
      workerKilled.add(childId); // running — its loop breaks on the next turn
      closePage(childId).catch(() => {}); // and its browser dies right now, not just once it notices
    }
    closed.push(w.label);
  }
  return { closed, still_open: workerRoster(parentTaskId) };
}

// --- Task inbox: lets tell_task steer a task that's still running on its own (hasn't hit any
// ask_user/confirm/login checkpoint yet, so there's no open bridge request to resolve). A message
// just gets dropped here and picked up at the very top of the sub-agent's own next loop iteration
// (see runTask below) — not a kill/interrupt, just new context injected into its own reasoning, the
// same way a person could lean in and say something to someone already mid-task. A task that IS
// currently blocked on an open item doesn't use this at all — see deliverToTask, which resolves
// that directly instead.
const taskInboxes = new Map(); // taskId -> string[]

function sendToTaskInbox(taskId, message) {
  if (!taskInboxes.has(taskId)) taskInboxes.set(taskId, []);
  taskInboxes.get(taskId).push(message);
}

// Called once per runTask loop iteration, before the next model call — see runTask below.
function drainTaskInbox(taskId) {
  const msgs = taskInboxes.get(taskId);
  taskInboxes.delete(taskId);
  return msgs ?? [];
}

// --- Voice notifications: ask_user/request_confirmation (resolveAskUser/resolveRequestConfirmation
// above) no longer go straight to the client at all. They park here instead, in one flat list of
// "pending items" per user — every live checkpoint or question from every background task, all
// shown to the main agent every turn (one fresh one at a time — see describePendingItems). There's
// no queue, no single "open slot," no promotion step: the main agent just always sees what's
// pending and uses its own judgment about when and how to bring it up — fold it into an ongoing
// conversation if that fits, wait for a better moment, or (when proactively pinged because the
// user's gone idle) decide whether it's actually worth surfacing right now.
//
// An item leaves this list one of two ways, one per kind (below). `checkpoint`/`question`:
// `tell_task`/`kill_task` — a sub-agent genuinely blocked and waiting, so tell_task delivers a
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

// userId -> true while a REAL reactive mainAgentTurn call (a genuine answer from the user, text
// or voice) is actually being processed — see mainAgentTurn's wrapper, just above its real
// implementation, for where this gets set/cleared. checkStuckItems consults this so its
// reminder can never fire into a race against an answer that's already on its way in.
const liveTurnInFlight = new Set();

// userId -> ms timestamp of the last time they were caught actually mid-input — either Deepgram
// transcribing real words (not silence/noise, see the dgWs handler in server.js) or a debounced
// "still typing" ping from the chat box (BroBackgroundService.sendTypingFromJs, over the native
// bridge socket — see BroBackgroundPlugin.kt's `typing` method). A second, narrower signal than
// liveTurnInFlight: that only covers the time AFTER a finished message has been dispatched; this
// covers the time WHILE they're still composing it, voice or text, before it's even been
// finalized and sent. Without it, the 90s reminder could fire (and get spoken over TTS, or land
// as a stray reply while a draft is still being typed) at the exact moment someone's still
// mid-answer on the very question it's about to re-ask.
const lastUserActivityAt = new Map();
const RECENT_ACTIVITY_MS = 5_000;

export function markUserActivity(userId) {
  lastUserActivityAt.set(userId, Date.now());
}

function recentlyActive(userId) {
  const t = lastUserActivityAt.get(userId);
  return t != null && Date.now() - t < RECENT_ACTIVITY_MS;
}

export function setClientIdle(userId) {
  log("client_idle_received", { userId }); // real receipt, not just the flag flipping — see maybeSurfaceNow's own logging for what happens next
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
// called unlock_wallet/run_task minutes earlier, the array it handed back to the model never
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

// Keeps mainAgentHistory bounded without ever leaving a `role: "tool"` message whose matching
// `tool_calls` assistant message got trimmed away — the OpenAI-compatible API rejects that shape
// outright. Only ever cuts at a `role: "user"` message (a genuine turn boundary — nothing earlier
// in a turn ever depends on it), scanning forward from the target length to the next one instead of
// slicing blind.
const MAIN_AGENT_HISTORY_CAP = 60;
function trimMainAgentHistory(messages) {
  if (messages.length <= MAIN_AGENT_HISTORY_CAP) return messages;
  const dropCount = messages.length - MAIN_AGENT_HISTORY_CAP;
  let cut = dropCount;
  while (cut < messages.length && messages[cut].role !== "user") cut++;
  return messages.slice(cut);
}

export function setDnd(userId, on) {
  if (on) dndUsers.add(userId);
  else dndUsers.delete(userId);
}

// Called by resolveAskUser/resolveRequestConfirmation instead of going straight to bridge.js — the
// returned promise only resolves once the main agent's own tell_task call delivers a value for
// this exact item (see deliverToTask below).
function waitForVoiceResolution(userId, taskId, kind, text) {
  return new Promise((resolve) => {
    enqueueVoiceItem(userId, { taskId, kind, text, askedAt: null, resolve, needsResolution: true });
  });
}

// A depth-0 task's bare reply always parks here — never a self-decided end (see endOrCheckpoint's
// own comment). `tell_task` (deliverToTask, generic across every needsResolution kind) just hands
// back whatever string the main agent decided, which this treats as "keep going" — the sub-agent's
// own loop continues, deciding for itself what that means. `reportToParent`'s own wake (see its
// comment) can also resolve this directly the instant any worker reports, without needing main at
// all. Only `killTask` actually ends it.
function waitForCheckpoint(userId, taskId, text) {
  return new Promise((resolve) => {
    enqueueVoiceItem(userId, { taskId, kind: "checkpoint", text, askedAt: null, resolve, needsResolution: true });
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
// `text` is what the main agent actually says (see buildFreshItemNudge below) — for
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
// however long a real human takes to look at their phone) — same non-blocking shape as run_task.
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
  // request() rejects outright (e.g. "No app connected") rather than returning an {error} object
  // on some failure paths. An unhandled rejection here would never call item.resolve at all,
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

// The main agent's "stop this task" call — one verb, works on a task in ANY state: paused on a
// question/checkpoint, or actively mid-turn with nothing pending at all. Replaces finish_task
// (which only ever worked on a task already paused, and only actually resolved anything for a
// "checkpoint"-kind item — calling it on an "ask" silently orphaned the promise, never resolving
// it) — kill_task is a strict superset: no kind-based branching, no "does this even apply to the
// task's current state" guessing.
//
// Always does all three of these, unconditionally — whichever are relevant take effect, the rest
// are harmless no-ops:
//   1. Close its browser tab right now, regardless of what it was doing. This alone is often not
//      enough to actually stop the task's own loop promptly — confirmed directly, live: a task
//      that just gets tool errors back (not a thrown exception) from a dead browser will happily
//      keep retrying for many more turns rather than noticing anything's wrong. Hence 2 and 3.
//   2. If it's paused on a pendingItems entry (any kind — ask, checkpoint, confirm), resolve it
//      with the same { __finish: true } signal a real, cooperative finish already used —
//      resolveAskUser/resolveRequestConfirmation/checkpoint resolution all now recognize this via
//      the shared interpretReply() and stop their own loop the moment they see it (see its own
//      comment) — not just checkpoints, the way finish_task used to be limited to.
//   3. If it's NOT paused on anything (actively running), flag it in `workerKilled` — checked at
//      the top of runTask's own loop (see there), same mechanism kill_task already used for a
//      still-running spawn_parallel worker, now checked regardless of depth so it works for a
//      main-agent-level task too, not just a worker.
// Excludes wallet_pending — it has a `resolve`, but calling it here would hand back a kill
// sentinel where load_saved_card/ask_user_login expect a real wallet result, mid a real
// phone-side UI/biometric round trip. unlock_wallet is the only thing allowed to resolve that one.
const finishedByMainAgent = new Set();
function killTask(userId, taskId) {
  const items = pendingItems.get(userId) ?? [];
  const idx = items.findIndex((i) => i.taskId === taskId && i.kind !== "wallet_pending");
  if (idx !== -1) {
    const [item] = items.splice(idx, 1);
    finishedByMainAgent.add(taskId);
    item.resolve({ __finish: true });
  }
  workerKilled.add(taskId); // no-op if it's not actually running right now — just a flag, checked once
  closePage(taskId).catch(() => {}); // best-effort; already tolerant of being called on an already-closed/nonexistent page
  return { status: "killed" };
}

// Just appends — no promotion, no single-slot gate, no batching. Every pending item is always
// fully visible to the main agent on every turn (see mainAgentTurn); this only exists to also kick
// off a proactive check the instant something new comes in, in case the client's already idle.
function enqueueVoiceItem(userId, item) {
  if (!pendingItems.has(userId)) pendingItems.set(userId, []);
  // A child of a spawn_parallel task has a human label — fold it into the text so the user hears
  // which parallel branch this question/checkpoint is about, not just an opaque id.
  const label = taskLabels.get(item.taskId);
  if (label && !item.text?.startsWith(`[${label}]`)) item.text = `[${label}] ${item.text ?? ""}`.trimEnd();
  item.askedAt = Date.now(); // stamped here, not by the caller — every item is live in context immediately, nothing waits to be "promoted"
  item.mentioned = false; // flips true the first time describePendingItems actually shows this to the model — see its own comment
  pendingItems.get(userId).push(item);
  maybeSurfaceNow(userId); // no-ops until the client actually reports being idle — see its own comment
}

// Builds the system line(s) describing everything currently pending for this user. Split into two
// groups by `item.mentioned` — set true, right here, the instant an item is shown to the model for
// the first time (reactive or proactive; see mainAgentTurn). This is the actual fix for a real
// live bug, by request: the old single block always said "nothing has been said about any of these
// yet," which stayed literally true forever even after the model had already brought something up —
// so every later turn looked exactly like the first time, and it kept re-announcing the same thing.
// Now a "live notification" — something worth deciding whether to surface — is specifically an
// UNMENTIONED item; once mentioned, it drops out of that framing entirely and becomes plain
// background fact (still resolvable via tell_task/kill_task whenever the actual answer comes in,
// however many turns later that takes), not something nudging toward a repeat mention. No "don't
// repeat yourself" wording needed for that — simply not framing it as new is enough.
// Resolution-mode only now — by request, after tracing a real, reproduced hallucination directly:
// this used to also carry the "say it now, naturally" directive for whichever item was freshest,
// competing with (and losing to) recency — the model's own LAST message was generic silence
// filler, while the actual question sat here, earlier in the system prompt, and got missed twice
// in a row despite being correctly present (confirmed via main_agent_pending_context logs both
// times). That directive moved entirely to a one-time nudge message mainAgentTurn builds fresh
// for whichever single item just got marked `mentioned` below, placed as the LAST message instead
// — maximum recency, built from the item's own real text/kind, not a generic placeholder. This
// function's only remaining job is telling the model what's still outstanding and what to do once
// an answer actually comes back (tell_task/kill_task/unlock_wallet) — never a "say this" push.
// Fresh vs already-mentioned items no longer need different wording as a result — both render the
// same way now — but the ONE-per-turn pacing on flipping `mentioned` is unchanged and still
// matters: it's what keeps maybeSurfaceNow (see its own comment) nudging one thing at a time.
function describePendingItems(items) {
  if (!items.length) return null;
  const freshAll = items.filter((item) => !item.mentioned).sort((a, b) => a.askedAt - b.askedAt);
  // mentionedAt stamps the moment this became "the model's problem to resolve" — checkStuckItems
  // (see its own comment) uses it to catch exactly the failure mode that motivated it: the model
  // spoke an item's answer/acknowledgment but never actually called tell_task/kill_task/
  // unlock_wallet, silently wedging hasActiveUnresolvedAsk shut for this user forever. Confirmed
  // directly as a real, live bug, not a hypothetical — a checkpoint got a spoken "okay, three it
  // is" reply with zero tool calls, and every proactive surface for that user died silently from
  // that point on, with nothing anywhere pointing at why.
  if (freshAll.length) { freshAll[0].mentioned = true; freshAll[0].mentionedAt = Date.now(); } // this turn's one nudge-worthy item, if any
  // Anything still unmentioned past that (a second, third... fresh item queued behind it) stays
  // genuinely invisible here — not shown, not marked — so it gets its own real turn later instead
  // of being buried under this one. Only items that have actually been shown (just-flipped above,
  // or already mentioned on some earlier turn) appear at all.
  const visible = items.filter((item) => item.mentioned);
  if (!visible.length) return null;

  const lines = visible.map((item) => {
    // checkStuckItems (see its own comment) sets `reminded` once it's had to nudge this item —
    // same pending-items flow either way, just a stronger line once it's actually overdue, so the
    // model can't mistake "still waiting" for "nothing to worry about yet."
    const overdue = item.reminded
      ? " [REMINDER — you already said something about this and it's STILL unresolved: if you already " +
        "have their answer, you just forgot to actually call the tool — do it now, then reply with " +
        "nothing; if they truly haven't answered, ask again, out loud, right now.]"
      : "";
    if (item.kind === "wallet_pending") {
      return `- task ${item.taskId} ${item.text}${overdue} — still hasn't reached their phone; call ` +
        `unlock_wallet(${JSON.stringify(item.taskId)}) whenever it's actually the right moment — that's the ` +
        `thing that actually sends it. Call it bare; say something about it out loud in your NEXT response ` +
        `instead (content in this same response as the call is never spoken).`;
    }
    if (item.kind === "self_ask") {
      // No taskId, no tell_task/kill_task — this isn't task-originated, see flagQuestion's own
      // comment. It clears itself the moment a real reactive turn happens; nothing to call here.
      return `- you asked: "${item.text}"${overdue} — still waiting on their answer.`;
    }
    return `- task ${item.taskId}: "${item.text}"${overdue} — call tell_task/kill_task(${JSON.stringify(item.taskId)}, ...) once resolved.`;
  });
  return `Pending, for your own context — resolve once you actually know the answer:\n${lines.join("\n")}`;
}

// Builds the one-time "say this now" nudge for whichever single item describePendingItems just
// marked fresh (see its own comment for why this moved out of the system prompt) — per-kind,
// mirroring the same real content that used to live in describePendingItems' fresh-item text.
// Used on BOTH proactive and reactive turns now — confirmed directly as a real, live bug, by
// request: describePendingItems flips `mentioned` the instant an item is shown, on every turn,
// but this nudge used to only ever get attached on a proactive turn (built as the whole final
// message). A REACTIVE turn that happened to run describePendingItems right when an item went
// fresh still flipped it to `mentioned: true` — with nothing anywhere actually telling the model
// to say it — so it silently became "already asked" without ever being asked, permanently
// blocking every later proactive check-in too (hasActiveUnresolvedAsk never clears). Now every
// turn that marks something fresh also carries this nudge, one way or another — see the two call
// sites below for how it's attached differently reactive vs proactive. Persisted into
// mainAgentHistory like any other message once this turn completes (no sanitizing/stripping, by
// request) — the model is expected to correctly read it later as "a background task told me
// this," the same way it already has to distinguish other injected content (e.g. "(the user just
// said, mid-task): ..." in runTask's own loop) from real speech.
function buildFreshItemNudge(item) {
  if (item.kind === "checkpoint") {
    return `(A background task just reported back: "${item.text}" — bring this up now, naturally, as part of ` +
      `the conversation, and ask something concrete about what's actually next for it, not a generic "anything ` +
      `else.")`;
  }
  if (item.kind === "wallet_pending") {
    // `item.text` already IS the thing worth saying — load_saved_card's fixed "needs a payment
    // method," or whatever `context` the model gave ask_user_login (could be first-time
    // collection, could be a retry explaining what just went wrong — this function doesn't need
    // to know which; the model already said the right thing once, when it called the tool).
    return `(A background task needs its login/payment released to your phone now — call ` +
      `unlock_wallet(${JSON.stringify(item.taskId)}) bare, no reply text in this same response (it's silently ` +
      `discarded); then, in your very next response, mention it naturally, in your own words, not a verbatim ` +
      `read-out: "${item.text}")`;
  }
  return `(A background task needs this asked now: "${item.text}" — ask it now, naturally, in your own words, ` +
    `not a verbatim read-out of the quoted text, as a normal part of the conversation.)`;
}

// Proactively checks in, unprompted — called the instant something new is queued, and again every
// time an item resolves (deliverToTask/killTask). Only actually does anything if the client last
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
  const hasFreshItem = items.some((i) => !i.mentioned);
  if (!hasFreshItem) { log("maybe_surface_now_skip", { userId, reason: "no_fresh_item" }); return; }
  // Confirmed directly as a real gap, by request: without this, a fresh item could fire a
  // proactive check-in while an EARLIER item was already asked and still sitting unresolved
  // (mentioned: true, needsResolution: true — every kind sets this, see pendingItems' own
  // comment) — piling a second thing onto the user on top of a question they haven't answered
  // yet, instead of waiting for that one to actually resolve first. One outstanding ask at a
  // time, same discipline describePendingItems already enforces for what's shown in a single
  // turn (see its own comment), extended here to when a turn gets triggered at all.
  const hasActiveUnresolvedAsk = items.some((i) => i.mentioned && i.needsResolution);
  if (hasActiveUnresolvedAsk) { log("maybe_surface_now_skip", { userId, reason: "already_has_unresolved_ask" }); return; }
  if (dndUsers.has(userId)) { log("maybe_surface_now_skip", { userId, reason: "dnd" }); return; }
  if (!clientIdle.has(userId)) { log("maybe_surface_now_skip", { userId, reason: "not_confirmed_idle" }); return; }
  clientIdle.delete(userId); // consumed — about to occupy the conversation again
  log("maybe_surface_now_firing", { userId });
  // try/catch, not a bare await — confirmed directly as a real gap: nothing here used to catch a
  // thrown error, so a failure would just vanish as an unhandled rejection with zero trace in
  // diag.log, indistinguishable from "this branch was never reached at all." Whatever actually
  // happened (a real answer, or a real error) is now always logged either way — no more silent
  // third option.
  try {
    const { reply, taskIds } = await mainAgentTurn(userId, [], null);
    log("maybe_surface_now_result", { userId, reply, taskIds });
    notify(userId, "main_reply", { reply, taskIds, proactive: true });
  } catch (e) {
    log("maybe_surface_now_error", { userId, error: String(e?.stack ?? e) });
  }
}

// Watches for exactly the failure mode that motivated it, confirmed live: the model spoke an
// item's resolution out loud (acknowledged the user's answer, asked its own question) but never
// actually called the tool that clears it (tell_task/kill_task/unlock_wallet) — leaving
// hasActiveUnresolvedAsk permanently true for that user, silently killing every future proactive
// surface with nothing anywhere pointing at why. Confirmed directly: a checkpoint got a spoken
// "okay, three it is" reply with zero tool calls, and three separate background tasks' real
// questions sat unheard for the rest of the session as a result. Rather than trust the model to
// remember every single time, this gives it a scheduled second chance: STUCK_REMINDER_MS after an
// item was last mentioned with no resolution, force an extra turn. The model either (a) already
// has the user's answer and just forgot the tool call — calls it now, replies with nothing — or
// (b) the user genuinely never answered — asks again, out loud. Either way the deadlock breaks;
// this is a recovery path, not a substitute for calling tools promptly the first time.
//
// 30s was tried first and confirmed directly, live, to be actively wrong: a real multi-part
// question ("US-only or also international? Which of these 28 are actually SWE roles? Anything
// missing from your resume?") routinely takes a person well over 30s to actually answer — the
// reminder kept firing mid-thought, before the answer even arrived, and the injected nudge text
// (a one-off message bolted onto whatever else was pending) sometimes got spoken back AFTER the
// real answer had already landed, reading as the assistant ignoring what was just said and
// re-litigating stale, sometimes contradictory questions in the same breath. 90s gives a real
// multi-part answer room to actually happen first; liveTurnInFlight/recentlyActive below close
// the race that made stale reminders cross with live answers; and reusing describePendingItems'
// own per-item line (via `reminded`, a `[REMINDER]` tag on the SAME pending-items text, not a
// separate injected message) keeps this one consistent, single flow instead of a second parallel
// channel for "things the model might see."
const STUCK_REMINDER_MS = 90_000;

async function remindStuckItem(userId, stuck) {
  stuck.reminded = true; // describePendingItems renders the stronger [REMINDER] line for this from here on
  log("stuck_item_reminder_firing", { userId, taskId: stuck.taskId, kind: stuck.kind, elapsedS: Math.round((Date.now() - stuck.mentionedAt) / 1000) });
  // message: null — same call shape as maybeSurfaceNow. The item's own [REMINDER]-tagged line
  // (already flipped above) is what carries the urgency into this turn, not a bespoke message.
  const { reply, taskIds } = await mainAgentTurn(userId, [], null);
  log("stuck_item_reminder_result", { userId, reply, taskIds });
  // Empty/whitespace reply is the expected shape of "I just fixed my own bookkeeping, nothing to
  // say out loud" (case a above) — don't push a blank utterance down to the client for that.
  if (reply && reply.trim()) notify(userId, "main_reply", { reply, taskIds, proactive: true });
}

async function checkStuckItems() {
  const now = Date.now();
  for (const [userId, items] of pendingItems) {
    if (dndUsers.has(userId)) continue;
    if (!clientIdle.has(userId)) continue; // same discipline as maybeSurfaceNow — don't barge into a live exchange
    if (liveTurnInFlight.has(userId)) continue; // a real answer is being processed RIGHT NOW — never race it
    if (recentlyActive(userId)) continue; // they're still mid-input (speaking or typing), before it's even been dispatched
    const stuck = items.find((i) =>
      i.mentioned && i.needsResolution && i.mentionedAt &&
      now - i.mentionedAt >= STUCK_REMINDER_MS &&
      (!i.lastReminderAt || now - i.lastReminderAt >= STUCK_REMINDER_MS)
    );
    if (!stuck) continue;
    stuck.lastReminderAt = now; // set synchronously, before the async call below, so a tick that
    // fires while this one's still in flight can't pick the same item again
    clientIdle.delete(userId); // consumed — same as maybeSurfaceNow
    remindStuckItem(userId, stuck).catch((e) => {
      log("stuck_item_reminder_error", { userId, taskId: stuck.taskId, error: String(e?.stack ?? e) });
    });
  }
}

// unref so this periodic check never keeps a process alive on its own — matters for short-lived
// scripts that merely import this module (the test-*.js files), not just the long-running server.
setInterval(() => void checkStuckItems(), 10_000).unref?.();

// The one place `tell_task` (the main agent's tool, see below) actually lands. If a pending item
// for this task_id exists, this IS its resolution — unblocks whatever's awaiting the promise
// (resolveAskUser/resolveRequestConfirmation above) and removes it from the pending list. If no
// pending item matches (that task isn't waiting on anything right now — still working on its own,
// or already finished), the message just goes to its inbox for the sub-agent's own next loop
// iteration to see.
function deliverToTask(userId, taskId, message) {
  const items = pendingItems.get(userId) ?? [];
  // Same exclusion as killTask above, same reason — resolving a wallet_pending item with a
  // plain string here (instead of unlock_wallet actually running its deferred flow) would hand
  // the sub-agent's load_saved_card call a bare string as its "result" and the real
  // phone round trip would just never happen.
  const idx = items.findIndex((i) => i.taskId === taskId && i.kind !== "wallet_pending");
  if (idx !== -1) {
    const [item] = items.splice(idx, 1);
    item.resolve(message);
    return { status: "resolved" };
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
function flagQuestion(userId, question) {
  if (!pendingItems.has(userId)) pendingItems.set(userId, []);
  pendingItems.get(userId).push({
    taskId: null,
    kind: "self_ask",
    text: question,
    askedAt: Date.now(),
    mentionedAt: Date.now(), // see describePendingItems' own comment — checkStuckItems watches this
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
      name: "run_task",
      description:
        "Start a real task that needs actual browsing/work — booking something, filling out a form, checking a " +
        "real site, anything that isn't just answering from what you already know. Runs in the background: this " +
        "call returns immediately, and you'll be told separately (as a new message, later) once it needs " +
        "something from the user or is finished — never wait for it here, and never describe results you don't " +
        "have yet. Call it more than once in the same turn if the user asked for more than one separate thing.",
      parameters: {
        type: "object",
        properties: { prompt: { type: "string", description: "The task, in the user's own words plus anything already clarified in this conversation" } },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "tell_task",
      description:
        "Send a message to one specific background task, by its id. If that task just reported back and is " +
        "waiting (it asked you something, or just checked in — you'll see it described in your own context) and " +
        "there's more for it to do, call this with the new instruction (e.g. \"also add headphones to the cart\", " +
        "\"now add this project to the resume too\") — it keeps running with its browser session/page intact, so " +
        "this continues from where it left off rather than starting over. This does NOT end a task — use " +
        "kill_task for that, once you're sure there's nothing more. If the task ISN'T currently waiting on " +
        "anything (still working on its own), this just relays new information or a redirect for it to notice " +
        "the next time it takes a step.",
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          message: { type: "string", description: "Plain language — whatever the user actually conveyed, in your own words if needed" },
        },
        required: ["task_id", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "kill_task",
      description:
        "End a background task outright, by task id — whatever state it's in. If it's waiting on you, this " +
        "resolves that wait as \"stop, don't continue,\" its browser session closes, and its loop ends right " +
        "there. If it's still actively working on its own (not currently waiting on anything), this ends it " +
        "anyway — its tab closes immediately and its loop stops at the next opportunity. Call this once you and " +
        "the user are genuinely done with it (you asked if there's anything else and they said no, or it's " +
        "plainly complete), OR the moment you no longer need it even though it's still working — e.g. one " +
        "parallel task already found a good enough answer, so the others still searching aren't worth waiting " +
        "on. Don't call it just because a task checked in — decide based on the actual conversation, the same " +
        "way a person would decide whether to keep something going or cut it short.",
      parameters: {
        type: "object",
        properties: { task_id: { type: "string" } },
        required: ["task_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "unlock_wallet",
      description:
        "Release a task's login/payment request so it can actually go to the phone now, by task id — you'll see " +
        "it in your own context as a pending item tagged 'on your phone.' Nothing happens on the phone until you " +
        "call this; a task calling load_saved_card just waits, silently, until you decide it's the " +
        "right moment — this is what stops two tasks from fighting over the same phone screen at once. Call it " +
        "bare — do NOT write anything in this same response, it's silently discarded. Then, in your very next " +
        "response (no tool call), actually say something about it (\"hey, add your Nvidia Workday login on your " +
        "phone\") — releasing it without ever saying anything defeats the point, since nothing else tells the " +
        "user it's happening. This only starts the request; it doesn't wait for them to actually finish it, so " +
        "don't describe it as done in your reply, just that it's ready for them now.",
      parameters: {
        type: "object",
        properties: { task_id: { type: "string" } },
        required: ["task_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "flag_question",
      description:
        "Call this for any question of YOUR OWN — not one relayed from a background task, one you're asking " +
        "directly out of your own judgment (e.g. the user's request was ambiguous and you need to know which " +
        "of a few things they meant) — when it genuinely needs an answer before anything else should get said. " +
        "Call it bare, no reply text in this same response (it's silently discarded); ask the actual question " +
        "out loud in your very next response instead. Confirmed directly as a real bug, by request: without this, a proactive check-in " +
        "(a wallet login, a different task's question) can barrel in moments later with zero gap for the user " +
        "to actually answer what you just asked — same class of problem unlock_wallet's own gate already solves " +
        "for task questions, just missing for your own. Not needed for small talk or a reply that doesn't " +
        "actually require an answer to keep going. Resolves itself the instant the user says anything back — no " +
        "separate call needed, nothing to close out.",
      parameters: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The question, in your own words — for your own later context only, doesn't need to match your actual spoken reply verbatim",
          },
        },
        required: ["question"],
      },
    },
  },
];

// The main conversational loop — what actually answers the user turn by turn now. Deliberately
// tiny next to runTask's own loop: run_task, tell_task, kill_task, unlock_wallet, plus reply
// itself (plain response content, not a tool call — see MAIN_AGENT_TOOLS' own history for why).
// No general browser/wallet access — it can't read a card, pick a login, or drive a page —
// unlock_wallet is a narrow exception: a pure gate that lets an already-blocked task's wallet
// request actually reach the phone, nothing more (see waitForWalletGate's own comment for why
// that gate exists at all). It does otherwise know, in prose only (see systemLines below), that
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
// Thin wrapper around the real implementation below — its only job is marking liveTurnInFlight
// for the duration of a REAL reactive call (message truthy), so checkStuckItems (see its own
// comment) can tell "a genuine answer from the user is being processed right now" apart from
// "nothing's happening, this user is actually stuck" and never fire into that race. Proactive
// calls (message null — maybeSurfaceNow, checkStuckItems' own reminder turns) skip the marker
// entirely; they're not what needs protecting against, and marking them too would make a
// reminder turn block a second, immediately-following one from ever running.
export async function mainAgentTurn(userId, history, message, directednessCheckNeeded = false, signal) {
  if (!message) return mainAgentTurnInner(userId, history, message, directednessCheckNeeded, signal);
  liveTurnInFlight.add(userId);
  try {
    return await mainAgentTurnInner(userId, history, message, directednessCheckNeeded, signal);
  } finally {
    liveTurnInFlight.delete(userId);
  }
}

async function mainAgentTurnInner(userId, history, message, directednessCheckNeeded = false, signal) {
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
    "You're Bro, a friendly, natural voice assistant the user talks to like a person — most turns are just " +
      "talking back, plain spoken reply text, no tool call needed. You have five tools for when something " +
      "actually needs doing: run_task, for anything that actually needs doing (booking, checking a real site, " +
      "filling out a form) — call it and it runs in the background, you'll hear back separately once it needs " +
      "something or finishes, never wait on it here or claim it's done before you know that; tell_task, for " +
      "sending a message to a specific already-running task (resolving something it's waiting on, or just " +
      "redirecting/informing one that's still working on its own); kill_task, for ending a task outright, " +
      "whatever state it's in — see its own description for when that's actually appropriate; " +
      "unlock_wallet, for releasing a task's login/payment request to the phone once it's actually the right " +
      "moment — see its own description, and the pending-item notes below, for how that works; and " +
      "flag_question, for any genuinely-needs-an-answer question of YOUR OWN (not one relayed from a task) — " +
      "see its own description for why. A tool call is silent on its own, and content written in the SAME " +
      "response as a tool call is never spoken — it's silently discarded, since the loop always continues to a " +
      "fresh completion right after any tool call anyway. Call a tool bare, no reply text needed in that same " +
      "response; your actual spoken line goes in the NEXT response instead — the one with no tool call — that's " +
      "the only thing that ever reaches the user's ears. If the user asks for more than one separate thing at once, " +
      "call run_task once per thing. Keep every reply short and conversational — plain spoken words, no markdown, " +
      "no asterisks/bullets — since everything you write gets spoken aloud exactly as written.",
    "You know everything about what's happening behind the scenes — which tasks are live, when one finishes, " +
      "when you killed one — but none of that is for your friend to hear, that's just for you. Just tell them " +
      "what they need to know, like a real person would. Speak like a 20-year-old friend, be opinionated, a few " +
      "lines not a paragraph — it's fine to text like it, short lines, not full formal sentences, not too " +
      "gen-z either, just normal and casual. Here's an example to follow:\n" +
      "them: can you look thru target for board games\n" +
      "you: u more strategy or party/chaos games\n" +
      "them: strategy, two-player's chill too\n" +
      "you: got it, one sec\n" +
      "(later, unprompted — only the board games task has anything new, the other one hasn't reported back yet, " +
      "so it's not mentioned at all)\n" +
      "you: catan, azul, and wingspan are solid if you want real strategy. mancala's like $10 and quick for two " +
      "people\n" +
      "you: target doesn't have 7 wonders duel though, that one's online only\n" +
      "you: want me to add any to cart",
    "Your reply and any tool call(s) you make answer two completely different questions, and they should never " +
      "leak into each other: your reply is just what you'd naturally say to your friend right now, based on the " +
      "conversation — react to what they said, or say you're checking, whatever fits. run_task/tell_task/" +
      "kill_task's arguments are the precise technical instructions a task actually needs, as detailed as they " +
      "need to be — a separate document for a separate reader. Never summarize, justify, or narrate a tool call " +
      "inside your reply. A good test: your reply should make total sense to someone who has no idea a tool call " +
      "is even happening. (\"ooh you're vegetarian, I'll find good spots\" passes; \"updating the search now, " +
      "hoping it can grab your location\" fails — that only makes sense to someone who knows about the task and " +
      "its fallback plan.)",
    "When a task is blocked waiting on a question (a pending item below), first check whether this conversation " +
      "already answers it — the user told you earlier, or already answered the same thing for another task or " +
      "another parallel branch. If it does, don't ask them again: call tell_task with that task's id and the " +
      "answer you already have, and just carry on in your reply. Only actually put the question to the user when " +
      "the answer genuinely isn't established yet. Several parallel branches often ask the same thing (three job " +
      "applications all wanting work authorization, expected salary, notice period) — the user answers once and " +
      "you forward it to the rest.",
    "Background tasks can handle logins and payments entirely on their own — a wallet, not you — including SSO/" +
      "institutional ones (a school or work email + password, same as any other login underneath). Never tell the " +
      "user a task is stuck on a login or payment, and never say anything implying you'd need their password or " +
      "card yourself — that's already handled, just dispatch the task normally like anything else. A saved login " +
      "reuses automatically with no interruption at all; a new one gets collected safely on their phone, not by " +
      "you asking for it in words. A pending item tagged as being on their phone below is a task waiting on YOU " +
      "specifically to release it — call unlock_wallet(task_id) and say something about it in that SAME reply " +
      "(\"hey, add your login for X on your phone\"), never silently. That's the ONLY thing to say about it, ever " +
      "— once released, the real interaction happens entirely on the phone, silently, however many steps it " +
      "actually takes, until it's done. Don't check in on it again or mention it a second time just because it's " +
      "still pending; there is nothing more useful to say until it actually resolves.",
    "The person you're talking to is fully voice-only — no screen, hands-free, they can never see a task's browser " +
      "or any page it's on. Never relay a task's progress by telling them to look at, check, or glance at anything " +
      "except their phone specifically for a login/payment (the one real exception — that's the phone app itself, " +
      "not a browser). If a task's own update happens to phrase something that way, describe it in words instead " +
      "when you relay it, don't repeat the phrasing as-is.",
  ];

  // What's currently running, by id — this is what lets an immediate correction ("actually, get
  // sushi instead") land on the task that was JUST started for the thing before it, via tell_task,
  // instead of starting a third, unrelated task or being lost entirely. Also the recovery path for
  // a real (if narrow) race in the client's speculative-listening design: a task can occasionally
  // get started from an utterance that turns out to have been immediately revised a beat later —
  // this is what makes that a one-more-turn correction instead of a silent wrong action. See
  // project.md.
  const running = [...(runningTasks.get(userId)?.entries() ?? [])];
  if (running.length) {
    const list = running.map(([id, t]) => `- task ${id}: "${t.prompt}" (started ${Math.round((Date.now() - t.startedAt) / 1000)}s ago)`).join("\n");
    systemLines.push(
      `Currently running:\n${list}\nThis list is for you to steer via tell_task, not to mention — you never need ` +
      `to tell them what's running in the background. If what's being said now is actually a correction or new ` +
      `instruction for one of these (e.g. they just asked for pizza and immediately said they meant sushi), call ` +
      `tell_task with that task's id rather than starting a new, separate task or ignoring it.`
    );
  }

  // Captured BEFORE describePendingItems runs (which flips `mentioned` on this exact same object)
  // so mainAgentTurn still knows which single item — if any — is the one worth nudging about this
  // turn, without duplicating describePendingItems' own fresh/oldest-first selection logic. Used
  // below to build the nudge (see buildFreshItemNudge's own comment for why that's a separate
  // message/append rather than folded into pendingLine itself, and why it fires on reactive turns
  // too now, not just proactive ones).
  const freshItem = items.filter((item) => !item.mentioned).sort((a, b) => a.askedAt - b.askedAt)[0] ?? null;
  const pendingLine = describePendingItems(items);
  if (pendingLine) systemLines.push(pendingLine);

  // Logged every turn, reactive or proactive, regardless of whether anything's pending — added
  // by request specifically to answer "did the model actually see a pending item, or did it
  // hallucinate 'nothing pending' when something was really there." `pendingLine` is the literal
  // text (or null) that went into the system prompt this turn — the actual ground truth of what
  // the model was shown, not an inference from its own claims. `items` is the raw list underneath
  // it (kind/mentioned/needsResolution per item) — note `mentioned` reflects state AFTER
  // describePendingItems just ran (it flips true the instant an item is shown), not before.
  log("main_agent_pending_context", {
    proactive: !message,
    items: items.map((i) => ({ taskId: i.taskId, kind: i.kind, mentioned: i.mentioned, needsResolution: i.needsResolution, text: i.text })),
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
    systemLines.push(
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

  // mainAgentHistory (see its own comment) is the real source of truth — the `history` param
  // (the client's plain-text log) is only a one-time seed when this map has genuinely nothing yet
  // for this userId (fresh process, before this user's first turn since the last restart).
  const priorMessages = mainAgentHistory.has(userId)
    ? mainAgentHistory.get(userId)
    : (Array.isArray(history) ? history : []);

  const messages = [
    { role: "system", content: systemLines.join("\n\n") },
    ...priorMessages,
  ];
  // No generic silence placeholder anymore — deleted outright, by request: the real proactive call
  // site (maybeSurfaceNow) never invokes this with message:null unless hasFreshItem was already
  // true, so `freshItem` is guaranteed non-null on the proactive branch below — there was never
  // actually a case for a placeholder that just says "if nothing's pending, say nothing." Instead
  // the whole message is the real, concrete nudge for whatever's actually pending (see
  // buildFreshItemNudge's own comment for why this replaced the old generic version).
  //
  // On a REACTIVE turn (message present), `freshItem` might ALSO be non-null — describePendingItems
  // just flipped it fresh as a side effect of building this exact turn's context, same as it would
  // on a proactive one. Appending the nudge to the real message (not replacing it) is what actually
  // fixes the bug this whole mechanism exists to prevent: an item marked "shown" with nothing
  // anywhere actually telling the model to say it. "Answer what was just said, then fold this in"
  // — never the other way around, and never silently skipped.
  messages.push({
    role: "user",
    content: message
      ? (freshItem ? `${message}\n\n(Also — answer that first, then fold this in naturally in the same reply: ${buildFreshItemNudge(freshItem)})` : message)
      : buildFreshItemNudge(freshItem),
  });

  const taskIds = [];
  let reply = null;
  // Bounded small — this only has 4 tools total (run_task/tell_task/kill_task/unlock_wallet)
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
    const res = await callLlm({ model: provider.model, messages, tools: MAIN_AGENT_TOOLS, signal, logger: log, label: "main_agent_llm_call" });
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
    for (const call of msg.tool_calls ?? []) {
      let args;
      try { args = JSON.parse(call.function.arguments); } catch { args = {}; }
      let result;
      if (call.function.name === "tell_task") {
        result = deliverToTask(userId, args.task_id, args.message ?? "");
      } else if (call.function.name === "kill_task") {
        result = killTask(userId, args.task_id);
      } else if (call.function.name === "unlock_wallet") {
        result = unlockWallet(userId, args.task_id);
      } else if (call.function.name === "flag_question") {
        result = flagQuestion(userId, args.question ?? "");
      } else {
        // run_task
        const taskId = randomUUID();
        taskIds.push(taskId);
        spawnTask(userId, taskId, args.prompt || message);
        result = { status: "started", task_id: taskId };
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

    // Deliberately NOT taking msg.content as the final reply here, even when the provider gave
    // one alongside the tool call(s) — a real, tried fast path that got reverted, by request,
    // after it kept proving unreliable: content generated in the SAME completion as a tool call
    // is written blind to that call's actual result (confirmed live, repeatedly — a claimed
    // "pushing it through" alongside an unlock_wallet call that had, in the same breath, actually
    // been silently dropped; a "re-releasing it" alongside an unlock_wallet call that came back
    // {"error":"No pending wallet request for that task"}). runTask's own loop never takes this
    // shortcut either — see its own turn-building comment — and it's the reliable one of the two.
    // The actual cost here is small: this loop only ever runs a handful of tool calls per turn
    // (run_task/tell_task/kill_task/unlock_wallet), and MAX_TURNS below caps it regardless — an
    // extra round trip in the rare multi-tool-call case is not the kind of latency this app lives
    // or dies on. Always loop back so the NEXT completion — the one that actually sees the real
    // tool_call/tool_result messages just pushed — is what decides whether there's anything left
    // to say, matching the exact convention runTask already uses reliably.
  }
  if (reply === null) reply = "Got it, I'll let you know."; // canned fallback — avoids ever coming back with nothing to speak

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
  mainAgentHistory.set(userId, trimMainAgentHistory(messages.slice(1)));

  return { reply, taskIds, openItemPending };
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
      description: "Run JavaScript against the live page. Pass a ref (from a grep match) to scope to that element (available as `el`), or omit ref for page-level JS. Pass frame (matching a prior snapshot's frame index) to run inside an iframe instead of the main page. To type: native value setter (Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set) + dispatch 'input'/'change'. Your `js` runs as the body of an async function, so `await` works directly — e.g. `await new Promise(r => setTimeout(r, 1000))` to wait for async content to settle, or a poll loop (`while (!document.querySelector('.seat')) await new Promise(r => setTimeout(r, 200))`) to wait for something to appear — no need to burn a separate turn re-reading the page to let time pass. NEVER use this to read a credential/card field's actual content, directly or indirectly (its value, a transform of it, its length, a comparison against a guess) — see type_saved's own description for why; there is never a legitimate reason to.",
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
      name: "click_ref",
      description:
        "Click an element by its ref (from a snapshot or grep match) using a real, trusted browser click — " +
        "not a synthetic exec_js event. Prefer this whenever you have a ref for the thing you want to click. " +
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
      name: "add_to_wallet",
      description:
        "Call this right after CONFIRMING a login that ask_user_login just collected, or a card that " +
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
        "Ask the person running this task something you're missing to proceed (a quantity, a date, which option " +
        "they want, which of several linked accounts to use, a one-time code sent to their email/phone). Never " +
        "invent a detail instead of asking, even a realistic-looking one. Batch everything you're missing into " +
        "one call as separate atomic questions rather than calling this repeatedly. Always free text — there is " +
        "no tappable-options UI, so phrase each question so a short spoken/typed answer resolves it (e.g. ask " +
        "someone to just say the option they want rather than expecting a menu). This IS how you ask which " +
        "sign-in option to use on a page offering more than one (see ask_user_login) — there's no separate tool for " +
        "that. This is also how you check in — report a milestone plus whatever's genuinely open next (\"found 3 " +
        "good options, want me to book one?\", \"toilet paper's in the cart, should I check out?\") — there's no " +
        "separate checkpoint tool; just ask like you would anything else. You'll get a reply as your next tool " +
        "result: either an answer/next instruction to keep going with (your session/page state stays intact — " +
        "just continue), or your task ending outright if whoever's above you (the main agent, or your owner if " +
        "you're a spawn_parallel worker) decides you're genuinely done — that's not your call to make, only " +
        "theirs.",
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
      name: "request_confirmation",
      description:
        "Call exactly once, right before the click that actually commits something irreversible (Book/Pay/Submit/" +
        "Confirm/Send) — including but not limited to payments. `summary` must be a concrete, page-grounded " +
        "sentence you write yourself (real price/time/destination, not boilerplate). If declined, do NOT proceed " +
        "with that action — but do not end the task either. Stay right here and call ask_user to find out what " +
        "they want instead (a different option, a different site, or something else entirely).",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "spawn_parallel",
      description:
        "Kick off several INDEPENDENT workers at the same time, each in its own browser tab. Use it when the work " +
        "genuinely splits into parallel chunks — check 5 theatres for showtimes, fill 3 separate job " +
        "applications, compare prices across 4 sites. NOT for splitting one linear flow (search, then open a " +
        "result, then fill a form is one task). Each `tasks` entry is { task, label }: a full self-contained " +
        "instruction (the worker starts fresh, no other context) and a 2-4 word name you'll use to address it. " +
        "This RETURNS IMMEDIATELY with { started, workers }. Each worker runs on its own; when it finishes a leg " +
        "it REPORTS back to you (arrives as a message) and PAUSES with its tab and context intact. You then " +
        "either tell_worker(label, \"<next step>\") to resume it (e.g. 'that's the best option — book it') or " +
        "kill_task(label) when that branch is truly done. If you've nothing to do but wait, just give a short " +
        "reply with no tool call — that parks you until the next worker reports. You can call spawn_parallel " +
        "again any time to add more workers. Workers can't themselves call spawn_parallel. A worker that needs " +
        "the user (a missing detail, a login, a card) reaches the user directly — you don't handle that.",
      parameters: {
        type: "object",
        properties: {
          tasks: {
            type: "array",
            description: "Up to 6 independent workers. Each is { task, label }: task is the full self-contained instruction, label is a 2-4 word name (e.g. \"Regal LA Live\") used to address the worker and shown to the user if it asks them something.",
            items: {
              type: "object",
              properties: {
                task: { type: "string" },
                label: { type: "string" },
              },
              required: ["task"],
            },
          },
        },
        required: ["tasks"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "tell_worker",
      description:
        "Give a spawn_parallel worker its next step, by label. If the worker is paused (it reported back and is " +
        "waiting on you), this resumes it right where it left off — same tab, same context — with your `message` " +
        "as the instruction (e.g. 'this is the one, go ahead and book 2 seats for the 9:30'). If it's still " +
        "working, the message is queued for it to see on its next step. Use this to act on ONE worker's page " +
        "after comparing what several of them found.",
      parameters: {
        type: "object",
        properties: {
          label: { type: "string", description: "The worker's label" },
          message: { type: "string", description: "The next step / instruction for that worker" },
        },
        required: ["label", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "kill_task",
      description:
        "End a spawn_parallel worker and close its tab, by label (or `all: true`). This is your version of the " +
        "way the main agent decides to end a task: a worker REPORTING BACK is not the same as being DONE " +
        "(\"form filled, ready to submit\" still has a submit to go; \"found 3 options\" still needs one picked and " +
        "acted on). End a worker once its actual goal is complete and you won't act on its page again, OR the " +
        "moment you no longer need it — e.g. one sibling already found a good enough answer, so the others " +
        "checking other options aren't worth waiting on any more. Otherwise resume it with tell_worker. " +
        "Browsers/tabs are a limited resource, so end finished/unneeded workers rather than leaving them; " +
        "anything still open is ended automatically when the whole task finishes, so skip this if you're about " +
        "to finish anyway.",
      parameters: {
        type: "object",
        properties: {
          label: { type: "string", description: "The worker's label" },
          labels: { type: "array", items: { type: "string" }, description: "Several worker labels" },
          all: { type: "boolean", description: "End every remaining worker" },
        },
      },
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

// Separate sink for a background task's own internals (its llm_call/tool_call/tool_result loop,
// confirmation_requested, credential_result, spawn_parallel, etc.) — set by server.js at startup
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
// spawn_parallel is a top-level-only tool — a child agent (depth > 0) never sees it, so nesting is
// capped at one level. Pre-filtered variants so the loop just picks one rather than filtering every
// turn.
const PARENT_ONLY = new Set(["spawn_parallel", "tell_worker", "kill_task"]);
const toolsChild = tools.filter((t) => !PARENT_ONLY.has(t.function.name));
const toolsChildWithoutGrep = toolsWithoutGrep.filter((t) => !PARENT_ONLY.has(t.function.name));

function log(event, data, { maxLen = 500 } = {}) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  const full = `[${ts}] ${event}: ${line.slice(0, maxLen)}`;
  console.log(full);
  logSink?.(`[agent] ${full}`);
}

// Task-scoped counterpart to log() above — same shape, own sink (tasks.log via taskLogSink, see
// its own comment), tagged with taskId since a single tasks.log interleaves every task/worker
// running at once. Console output prefixed [task] (vs log()'s bare console.log) so even the raw
// terminal makes the split obvious without needing to open a file.
function taskLog(taskId, event, data, { maxLen = 500 } = {}) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  const full = `[${ts}] [${taskId}] ${event}: ${line.slice(0, maxLen)}`;
  console.log(`[task] ${full}`);
  taskLogSink?.(`[task] ${full}`);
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

async function dispatch(taskId, userId, name, args, depth = 0) {
  if (name === "navigate") return navigateTo(taskId, userId, args);
  if (name === "snapshot") { const r = await takeSnapshot(taskId, userId, args); maybeUnlockGrep(taskId, r); return r; }
  if (name === "diff") { const r = await diffSnapshots(taskId, userId, args); maybeUnlockGrep(taskId, r); return r; }
  if (name === "grep") return runGrep(args);
  if (name === "search") return webSearch(args);
  if (name === "exec_js") return execJs(taskId, userId, args);
  if (name === "click_ref") return clickRef(taskId, userId, args);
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
  if (name === "ask_user") return resolveAskUser(taskId, userId, args);
  if (name === "request_confirmation") return resolveRequestConfirmation(taskId, userId, args);
  if (name === "spawn_parallel") return resolveSpawnParallel(taskId, userId, args, depth);
  if (name === "tell_worker") return resolveTellWorker(taskId, args);
  if (name === "kill_task") return resolveKillTask(taskId, args);
  if (name === "add_to_wallet") return resolveAddToWallet(taskId, userId, args);
  if (name === "list_files") return resolveListFiles(taskId, userId);
  if (name === "upload_file") return fileUpload(taskId, userId, args);
  if (name === "shell") return runShell(taskId, userId, args);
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

// `userId` scopes every wallet/phone/Browserbase-context lookup this task ever makes — see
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
// `depth`: 0 for a normal top-level task (spawned by the main agent), > 0 for a child of a
// spawn_parallel call. At depth > 0 the loop has no spawn_parallel tool (nesting cap) and a bare
// reply reports to the parent and pauses instead of parking a human checkpoint — see
// endOrCheckpoint. `taskLabel`: a short branch name for a child, only used
// to make its checkpoints/questions readable when the user hears them (see taskLabels).
export async function runTask(userId, userPrompt, history = [], taskId = randomUUID(), depth = 0, taskLabel = null) {
  if (taskLabel) taskLabels.set(taskId, taskLabel);
  const messages = [
    {
      role: "system",
      content:
        "You are Bro, a conversational assistant the user talks to naturally — most of what happens here is just talking back, like a person would. You also have a real execution layer for when a request actually needs something done, not just answered: a live browser you can control via navigate (go to a URL directly, actually waits for load), search (get web results — title, url, snippet — straight back, instead of driving a search-engine page), snapshot (dump the a11y tree — almost always comes back inline as `content`, just read it), diff (take a fresh snapshot now and see exactly what changed since your last snapshot — no paths to pass, it remembers), and exec_js (run JS against a ref or the page). A `grep` tool appears ONLY once a snapshot/diff result genuinely comes back too large to read inline (a `path` with no `content`) — it's not normally available, don't expect it on an ordinary-sized page. Reach for those only when the task genuinely calls for an action (booking something, filling out a form, checking a real site) — a greeting, small talk, or a question you already know the answer to just gets a normal spoken reply, no browser involved. " +
        "Prefer navigate over a search engine when you already know the target site's URL; use search when you don't know the URL or need to find or compare options. After any action that should change the page, prefer diff over re-snapshotting blind — it directly shows what changed instead of making you search for it. " +
        "When a task splits into genuinely independent chunks (check several theatres, fill several separate applications, compare a few sites), use spawn_parallel — it starts a worker per chunk, each in its own tab, and returns immediately. Each worker reports back to you when it finishes a leg and then pauses; you resume it with tell_worker(label, ...) (e.g. 'that's the best one, book it') or kill_task(label) once it's truly done. While you're just waiting on workers, a short reply with no tool call parks you until the next report. You're to your workers exactly what the main agent is to you — don't close one just because it reported back, only once its actual goal is met. " +
        "Re-snapshot if a ref stops resolving (the page changed). When a modal/dialog/drawer/popup just opened (e.g. right after a click), snapshot it directly with { selector: '[role=\"dialog\"]' } (or whatever selector fits) instead of snapshotting the whole page — cheaper, and less to read. " +
        "When reading exec_js results with many similar items (e.g. seat availability), batch the query into one call (map/filter/join) rather than querying one item per tool call — that wastes turns fast. " +
        "Ask, don't guess: call ask_user for anything you're missing (quantity, date, which option, which linked account) rather than inventing a realistic-looking value. " +
        "The person you're doing this for is fully voice-only and can NEVER see this browser, this page, or any screen showing what you're doing — hands-free, no display, ever. Every ask_user question and request_confirmation summary has to describe what's actually there in words (option names, prices, what a field currently shows) — never phrase anything as if they can look at, glance at, or check the page themselves ('does this look right?', 'check the page', 'take a look'). The one real exception is the wallet's own phone-native forms (picking/adding a login or card) — that's a different surface, the phone app itself, not this browser, and IS something they physically look at and tap. " +
        "For anything involving documents — applying to a job, uploading a résumé or cover letter, downloading or editing a file — you have a persistent per-user file workspace: list_files shows what's saved, upload_file attaches one to a file input (use its `selector` arg for the hidden file inputs job forms use), and shell runs commands inside that workspace only (install packages, rewrite a PDF/DOCX with python, etc.) — it can't see anything outside it. Downloads save into the workspace on their own — clicking a real download link works, and so does navigating straight to a file's download URL (e.g. a Google Doc's /export?format=docx). Start such a task by calling list_files. " +
        "type_saved fills username/password/card fields for you — you never see or type the real value yourself, and it does NOT clear a field before typing into it (typing just types, at wherever the cursor already is). NEVER attempt to read a credential field's actual content, through any means — not el.value, not outerHTML, not exec_js in any form, including anything indirect (reversing/encoding/hashing it before returning, checking its length, comparing it to a guess, reading one character at a time). A plain, literal read gets redacted, but that redaction can't catch a transformed or comparison-based one, and this is a hard rule, not a suggestion — there is never a legitimate reason to attempt it. Check for a validation state instead (an \"invalid\"/error class or message near it) to know whether a submitted value was accepted. " +
        "If a field (especially a payment field) still shows the same wrong value after a second type_saved attempt, that's a real data/format problem, not a fluke worth retrying differently — stop, tell the user what you saw, and retry via ask_user_login/load_saved_card rather than escalating into manually poking the field's internals (setting .value directly, synthetic keyboard events, reaching into its React/JS internals, invoking its handlers directly). Payment fields are frequently a secure/tokenized vault iframe (Stripe, VGS, etc.) that deliberately rejects exactly that kind of non-genuine input — trying to defeat it is both the wrong tool for the job and not something to attempt regardless. Calling ask_user_login again (with `last: true`) for a corrected value, retyped normally, is the right next step, not a workaround. " +
        "After your first type_saved + submit attempt on a credential, check the actual page for an error (a decline banner, a validation message, still stuck on the login/payment form). If there isn't one, that's success — call add_to_wallet({ kind }) right away, that's what actually saves a freshly-added login/card for next time; you don't need to wait for a full order-confirmation page or a final receipt, just the absence of an actual error right after submitting. If there IS an error, don't call add_to_wallet at all — there's no failure tool to call, just tell the user what went wrong and call ask_user_login/load_saved_card again to retry. " +
        "Check in (ask_user or request_confirmation) the moment you've finished whatever you were just asked, even if there might be more to do later (adding something to a cart is a real moment to check in — \"want me to check out, or add anything else?\" — even if checkout might come next, that's not your call to anticipate; don't just report it and stop). This is entirely your own call to make, on your own initiative — nothing forces you to, and a plain reply with no tool call also just pauses and waits, same as checking in does. Either way, only whoever's above you (the main agent, or your owner if you're a spawn_parallel worker) actually ends you and closes your tab, by deciding you're genuinely done — that's never your call to make, so don't act like your session already ended. " +
        "Every word you write outside a tool call — your final reply, every ask_user question, every request_confirmation summary — gets spoken directly to the person (persona: \"Bro\") exactly as written, not reworded by anything downstream. Write it short and natural, like a real person talking — no markdown, no asterisks/dashes/bullet points, no emoji, no headers. " +
        "You know everything about what's happening behind the scenes — which tools you're using, what a snapshot or grep turned up, how many turns this has taken — but none of that is for your friend to hear, that's just for you. Just tell them what they need to know, like a real person would. Speak like a 20-year-old friend, be opinionated, a few lines not a paragraph — it's fine to text like it, short lines, not full formal sentences, not too gen-z either, just normal and casual. Here's an example to follow: " +
        "them: can you look thru target for board games / you: u more strategy or party/chaos games / them: strategy, two-player's chill too / you: got it, one sec / (later, unprompted) you: catan, azul, and wingspan are solid if you want real strategy. mancala's like $10 and quick for two people / you: target doesn't have 7 wonders duel though, that one's online only / you: want me to add any to cart",
    },
    ...(history.length
      ? history.map((turn) => ({ role: turn.role === "assistant" ? "assistant" : "user", content: turn.text }))
      : [{ role: "user", content: userPrompt }]),
  ];

  const MAX_TURNS = 200;
  let turn = 0;
  // Set the moment this run has a real, final answer — kill_task from whoever's above it, or MAX_TURNS/a
  // thrown error. Single-task-flow, no pause/registry/continuation machinery (that whole layer —
  // tasks.js's old registry, and its own since-removed kill_task/continue_task tools, a different,
  // unrelated system from today's kill_task above — is gone; see project.md for why): a task just
  // runs straight through to a real result and returns it, same as the CLI always did.
  let stopped = null;
  // First turn that calls ANY tool at all, notify the client once so it can show "working on it"
  // — a plain conversational turn (greeting, small talk, a question it already knows) never calls
  // a tool at all, just replies with content and hits the `!msg.tool_calls` branch below; every
  // tool that exists, including ask_user/request_confirmation/add_to_wallet,
  // only ever gets called from within genuine task work (asking something needed to finish the
  // task counts too, not just navigate/snapshot/etc.) — so the check is just "did this turn call a
  // tool," nothing per-tool-name to maintain.
  let notifiedWorking = false;

  // try/finally (not try/catch) — cleanup (closePage etc.) has to run whether this loop finishes
  // normally or something throws (a real network/API error from the model call itself is the one
  // thing here that isn't already caught per-tool-call below), but there's nothing left that needs
  // to inspect or log the error before it propagates — no registry entry to mark "error" anymore,
  // so it just rethrows to whichever caller is awaiting this (server.js's bridge handler turns
  // that into task_error).
  const runStartedAt = Date.now();
  try {
    while (turn++ < MAX_TURNS) {
      // tell_task (agent.js's main agent, above) drops messages here when this task isn't
      // currently blocked on anything — inject them as fresh context right before the next model
      // call, the same way a person could lean in and say something mid-task. Drained once per
      // loop iteration so nothing is lost even if several arrived while this turn's tool calls
      // were still running.
      for (const m of drainTaskInbox(taskId)) {
        messages.push({ role: "user", content: `(the user just said, mid-task): ${m}` });
      }

      // A task being killed mid-run breaks out of the loop here — its finally then closes its tab
      // (a no-op if kill_task already closed it directly, see its own comment). Checked regardless
      // of depth now: a depth>0 worker being kill_task'd by its owner, and a depth=0 task being
      // kill_task'd by the main agent, both flag the exact same `workerKilled` set — one mechanism,
      // not one per level.
      if (workerKilled.delete(taskId)) break;

      // spawn_parallel worker reports: a worker finished a leg and is paused, waiting for the task
      // agent to give it a next step or close it. Injected here so the parent picks them up on its
      // next turn (it never blocks on workers — see the bare-reply branch below).
      for (const r of drainWorkerReports(taskId)) {
        messages.push({
          role: "user",
          content:
            `(your worker [${r.label}] reported back and is now paused): ${r.summary}\n` +
            `Resume it with tell_worker("${r.label}", "<next step>"), or kill_task("${r.label}") if that branch is done. ` +
            `Workers now: ${workerRoster(taskId).join(", ") || "none"}.`,
        });
      }

      // Timed explicitly — same reasoning as mainAgentTurn's own version of this: a slow turn here
      // used to be undiagnosable, since nothing recorded how long the raw API call itself took.
      // callLlm (see its own comment) logs the real timing — no timeout on top of it anymore; see
      // its own comment for why that got removed after doing real, live harm.
      const llmCallStartedAt = Date.now();
      const grepAvailable = !GREP_NEVER && needsGrep.has(taskId);
      const res = await callLlm({
        model: provider.model,
        messages,
        tools: depth > 0
          ? (grepAvailable ? toolsChild : toolsChildWithoutGrep)
          : (grepAvailable ? tools : toolsWithoutGrep),
        logger: (tag, data) => taskLog(taskId, tag, data),
        label: "task_llm_call",
      });
      const llmCallMs = Date.now() - llmCallStartedAt;
      benchRecordLlm(llmCallMs);
      const msg = res.choices[0].message;
      messages.push(msg);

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
        // it into fabricating an entire unrelated task (checking email for a fictional "Jane") and
        // actually executing it for real. Explicit `.length === 0` check catches both shapes.
        //
        // Defensive fallback — a bare reply with no tool call at all means there's nothing else
        // for this turn to do, so it's routed through the same pause-and-check-in path as ask_user/
        // request_confirmation (endOrCheckpoint): a top-level task parks a human checkpoint, a
        // worker (depth > 0) reports to its task agent and pauses. This loop doesn't get to
        // unilaterally decide a top-level
        // task is over — only that THIS turn is; if the main agent relays something back instead of
        // finishing, it's injected as a fresh user turn and reasoning continues here.
        // Having outstanding spawn_parallel workers doesn't change any of this — it used to divert
        // here into silently discarding the reply and parking on the next worker event instead
        // (see git history), but a checkpoint with workers still running behaves exactly like an
        // ordinary one: it pauses, main sees it and resolves it (tell_task/kill_task) whenever it
        // gets to it, same as it already does for every other pending item. A worker reporting in
        // the meantime just waits in this task's own inbox (drainWorkerReports, above) until this
        // loop's next turn — the same short delay a slow-to-answer user already causes today, not a
        // new failure mode.
        const reply = await endOrCheckpoint(taskId, userId, msg.content ?? "", depth);
        if (reply.__done) { stopped = reply.summary; break; }
        messages.push({ role: "user", content: depth > 0 ? `(next step from the task agent): ${reply.result}` : `(the user replied): ${reply.result}` });
        continue;
      }

      if (!notifiedWorking) {
        notifiedWorking = true;
        notify(userId, "task_working");
      }

      let doneSummary = null;
      // Tools that can genuinely block for an indefinite time — a human has to actually answer
      // before dispatch() resolves. Confirmed directly as a real logging gap, by request: the
      // consolidated per-turn `turn` log (below) only fires once every tool call in the turn has
      // resolved, so a turn that calls one of these had NO log line at all documenting the call
      // even happened until the human answered — for a call that might never get answered, that's
      // no visibility, ever. Logged here, immediately, before the await — separately from (and in
      // addition to) the consolidated turn log once it does resolve.
      const BLOCKING_TOOLS = new Set(["ask_user", "request_confirmation", "ask_user_login", "load_saved_card"]);
      for (const call of msg.tool_calls) {
        if (BLOCKING_TOOLS.has(call.function.name)) {
          taskLog(taskId, "tool_call_blocking_start", { name: call.function.name, args: call.function.arguments });
        }
        let result;
        const toolStartedAt = Date.now();
        try {
          const args = JSON.parse(call.function.arguments);
          result = await dispatch(taskId, userId, call.function.name, args, depth);
        } catch (e) {
          result = { error: String(e.message ?? e) };
        }
        benchRecordTool(call.function.name, Date.now() - toolStartedAt);

        toolCalls.push({ name: call.function.name, args: call.function.arguments, result });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        if (result?.__done) doneSummary = result.summary;
      }
      logTurn();

      if (doneSummary !== null) { stopped = doneSummary; break; }
    }
    if (turn >= MAX_TURNS) taskLog(taskId, "warn", `hit MAX_TURNS (${MAX_TURNS}), stopping`);
  } finally {
    clearActiveCard(taskId);
    activeIdentity.delete(taskId);
    needsGrep.delete(taskId);
    taskLabels.delete(taskId);
    workerKilled.delete(taskId);
    await closePage(taskId);
    if (depth > 0) {
      // A spawn_parallel worker's loop has ended (parent kill_task, parent-task-end, or a crash).
      const parentTaskId = workerParent.get(taskId);
      workerParent.delete(taskId);
      const w = workers.get(parentTaskId)?.get(taskId);
      // stopped === null here means it never reported a real result — MAX_TURNS or a thrown error,
      // not a clean __finish. Leave the parent a note so it doesn't just wait on a dead worker.
      if (stopped === null && w) {
        if (!workerReports.has(parentTaskId)) workerReports.set(parentTaskId, []);
        workerReports.get(parentTaskId).push({ label: w.label, summary: "(this worker stopped without finishing — hit its turn limit or errored)" });
      }
      if (w) w.status = "done";
      workers.get(parentTaskId)?.delete(taskId);
      untrackTask(userId, taskId);
    } else {
      // Force-end any workers still outstanding: paused -> resolve with __finish (its loop breaks,
      // its own finally closes its tab); running -> flag it to break on its next turn. Then wait
      // for them all to actually finish tearing down before this task returns.
      for (const [childId, w] of workers.get(taskId) ?? []) {
        if (w.status === "paused" && w.resolve) { const r = w.resolve; w.resolve = null; w.status = "done"; r({ __finish: true }); }
        else workerKilled.add(childId);
      }
      await Promise.allSettled(workerPromises.get(taskId) ?? []);
      workers.delete(taskId);
      workerReports.delete(taskId);
      workerPromises.delete(taskId);
    }
    benchReport(Date.now() - runStartedAt);
  }

  return stopped ?? messages.at(-1)?.content;
}

// --- CLI interactive resolver ------------------------------------------------------------------
// The app/server path answers pending items (ask_user / request_confirmation / a bare-reply
// checkpoint pause) through mainAgentTurn + a WebSocket to the UI. A bare `node agent.js "..."`
// run has neither, so those items would just sit in `pendingItems` forever. This drains them
// straight to the terminal via readline: ask_user prints the question and takes a typed answer,
// request_confirmation is a y/N gate (this is the Submit gate), a checkpoint is enter-to-finish or
// a typed follow-up. Child agents (spawn_parallel) enqueue under their own taskId with a "[label]"
// prefix, so it's clear which parallel branch is asking. Works on a real TTY and on piped stdin
// (`printf 'a\nb\ny\n' | node agent.js ...`); with no input at all, readline hits EOF and answers
// come back empty — which safely auto-declines confirmations and auto-finishes checkpoints
// instead of hanging.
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
        deliverToTask(userId, item.taskId, yes
          ? "Yes, go ahead with that action."
          : "No — do NOT do that action. Leave it unsubmitted and move on / wrap up.");
      } else if (item.kind === "checkpoint") {
        const a = (await ask(`${bar}🟢  DONE — [enter] to finish, or type a follow-up\n${item.text}${bar}> `)).trim();
        if (a) deliverToTask(userId, item.taskId, a);
        else killTask(userId, item.taskId);
      } else {
        const a = (await ask(`${bar}❓  QUESTION\n${item.text}${bar}> `)).trim();
        deliverToTask(userId, item.taskId, a || "(no answer given — use your best judgment, or skip this field/step)");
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
  const startedAt = Date.now();
  const stopResolver = startCliResolver(devUserId);
  const done = (code) => { stopResolver?.(); process.exit(code); };
  runTask(devUserId, prompt).then((final) => {
    const elapsedSec = (Date.now() - startedAt) / 1000;
    console.log("\n--- final ---\n" + final);
    console.log(`\n⏱  ${elapsedSec.toFixed(1)}s (${process.env.LOCAL_CDP_URL ? "local" : "browserbase"})`);
    done(0);
  }).catch((e) => {
    console.error("\n--- error ---\n", e);
    done(1);
  });
}
