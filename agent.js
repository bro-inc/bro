import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import readline from "node:readline";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage, typeSecret, currentUrl, fileUpload, runShell, drainRecentDownloads } from "./tools.js";
import { listFiles } from "./files.js";
import { webSearch } from "./search.js";
import {
  PROVIDERS as LOGIN_PROVIDERS,
  siteKeyFromUrl,
  getSiteLogin,
  linkIdentityToSite,
  getIdentity,
  saveIdentity,
  listIdentitiesByType,
  describeIdentity,
} from "./wallet.js";
import { confirmDefaultLogin, pickLogin, collectIdentity, pickCard, collectCard, saveCardOnDevice, notify } from "./bridge.js";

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
// timer wiped a card mid-verification (report_credential_result errored "no card pending" ~40s
// after the sheet closed, purely because the same clock meant for *existing* cards started
// counting down from the moment collectCard resolved). This just lives for the task's natural
// duration — cleared in runTask's `finally` like everything else — until report_credential_result
// resolves it one way or the other.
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

// Which sign-in identity is "loaded" right now, per task — set by load_login, consumed by
// type_saved's identity-field branch (email/username/password). Same shape as activeCard:
// identities are per-user wallet objects (see wallet.js), load_login is the one step that picks
// which one applies to the current site and makes it active for typing.
const activeIdentity = new Map();

// Resolves one { ref, field } pair. Real keystrokes are inherently sequential/per-element —
// there's no such thing as one trusted browser operation that types into 8 fields at once —
// so type_saved (below) just calls this once per pair in a loop; batching only collapses the
// *tool-call* round trip, not the underlying keystrokes.
//
// Pure resolve-and-type — never itself prompts a human, and never looks anything up by
// domain. Both identities and cards are per-user wallet objects; the only thing that scopes
// either one to "this site" is whichever load_login/load_saved_card call the model already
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
  if (!active) return { ref, field, ok: false, error: "No sign-in identity loaded — call load_login first." };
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

// Shared by resolveLoadSavedCard and report_credential_result's failure-retry path — both need
// the exact same "pick an existing card, or add a new one, or back out of the add-new form to
// pick something else instead" loop. Split out once a real UX gap was hit: the add-card form had
// no way back to the card list at all — if the new card didn't work, the only path forward was
// keep editing this one, even though an existing saved card might just work. collectCard's
// `cancelled` outcome (new — see bridge.js/app.js) is what lets someone back out of the form and
// land right back on the card list instead.
async function pickOrAddCard(taskId, userId, { retryOf } = {}) {
  let prefill = retryOf; // only pre-fills the very first "add new" — a fresh "add new" reached
  // by backing out to the card list and picking it again should start blank, not carry a stale
  // failure reason from a card the user has already moved past.
  while (true) {
    // No `cards` sent in — the phone reads its own list now (CardVaultPlugin.kt's listCards).
    // A pick already comes back with the real card attached: useCard's biometric-gated decrypt
    // happens as part of the SAME native tap, one round trip, not a separate unlock step after.
    const pick = await withWalletNotice(userId, taskId, "needs a payment method picked on your phone", () => pickCard(userId, taskId));

    if (pick.cancelled) return { error: "User cancelled card selection — do not proceed with payment." };

    if (pick.addNew) {
      // Deliberately NOT saved yet — see report_credential_result below. A card only earns a
      // spot on-device once it's actually been used successfully; until then it just sits in
      // activeCard (pendingAdd flags it as unverified) so type_saved can still fill it in.
      // setPendingCard, not setActiveCard — nothing was decrypted here (it was just typed into
      // the add-card form), so CARD_TTL_MS's short clock doesn't apply; it lives for the task's
      // duration until verified.
      const collected = await withWalletNotice(
        userId, taskId, "needs a new card added on your phone",
        () => collectCard(userId, prefill ? { previousCard: prefill.card, error: prefill.reason } : {}, taskId),
      );
      prefill = null; // used once — a subsequent loop back to "add new" starts blank
      if (collected.cancelled) continue; // back to the card list, not stuck on this form
      setPendingCard(taskId, { label: collected.label, card: collected.card, pendingAdd: true });
      return {
        result: `Loaded new card ending ${String(collected.card.cardNumber).slice(-4)} (not yet saved). Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call, then attempt the real payment. Once you know whether it went through, call report_credential_result({ kind: "card", success, reason }) — success saves it to the wallet for next time; failure reopens this form with your reason shown and lets you retry.`,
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

// Builds load_login's return message, branched on LOGIN_PROVIDERS[type].clickThrough — this
// is the fix for a real bug hit directly: without this branch, the message just said "use
// type_saved to fill password/email" for a Google identity, and the model typed the Google
// password straight into the *current* site's own field instead of ever clicking "Continue
// with Google" — the message never said the secret belonged on a different page entirely.
// `label` is the exact button text this call's `providers` list gave for this type, if any
// (falls back to the provider's generic name when reusing an identity for a type not offered
// on the current page's picker, an edge case).
function loginResultMessage(entry, label) {
  const provider = LOGIN_PROVIDERS[entry.type];
  const fields = provider.secretFields.concat(provider.identityFields).join(", ");
  const clickTarget = label ? `"${label}"` : provider.label;
  if (provider.clickThrough) {
    return (
      `Signing in as ${describeIdentity(entry)}. First click the ${clickTarget} button on the CURRENT page — ` +
      `do not type anything here. That navigates to ${provider.label}'s own sign-in page (a completely ` +
      `different domain). Only once you're actually there, and only for fields that exist on THAT page, use ` +
      `type_saved to fill: ${fields}. If that page shows an already-signed-in account instead of a login form, ` +
      `just click it — no typing needed at all.`
    );
  }
  return `Using ${describeIdentity(entry)}. Use type_saved to fill any of: ${fields} — only for fields on the current page.`;
}

// Same shape as load_saved_card: always shows a picker, never resolves silently. `providers`
// is the list of sign-in options the model actually read off the current page (exact button
// labels, e.g. "Continue with Google", plus a `type` matching a LOGIN_PROVIDERS key) — this is what
// lets the picker only ever offer "add new X" for methods this specific site actually
// supports, instead of every provider the wallet knows about.
//
// Flow: if this site has a saved default identity, ask "use this?" first (one yes/no, the
// common case). Otherwise — or on "no" — show every identity that's either already been used
// at this site or matches one of the site's supported provider types (so an existing Google
// identity from a totally different site shows up here too, the same way an existing card
// shows up at a new checkout), plus one "Add new X" row per supported type. Picking an
// existing identity just links it; picking "add new" asks exactly the fields that provider's
// LOGIN_PROVIDERS entry declares (no navigation, no guessing) and saves+links it as a new identity.
// Same three-step flow as before (yes/no on the default, then a pick-or-add list, then a form
// on add-new) — the picker itself now lives in the wallet sheet (confirmDefaultLogin/pickLogin/
// collectIdentity, bridge.js), driven by "Login to {site}" and ordered most-recently-used
// first, rather than a numbered terminal list. Every wallet.js/bridge.js call here is scoped to
// `userId` — a different user's saved identities are never visible to this picker.
async function resolveLoadLogin(taskId, userId, { providers = [] } = {}) {
  const site = siteKeyFromUrl(await currentUrl(taskId, userId));
  const known = providers.filter((p) => LOGIN_PROVIDERS[p.type]);
  const labelFor = (type) => known.find((p) => p.type === type)?.label;
  const siteLogin = getSiteLogin(userId, site);

  if (siteLogin?.default) {
    const entry = getIdentity(userId, siteLogin.default);
    const confirmed = entry && (await withWalletNotice(
      userId, taskId, `needs you to confirm a saved login for ${site} on your phone`,
      () => confirmDefaultLogin(userId, { site, identityLabel: describeIdentity(entry), providerType: entry.type }, taskId),
    ));
    if (confirmed) {
      activeIdentity.set(taskId, { key: siteLogin.default, identity: entry });
      return { result: loginResultMessage(entry, labelFor(entry.type)) };
    }
  }

  const candidateKeys = new Set(siteLogin?.used ?? []);
  for (const p of known) for (const c of listIdentitiesByType(userId, p.type)) candidateKeys.add(c.key);
  const candidates = [...candidateKeys].map((key) => ({ key, entry: getIdentity(userId, key) })).filter((c) => c.entry);

  const pick = await withWalletNotice(userId, taskId, `needs a login picked for ${site} on your phone`, () => pickLogin(userId, {
    site,
    candidates: candidates.map((c) => ({
      key: c.key,
      label: describeIdentity(c.entry),
      providerType: c.entry.type,
      usedAt: siteLogin?.used?.includes(c.key) ? site : null, // lets the sheet sort "used here" above "known elsewhere"
    })),
    addRows: known.map((p) => ({
      providerType: p.type,
      label: `Add ${LOGIN_PROVIDERS[p.type].label} account`,
      buttonLabel: p.label,
    })),
  }, taskId));

  if (pick.cancelled) return { error: "User cancelled sign-in selection — do not proceed with login." };

  if (pick.pick) {
    const picked = candidates.find((c) => c.key === pick.pick);
    linkIdentityToSite(userId, site, picked.key);
    activeIdentity.set(taskId, { key: picked.key, identity: picked.entry });
    return { result: loginResultMessage(picked.entry, labelFor(picked.entry.type)) };
  }

  const providerPicked = known.find((p) => p.type === pick.addNew);
  const provider = LOGIN_PROVIDERS[providerPicked.type];
  const values = await withWalletNotice(
    userId, taskId, `needs a new ${provider.label} login for ${site} added on your phone`,
    () => collectIdentity(userId, {
      type: providerPicked.type,
      label: provider.label,
      identityFields: provider.identityFields,
      secretFields: provider.secretFields,
    }, taskId),
  );
  // Deliberately NOT saved yet — see report_credential_result below. A freshly-added identity
  // only earns a spot in the wallet (and a site link) once it's actually signed in successfully;
  // until then `key` is null and pendingAdd carries everything needed to retry or persist later.
  const entry = { type: providerPicked.type, ...values };
  activeIdentity.set(taskId, {
    key: null,
    identity: entry,
    pendingAdd: { site, type: providerPicked.type, label: provider.label, identityFields: provider.identityFields, secretFields: provider.secretFields },
  });
  return { result: `Collected new ${provider.label} login (not yet saved). ${loginResultMessage(entry, providerPicked.label)} Once you know whether sign-in actually succeeded, call report_credential_result({ kind: "login", success, reason }) — success saves it to the wallet for next time; failure reopens this form with your reason shown and lets you retry.` };
}

// Deciding HOW to sign in and collecting a missing credential both live in load_login (the
// picker IS the discovery/add-new mechanism, same as load_saved_card) — this is for everything
// else: quantities, dates, which linked account, one-time codes (email_otp has no secretFields
// to store — a fresh code every time is structurally only ever answerable here, never via
// type_saved). No longer goes straight to the client at all — see the voice-queue section below
// (waitForVoiceResolution): this parks the request, the MAIN agent decides when it's actually
// legal to voice it and folds it naturally into its own reply, and resolves it via its own
// `tell_task` tool once it judges the conversation settled it. The resolution comes back as
// whatever natural-language message the main agent decided to relay — not a rigid per-question
// answer array — because the sub-agent reading it is itself an LLM perfectly capable of parsing
// free text against the questions it just asked; forcing a fixed array here would just be
// re-imposing the same rigid structure this whole redesign was about removing.
async function resolveAskUser(taskId, userId, { questions = [] } = {}) {
  const raw = questions.map((q) => (typeof q === "string" ? q : q.text));
  const spoken = raw.join(" Also, ");
  const message = await waitForVoiceResolution(userId, taskId, "ask_user", spoken);
  return { result: message };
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
  log("confirmation_requested", summary);
  const spoken = `${summary} Ask them to confirm yes or no.`;
  const message = await waitForVoiceResolution(userId, taskId, "confirm_action", spoken);
  return { result: message };
}

// Reports whether a freshly-added (not-yet-saved) login or card actually worked on the real
// page — the gate that decides whether it ever reaches the wallet at all. Only applies to
// something load_login/load_saved_card's "add new" branch just collected this task (marked by
// `pendingAdd` on the active entry, set above) — reusing an already-saved identity/card never
// needs this, only first-time use does. On success, THIS is where saveIdentity/saveCardOnDevice
// actually run — a credential earns wallet persistence by working, not just by being typed once. On
// failure, the exact same form reopens pre-filled with what was just entered plus `reason`
// (shown to the user as the failure text, and pre-filled so a typo is a one-field fix, not a
// restart) — see collectIdentity/collectCard's previousValues/previousCard+error params
// (bridge.js).
async function resolveReportCredentialResult(taskId, userId, { kind, success, reason }) {
  // The UI only ever shows a generic "check your details" message on failure (deliberately —
  // the model's raw reason is often verbose/technical), so this is the one place the real reason
  // is still visible, for debugging.
  log("credential_result", { kind, success, reason });

  if (kind === "login") {
    const active = activeIdentity.get(taskId);
    const pending = active?.pendingAdd;
    if (!pending) return { error: 'No newly-added login is pending verification — report_credential_result only applies right after load_login\'s "add new" branch.' };

    if (success) {
      const key = saveIdentity(userId, pending.type, active.identity);
      linkIdentityToSite(userId, pending.site, key);
      activeIdentity.set(taskId, { key, identity: getIdentity(userId, key) });
      return { result: "Saved — this login is now in the wallet for next time." };
    }

    const values = await collectIdentity(userId, {
      type: pending.type,
      label: pending.label,
      identityFields: pending.identityFields,
      secretFields: pending.secretFields,
      previousValues: active.identity,
      error: reason,
    }, taskId);
    const entry = { type: pending.type, ...values };
    activeIdentity.set(taskId, { key: null, identity: entry, pendingAdd: pending });
    return { result: `Got corrected login details. ${loginResultMessage(entry, pending.label)} Report the outcome again once you know whether it worked.` };
  }

  if (kind === "card") {
    const active = activeCard.get(taskId);
    if (!active?.pendingAdd) return { error: 'No newly-added card is pending verification — report_credential_result only applies right after load_saved_card\'s "add new" branch.' };

    if (success) {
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

    // pickOrAddCard, not a direct collectCard call — reopens the form pre-filled with the
    // failure reason (as before), but backing out of it now lands back on the card list instead
    // of being stuck re-editing a card that might just not work. If they pick an existing saved
    // card instead, that's handled identically to load_saved_card's own pick path (no
    // verification needed — already-saved cards are already trusted).
    return pickOrAddCard(taskId, userId, { retryOf: { card: active.card, reason } });
  }

  return { error: `Unknown kind "${kind}" — expected "login" or "card".` };
}

// end_task (and the bare no-tool-call-reply path in runTask, below) both route here instead of
// ending the task outright. Per direct request: the sub-agent shouldn't have unilateral authority
// to close a browser session just because it hit a natural pause — "found some toilet paper
// options" or "edited the doc" are real checkpoints, not necessarily the actual end of what the
// person wants (they might say "also add headphones" or "now add this project to my resume" next,
// and that needs the SAME session/page state still around, not a fresh task from scratch). So this
// reports back and waits (waitForCheckpoint, in the voice-queue section below), exactly like
// ask_user/request_confirmation — except it has two possible resolutions: tell_task just relays a
// message back as this call's own result (the sub-agent keeps running, decides for itself what to
// do with it), while finish_task (a main-agent-only tool) is the only thing that actually resolves
// this as __done, letting runTask's loop really end. See mainAgentTurn's own comment on why that
// authority belongs there and not here.
async function resolveEndTaskCheckpoint(taskId, userId, { summary } = {}) {
  const reply = await waitForCheckpoint(userId, taskId, summary ?? "");
  if (reply && typeof reply === "object" && reply.__finish) return { __done: true, summary };
  return { result: reply };
}

// end_task / bare-reply from a TOP-LEVEL task (depth 0) goes through the checkpoint above — the
// person can't reach into the browser, so "added to cart" is never self-evidently the end. A CHILD
// task (spawn_parallel, depth > 0) reports to its PARENT task agent instead, which is itself an
// LLM perfectly able to decide whether the child's done — so a child's end_task just ends it and
// hands the summary straight back, no checkpoint, no waiting on a human. ask_user/
// request_confirmation from a child still surface to the person normally (a child can't invent a
// salary or approve a charge) — only the "am I finished" judgment is delegated to the parent.
async function endOrCheckpoint(taskId, userId, summary, depth) {
  if (depth > 0) {
    // A spawn_parallel worker: report to the parent task agent and pause (tab + context intact).
    // The parent resumes it with a next step (a string) or ends it (close_tab / parent-task-end
    // -> { __finish: true }).
    const reply = await reportToParent(taskId, summary);
    if (reply && typeof reply === "object" && reply.__finish) return { __done: true, summary: summary ?? "" };
    return { result: typeof reply === "string" ? reply : String(reply ?? "") };
  }
  // Cheap insurance: an explicit end_task while spawn_parallel workers are still outstanding would
  // checkpoint up and then the finally would kill those workers mid-work. A bare reply already
  // parks instead of ending (see runTask's loop); this covers the explicit-tool-call path too.
  if (hasOutstandingWorkers(taskId)) {
    return { result: `Not done yet — workers still active: ${workerRoster(taskId).join(", ")}. Wait for them to report (a plain reply with no tool call parks you until the next one), or close_tab each once it's genuinely finished, then end.` };
  }
  return resolveEndTaskCheckpoint(taskId, userId, { summary });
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
  const res = await llm.chat.completions.create({ model: provider.model, messages }, { signal });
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
// real checkpoint first (finishTask) — see resolveEndTaskCheckpoint — which already speaks the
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
      log("task_ended_without_checkpoint", { taskId, result: String(result ?? "Done.") });
    })
    .catch((e) => {
      untrackTask(userId, taskId);
      finishedByMainAgent.delete(taskId);
      log("task_ended_without_checkpoint", { taskId, error: String(e.message ?? e) });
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
// This call BLOCKS until every child has finished (each child's own end_task / bare reply ends it
// immediately at depth > 0 — see endOrCheckpoint), then returns one entry per child. A child that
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
// its own tab, and when it calls end_task it REPORTS to the parent and pauses (tab + context
// intact) instead of dying. The parent sees the report on its next loop turn, then either
// tell_worker(label, "<next step>") to resume it, or close_tab(label) to end it. A bare reply from
// the parent while any worker is still outstanding just parks its loop until the next worker event.
// Everything still open is force-ended when the parent task itself ends.
//
//   workers:        parentTaskId -> Map(childId -> { label, status:"running"|"paused"|"done", report, resolve })
//   workerReports:  parentTaskId -> [{ label, summary }]  — drained at the top of the parent's loop
//   parentWaiters:  parentTaskId -> [resolveFn]           — a parked parent loop, woken by wakeParent
//   workerParent:   childId -> parentTaskId
//   workerPromises: parentTaskId -> [Promise]             — so the parent can await a clean shutdown
//   workerKilled:   Set(childId)                          — a running worker breaks its loop on next turn
// A real per-user browser/tab resource cap would slot in here later (cloud desktop = finite
// browsers × tabs); for now MAX_PARALLEL is the only limit, per spawn_parallel call.
const workers = new Map();
const workerReports = new Map();
const parentWaiters = new Map();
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
function wakeParent(parentTaskId) {
  const ws = parentWaiters.get(parentTaskId);
  if (ws?.length) { parentWaiters.set(parentTaskId, []); for (const r of ws) r(); }
}
// Resolves when the next worker event (a report, or a worker exiting) happens for this parent —
// or immediately if nothing is outstanding.
function waitForWorkerEvent(parentTaskId) {
  if (!hasOutstandingWorkers(parentTaskId)) return Promise.resolve();
  return new Promise((res) => {
    if (!parentWaiters.has(parentTaskId)) parentWaiters.set(parentTaskId, []);
    parentWaiters.get(parentTaskId).push(res);
  });
}
function drainWorkerReports(parentTaskId) {
  const r = workerReports.get(parentTaskId) ?? [];
  workerReports.delete(parentTaskId);
  return r;
}

// A worker calls this from endOrCheckpoint (depth > 0): queue the report for the parent, mark the
// worker paused, and block until the parent resumes it (tell_worker -> a string) or ends it
// (close_tab / parent-task-end -> { __finish: true }).
function reportToParent(childId, summary) {
  const parentTaskId = workerParent.get(childId);
  const w = workers.get(parentTaskId)?.get(childId);
  const label = w?.label ?? taskLabels.get(childId) ?? "worker";
  if (!workerReports.has(parentTaskId)) workerReports.set(parentTaskId, []);
  workerReports.get(parentTaskId).push({ label, summary: summary ?? "" });
  return new Promise((resolve) => {
    if (w) { w.status = "paused"; w.report = summary ?? ""; w.resolve = resolve; }
    wakeParent(parentTaskId);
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
      log("worker_crashed", { childId, label, error: String(e?.message ?? e) });
    });
    workerPromises.get(parentTaskId).push(p);
  });
  log("spawn_parallel", { parentTaskId, started: workerRoster(parentTaskId) });

  return {
    started: [...reg.values()].filter((w) => w.status === "running").map((w) => w.label),
    workers: workerRoster(parentTaskId),
    note: "Workers are running, each in its own tab. Their reports arrive as messages as they finish — a bare reply from you now just waits for the next one. Use tell_worker(label, ...) to give a paused worker its next step, close_tab(label) when a branch is done. You can call spawn_parallel again to add more.",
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

// close_tab — the depth-0 analogue of the main agent's finish_task, same judgement: don't close a
// branch just because it reported back, only once its work is actually complete. Ends the named
// worker(s) (paused -> resolve with __finish so its loop breaks and its tab closes; still running
// -> flag it to break on its next turn), by label(s) or all.
async function resolveCloseTab(parentTaskId, { label, labels, all } = {}) {
  const reg = workers.get(parentTaskId);
  if (!reg || ![...reg.values()].some((w) => w.status !== "done")) {
    return { error: "No open worker tabs — nothing from a spawn_parallel to close." };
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
      workerKilled.add(childId); // running — its loop breaks on the next turn, then its finally closes the tab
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
// An item leaves this list one of three ways, one per kind (below). `checkpoint`/`question`:
// `tell_task`/`finish_task` — a sub-agent genuinely blocked and waiting, so tell_task delivers a
// real answer to it (unblocks its promise) and finish_task ends it. `wallet_pending` is the
// opposite of passive: load_login/load_saved_card no longer fire the real phone round trip the
// instant a sub-agent calls them (confirmed directly as a real bug, by request, before building
// this: two tasks calling load_login close together used to just race for the same phone sheet —
// openSheet's overlay is one singleton element, the second call silently overwrites the first's,
// leaving its promise hanging forever) — they park here instead, genuinely inert, until the main
// agent's own unlock_wallet tool call actually starts the deferred flow (waitForWalletGate/
// unlockWallet below). Only THEN does the real request reach the phone, at which point it becomes
// a `wallet_notice`: nothing the main agent says or does can resolve one of those — it's blocked
// on bridge.js's own request()/wallet-sheet round trip, resolved the instant a real human taps
// through it on their phone (picking a saved credential, or typing a new one, is tap-only by
// design — the same reasoning as the phone-passphrase decrypt gate — never resolvable by voice).
// This list's job for a wallet_notice is purely ANNOUNCEMENT: let the main agent know one is
// happening right now so it CAN mention "check your phone" if that fits, same judgment call as
// every other item; addWalletNotice/withWalletNotice below add and remove these tied directly to
// the real bridge.js round trip's own lifetime, never to anything the main agent does.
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

export function setClientIdle(userId) {
  clientIdle.add(userId);
  // Confirmed directly as a real bug: setting the flag alone does nothing if the item was already
  // sitting in the queue before this ping arrived (the common case) — nothing else was going to
  // come along and re-check it. This ping has to actively retry, not just leave a note for some
  // other, unrelated event to stumble onto later.
  maybeSurfaceNow(userId);
}

// Server-side mirror of the FULL conversation, same shape as what the client itself keeps (see
// ui/conversation/main.js's own `history` — user/assistant text only, no tool-call internals) and
// normally sent fresh with every reactive "user_message" call. A proactive turn (maybeSurfaceNow)
// has no client request to source that from — it's server-initiated — so without this it saw
// nothing before this session started responding to it: no earlier user turns, nothing beyond its
// own last couple of proactive replies. Kept in sync from mainAgentTurn itself: a reactive call
// overwrites it with the client's just-sent history (the authoritative copy) plus this turn's own
// exchange; a proactive call appends its own reply on top, so two proactive turns close together
// (e.g. two tasks finishing seconds apart) still have memory of each other instead of repeating the
// first one's framing from scratch. Unbounded, matching the client's own history — see its comment.
const lastKnownHistory = new Map(); // userId -> [{role, content}, ...]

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

// end_task (via resolveEndTaskCheckpoint) parks here instead of ending the task — same pending
// list, but two possible resolutions instead of one. `tell_task` (deliverToTask, generic across
// every needsResolution kind) just hands back whatever string the main agent decided, which
// resolveEndTaskCheckpoint treats as "keep going" — the sub-agent's own loop continues, deciding
// for itself what that means. Only `finishTask` below actually ends it.
function waitForCheckpoint(userId, taskId, text) {
  return new Promise((resolve) => {
    enqueueVoiceItem(userId, { taskId, kind: "checkpoint", text, askedAt: null, resolve, needsResolution: true });
  });
}

// Gates load_login/load_saved_card behind an explicit main-agent decision instead of firing the
// real phone round trip the instant a sub-agent calls them — confirmed directly as a real bug,
// by request, before building this: two tasks each calling load_login close together used to just
// race for the same phone sheet (openSheet's overlay is one singleton element — the second call
// silently overwrites the first's, leaving its promise hanging forever, no error, no timeout).
// `run` is the actual deferred flow (a closure over resolveLoadLogin/resolveLoadSavedCard and
// their args) — stashed here rather than re-derived later, so releasing the gate (unlock_wallet,
// below) is just calling it, nothing to reconstruct. Kept in the SAME pending-item queue as
// checkpoints/questions (one fresh item shown per turn) specifically so concurrent wallet needs
// across tasks queue up naturally through machinery that already exists, rather than needing a
// second, parallel ordering scheme. needsResolution: true for the same reason questions/
// checkpoints set it — the person saying something relevant (or the main agent's own proactive
// judgment) is what's expected to eventually release this.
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
// The eventual real result reaches the originally-blocked load_login/load_saved_card call via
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
  // leaving the sub-agent's load_login/load_saved_card call blocked forever with no way out —
  // same silent-hang class of bug as maybeSurfaceNow's own unguarded await. Resolving with a
  // plain {error} object instead keeps the sub-agent's own existing error handling in play (it
  // already knows how to react to a load_login/load_saved_card error) rather than an unrecoverable hang.
  item.run().then(item.resolve, (e) => item.resolve({ error: `Wallet request failed: ${e?.message ?? e}` }));
  return { status: "started" };
}

// Announces that a task is currently sitting in a real bridge.js round trip waiting on the phone's
// wallet sheet (see pendingItems' own header comment for why this is a different `kind` from
// checkpoint/question) — no `resolve`, no `needsResolution`: this item is never touched by
// tell_task/finish_task, only ever removed by the function this returns, which the caller is
// expected to run once the real round trip actually settles (see withWalletNotice below).
// Deliberately NOT keyed to the wallet request's `type` (confirm/pick/collect) — the main agent
// doesn't need to know which wallet step is happening, only that one is, and that it's on the
// phone; the text passed in already carries whatever's actually worth saying about it.
function addWalletNotice(userId, taskId, text) {
  const item = { taskId, kind: "wallet_notice", text, askedAt: null };
  enqueueVoiceItem(userId, item);
  return () => {
    const items = pendingItems.get(userId);
    if (!items) return;
    const idx = items.indexOf(item);
    if (idx !== -1) items.splice(idx, 1);
  };
}

// Wraps one real bridge.js wallet round trip (confirmDefaultLogin/pickLogin/collectIdentity/
// pickCard/collectCard) with an addWalletNotice/remove pair tied directly to that round trip's own
// lifetime — added right before it starts, removed the instant it settles, success or not. try/
// finally (not .then/.catch) so a cancelled pick or a thrown error still cleans the notice up, same
// as any other resource-cleanup pattern in this file.
async function withWalletNotice(userId, taskId, text, fn) {
  const done = addWalletNotice(userId, taskId, text);
  try {
    return await fn();
  } finally {
    done();
  }
}

// The main agent's "I'm done dealing with this" call — works on any pending item by taskId. For a
// real checkpoint, this is also the ONLY thing that actually closes a task's browser session (other
// than hitting MAX_TURNS or a thrown error — see resolveEndTaskCheckpoint/mainAgentTurn's own
// comments on why that authority moved here rather than the sub-agent deciding for itself): resolve
// its blocked promise with __finish, which ends runTask's loop. Marks `finishedByMainAgent` so
// spawnTask's own completion handler doesn't also re-announce a result the person just heard
// delivered through this same checkpoint a moment ago.
const finishedByMainAgent = new Set();
function finishTask(userId, taskId) {
  const items = pendingItems.get(userId) ?? [];
  // Excludes wallet_notice (no `resolve` at all, see that kind's own comment — would crash below)
  // and wallet_pending (has a `resolve`, but calling it here would splice the item out WITHOUT
  // ever calling it — item.kind !== "checkpoint" below just returns without resolving — leaving
  // the sub-agent's load_login/load_saved_card call hanging forever, silently. unlock_wallet is
  // the only thing allowed to resolve a wallet_pending item.
  const idx = items.findIndex((i) => i.taskId === taskId && i.kind !== "wallet_notice" && i.kind !== "wallet_pending");
  if (idx === -1) return { status: "error", error: "No pending item for that task." };
  const [item] = items.splice(idx, 1);
  if (item.kind === "checkpoint") {
    finishedByMainAgent.add(taskId);
    item.resolve({ __finish: true });
  }
  return { status: "finished" };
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
// background fact (still resolvable via tell_task/finish_task whenever the actual answer comes in,
// however many turns later that takes), not something nudging toward a repeat mention. No "don't
// repeat yourself" wording needed for that — simply not framing it as new is enough.
function describePendingItems(items, proactive) {
  if (!items.length) return null;
  // At most ONE fresh item is ever shown per turn, oldest first — the rest stay completely OUT of
  // context this turn, still unmentioned, so a later turn can introduce them properly instead of
  // never getting a real chance to. Confirmed directly as a real gap, by request: a soft "use your
  // own judgment, don't stack two questions" instruction wasn't enough — with two live items, a
  // turn asked about BOTH at once, and since `mentioned` flips true the moment an item is merely
  // SHOWN (not the moment it's actually voiced), simply hoping the model would defer one still
  // marked it stale forever — it'd never get a real introduction on a later turn either.
  // Structurally excluding the extra one from context entirely, not just discouraging it in prompt
  // wording, is what actually fixes both problems at once: one real thing per turn, and the
  // deferred one still gets shown fresh, in full, whenever its turn comes. Applies uniformly across
  // every kind, including wallet_notice (see its own comment) — even though a wallet_notice doesn't
  // need the main agent to DO anything, it still only ever gets ONE turn's worth of "here's
  // something new" framing, same as a checkpoint/question would.
  const freshAll = items.filter((item) => !item.mentioned).sort((a, b) => a.askedAt - b.askedAt);
  // The rest (everything past index 0) is deliberately left OUT of both `fresh` and `stale` below —
  // not shown anywhere this turn, not marked mentioned, genuinely invisible — rather than folded
  // into the "already mentioned" stale bucket, which would be a real, separate bug: that bucket's
  // own framing says "already mentioned," which would be false for something never actually shown.
  const fresh = freshAll.slice(0, 1);
  const stale = items.filter((item) => item.mentioned);

  const lines = [];

  if (fresh.length) {
    const freshLines = fresh.map((item) => {
      const waitedSec = Math.round((Date.now() - item.askedAt) / 1000);
      item.mentioned = true; // shown now — never framed as "new" again after this
      if (item.kind === "checkpoint") {
        return `- task ${item.taskId} (reported back ${waitedSec}s ago, waiting): "${item.text}" — this is ` +
          `hands-free, so once this tab closes there's no other way to reach it; default to keeping it open. ` +
          `"Added to cart"/"added the entry" is rarely the whole job — ask something concrete and natural about ` +
          `what's actually likely next for this specific task (checkout? another item? another edit?), not a ` +
          `generic "anything else." Never call finish_task(${JSON.stringify(item.taskId)}) in the same turn you're ` +
          `asking that — that closes the tab out from under your own question. Only call it once you actually ` +
          `know there's nothing more (they said so, or it's unambiguous) — call tell_task(${JSON.stringify(item.taskId)}, ` +
          `...) to keep it going with whatever comes back.`;
      }
      if (item.kind === "wallet_notice") {
        return `- task ${item.taskId} ${item.text} (started ${waitedSec}s ago) — this resolves itself the moment ` +
          `they actually do it on their phone, there's nothing for you to call tell_task/finish_task on. Just an ` +
          `FYI you can casually mention if it fits ("hey, check your phone for that login") — not something you ` +
          `need to track or follow up on.`;
      }
      if (item.kind === "wallet_pending") {
        return `- task ${item.taskId} ${item.text} (waiting ${waitedSec}s) — nothing has reached their phone yet. ` +
          `tell_task/finish_task do NOT apply here at all; call unlock_wallet(${JSON.stringify(item.taskId)}) when ` +
          `it's actually the right moment, and say something about it in that SAME reply ("hey, add your login for ` +
          `${item.text.replace(/^needs /, "")} on your phone") — releasing it silently defeats the point. If ` +
          `another task's wallet request is already active, it's fine to just let this one wait its turn.`;
      }
      return `- task ${item.taskId} needs you to ask (pending ${waitedSec}s): "${item.text}" — the sub-agent is ` +
        `genuinely blocked waiting on this. Once you know how to answer it, call tell_task(${JSON.stringify(item.taskId)}, ` +
        `...) with what to actually tell it.`;
    });
    lines.push(
      `Pending item from a background task — nothing has been said about this yet:\n${freshLines.join("\n")}\n\n` +
      (proactive
        ? "You're checking in proactively because it's been quiet for a while and this is still pending — decide " +
          "for yourself whether it's actually worth bringing up right now."
        : "Use your own judgment about whether this fits naturally into your reply right now, or whether it can " +
          "wait for a better moment — never let it push out actually answering what was just said.")
    );
  }

  if (stale.length) {
    const staleLines = stale.map((item) => {
      if (item.kind === "wallet_notice") {
        return `- task ${item.taskId} ${item.text} — still waiting on the phone, resolves itself, nothing for you to call.`;
      }
      if (item.kind === "wallet_pending") {
        return `- task ${item.taskId} ${item.text} — still hasn't reached their phone; call ` +
          `unlock_wallet(${JSON.stringify(item.taskId)}) whenever it's actually the right moment, mentioning it in ` +
          `that same reply.`;
      }
      return `- task ${item.taskId}: "${item.text}" — call tell_task/finish_task(${JSON.stringify(item.taskId)}, ...) once resolved.`;
    });
    lines.push(`Already mentioned, still not resolved, for your own context:\n${staleLines.join("\n")}`);
  }

  return lines.join("\n\n");
}

// Proactively checks in, unprompted — called the instant something new is queued, and again every
// time an item resolves (deliverToTask/finishTask). Only actually does anything if the client last
// said it was genuinely idle (clientIdle) — otherwise this is a no-op, and the next real idle ping
// (whenever the person's current exchange actually concludes) is what tries again.
// `lastKnownHistory` (see its own comment) is what gives this the real conversation — same context
// a reactive turn would have had — instead of starting from nothing every time.
async function maybeSurfaceNow(userId) {
  // Only an unmentioned item is a genuine "live notification" worth proactively checking in about
  // — one that's already been mentioned and is just waiting on a resolution doesn't need a fresh
  // proactive turn on its account (see describePendingItems's own comment).
  if (!pendingItems.get(userId)?.some((i) => !i.mentioned)) return;
  if (dndUsers.has(userId)) return;
  if (!clientIdle.has(userId)) return; // not confirmed idle — wait for the next real ping instead of guessing
  clientIdle.delete(userId); // consumed — about to occupy the conversation again
  const { reply, taskIds } = await mainAgentTurn(userId, lastKnownHistory.get(userId) ?? [], null);
  notify(userId, "main_reply", { reply, taskIds, proactive: true });
}

// The one place `tell_task` (the main agent's tool, see below) actually lands. If a pending item
// for this task_id exists, this IS its resolution — unblocks whatever's awaiting the promise
// (resolveAskUser/resolveRequestConfirmation above) and removes it from the pending list. If no
// pending item matches (that task isn't waiting on anything right now — still working on its own,
// or already finished), the message just goes to its inbox for the sub-agent's own next loop
// iteration to see.
function deliverToTask(userId, taskId, message) {
  const items = pendingItems.get(userId) ?? [];
  // Same exclusions as finishTask above, same reasons — resolving a wallet_pending item with a
  // plain string here (instead of unlock_wallet actually running its deferred flow) would hand
  // the sub-agent's load_login/load_saved_card call a bare string as its "result" and the real
  // phone round trip would just never happen.
  const idx = items.findIndex((i) => i.taskId === taskId && i.kind !== "wallet_notice" && i.kind !== "wallet_pending");
  if (idx !== -1) {
    const [item] = items.splice(idx, 1);
    item.resolve(message);
    return { status: "resolved" };
  }
  sendToTaskInbox(taskId, message);
  return { status: "queued_for_task" };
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
        "waiting (a checkpoint — you'll see it described in your own context) and there's more for it to do, " +
        "call this with the new instruction (e.g. \"also add headphones to the cart\", \"now add this project to " +
        "the resume too\") — it keeps running with its browser session/page intact, so this continues from " +
        "where it left off rather than starting over. This does NOT end a task, even at a checkpoint — use " +
        "finish_task for that, once you're sure there's nothing more. If the task ISN'T currently waiting on " +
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
      name: "finish_task",
      description:
        "Close out a checkpoint once you're actually done dealing with it, by task id — this is the ONLY thing " +
        "that closes its browser session, tell_task alone always keeps it running. Call this once you and the " +
        "user are genuinely done with it: you asked if there's anything else and they said no, or it's plainly " +
        "complete and there's nothing left to add. Don't call it just because a checkpoint came in — decide " +
        "based on the actual conversation, the same way a person would decide whether to keep going or wrap up.",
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
        "call this; a task calling load_login/load_saved_card just waits, silently, until you decide it's the " +
        "right moment — this is what stops two tasks from fighting over the same phone screen at once. Always " +
        "say something about it in the SAME reply you call this in (\"hey, add your Nvidia Workday login on your " +
        "phone\") — releasing it silently defeats the point, since nothing else tells the user it's happening. " +
        "This only starts the request; it doesn't wait for them to actually finish it, so don't describe it as " +
        "done in your reply, just that it's ready for them now.",
      parameters: {
        type: "object",
        properties: { task_id: { type: "string" } },
        required: ["task_id"],
      },
    },
  },
];

// The main conversational loop — what actually answers the user turn by turn now. Deliberately
// tiny next to runTask's own loop: run_task, tell_task, finish_task, unlock_wallet, plus reply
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
export async function mainAgentTurn(userId, history, message, directednessCheckNeeded = false, signal) {
  // Every pending item is shown in full, every turn — see the header comment above pendingItems.
  // No promotion step, no single-slot gate: what changes between a reactive and a proactive call is
  // just the framing describePendingItems gives them, not which ones the model gets to see.
  const items = pendingItems.get(userId) ?? [];

  const systemLines = [
    "You're Bro, a friendly, natural voice assistant the user talks to like a person — most turns are just " +
      "talking back, plain spoken reply text, no tool call needed. You have four tools for when something " +
      "actually needs doing: run_task, for anything that actually needs doing (booking, checking a real site, " +
      "filling out a form) — call it and it runs in the background, you'll hear back separately once it needs " +
      "something or finishes, never wait on it here or claim it's done before you know that; tell_task, for " +
      "sending a message to a specific already-running task (resolving something it's waiting on, or just " +
      "redirecting/informing one that's still working on its own); finish_task, for closing out a pending " +
      "item once you're done with it — see its own description for when that's actually appropriate; and " +
      "unlock_wallet, for releasing a task's login/payment request to the phone once it's actually the right " +
      "moment — see its own description, and the pending-item notes below, for how that works. Always give " +
      "a reply, in the same response as any tool call(s) you make — a tool call is silent on its own, your reply " +
      "is the only thing actually spoken out loud. If the user asks for more than one separate thing at once, " +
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
      "finish_task's arguments are the precise technical instructions a task actually needs, as detailed as they " +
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
      "you asking for it in words. Two different pending-item states show up below for this, and they need " +
      "opposite handling: one is WAITING ON YOU to release it (call unlock_wallet and mention it in that same " +
      "reply — see that item's own text and unlock_wallet's description); the other is already active on their " +
      "phone and resolves itself with no action from you at all, just an optional casual mention. Each item's own " +
      "text below says which one it is — don't guess, read it.",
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

  const pendingLine = describePendingItems(items, !message);
  if (pendingLine) systemLines.push(pendingLine);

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

  const messages = [
    { role: "system", content: systemLines.join("\n\n") },
    ...(Array.isArray(history) ? history : []),
  ];
  // `role: "user"`, not "system", even for the proactive/silence placeholder — confirmed directly
  // as a real portability bug: with an empty `history` (a proactive call, nothing said yet this
  // conversation), an all-system messages array (no user turn at all) is silently tolerated by
  // some providers but rejected outright by others ("400 No user query found in messages" from
  // Qwen via DeepInfra). A synthetic user-shaped turn works identically everywhere.
  messages.push(
    message
      ? { role: "user", content: message }
      : { role: "user", content: "(Silence — nothing new has been said in a while. This is your one chance to proactively check in about anything pending above, if it's worth it; otherwise say nothing.)" },
  );

  const taskIds = [];
  let reply = null;
  // Bounded small — this only ever needs one round trip for a tool call, plus at most one more if
  // the provider didn't also give spoken content alongside it (see below).
  for (let turn = 0; reply === null && turn < 4; turn++) {
    // `signal` here, not just passed once at the top — if this call throws AbortError, nothing
    // after it (including tool dispatch below) ever runs, which is the entire safety property.
    //
    // Timed explicitly — confirmed directly as a real gap, by request: a call that just sat there
    // for ~60s with nothing else logged in between was impossible to diagnose (provider slowness?
    // queued behind other concurrent requests? something stuck in our own code?) because nothing
    // recorded how long the raw API call itself actually took, unlike /tts and /chat-test, which
    // always have. This is the same fix, applied here too.
    const llmCallStartedAt = Date.now();
    const res = await llm.chat.completions.create({ model: provider.model, messages, tools: MAIN_AGENT_TOOLS }, { signal });
    log("main_agent_llm_call", { ms: Date.now() - llmCallStartedAt, turn });
    const msg = res.choices[0].message;
    messages.push(msg);

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      reply = msg.content ?? "";
      break;
    }

    for (const call of msg.tool_calls) {
      let args;
      try { args = JSON.parse(call.function.arguments); } catch { args = {}; }
      // Every main-agent tool call, logged uniformly — confirmed directly as a real gap, by
      // request: runTask's own loop has always logged every tool_call it makes, but this loop
      // never did, so there was no way to confirm from diag.log what a tell_task/finish_task call
      // actually resolved something with (or that it was called at all) when a task looked stuck.
      log("main_agent_tool_call", { name: call.function.name, args: call.function.arguments });

      if (call.function.name === "tell_task") {
        const delivered = deliverToTask(userId, args.task_id, args.message ?? "");
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(delivered) });
        continue;
      }

      if (call.function.name === "finish_task") {
        const finished = finishTask(userId, args.task_id);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(finished) });
        continue;
      }

      if (call.function.name === "unlock_wallet") {
        const started = unlockWallet(userId, args.task_id);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(started) });
        continue;
      }

      // run_task
      const taskId = randomUUID();
      taskIds.push(taskId);
      log("main_agent_run_task", { taskId, prompt: args.prompt }); // taskId isn't known yet at the uniform log above — logged here once assigned
      spawnTask(userId, taskId, args.prompt || message);
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ status: "started", task_id: taskId }) });
    }

    // A provider that already gave content alongside the tool call doesn't need another round trip
    // — that content IS the spoken acknowledgment. Only loop again (to let the model actually
    // produce something to say) when it didn't.
    if (msg.content) { reply = msg.content; break; }
  }
  if (reply === null) reply = "Got it, I'll let you know."; // canned fallback — avoids ever coming back with nothing to speak

  // Tells the client whether to stay in real-listening mode without needing the wake word again —
  // true whenever a real question is still pending, unanswered (dismissed-but-unresolved still
  // counts, same as never-dismissed — the sub-agent's still waiting either way), regardless of how
  // the reply itself happens to be worded (more reliable than just checking for a trailing "?" —
  // see project.md).
  const openItemPending = (pendingItems.get(userId) ?? []).some((i) => i.needsResolution);

  // Keep lastKnownHistory (see its own comment) in sync so the next PROACTIVE turn — which has no
  // client request to draw context from — still sees the real conversation. A reactive call
  // overwrites it with the client's just-sent history (the authoritative copy — this turn's `history`
  // arg) plus this turn's own exchange; a proactive call's `history` arg already *is* the stored
  // mirror, so this just appends its own reply on top.
  lastKnownHistory.set(
    userId,
    message
      ? [...(Array.isArray(history) ? history : []), { role: "user", content: message }, { role: "assistant", content: reply }]
      : [...(Array.isArray(history) ? history : []), { role: "assistant", content: reply }]
  );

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
      description: "Run JavaScript against the live page. Pass a ref (from a grep match) to scope to that element (available as `el`), or omit ref for page-level JS. Pass frame (matching a prior snapshot's frame index) to run inside an iframe instead of the main page. To type: native value setter (Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set) + dispatch 'input'/'change'.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string" },
          js: { type: "string", description: "JS body, e.g. \"el.click()\" or \"el.value = 'x'\"" },
          frame: { type: "number", description: "Index into the page's iframes (0-based), matching a snapshot's frame index" },
        },
        required: ["js"],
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
        "don't re-type ones that already succeeded. For 'email'/'username'/'password', resolves against whichever " +
        "identity load_login most recently loaded — call that first, on any sign-in page. For card fields, " +
        "resolves against whichever card load_saved_card most recently loaded — call that first, on any page " +
        "with a payment/card form. Errors if nothing's loaded yet, telling you which tool to call first.",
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
                  enum: ["email", "phone", "username", "password", "card-number", "expiry-month", "expiry-year", "cvv", "name", "zip"],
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
      name: "load_login",
      description:
        "Call this on any sign-in page, before touching any login field with type_saved. Pass `providers`: every " +
        "sign-in option actually visible on the page right now — the exact button label plus which PROVIDERS type " +
        "it is (e.g. [{type: \"google_oauth\", label: \"Continue with Google\"}, {type: \"password\"}]). This is " +
        "both discovery and the add-new flow in one step: shows the site's saved default first (\"use this?\") if " +
        "one exists, otherwise — or on \"no\" — shows every identity already used at this site plus any matching " +
        "identity saved from elsewhere in the wallet, plus one \"Add new X\" row per provider you passed in (never " +
        "offers a provider the page doesn't actually show). Picking \"add new\" asks exactly the fields that " +
        "provider needs and saves it as a reusable identity — for a branded provider (Google/Apple/GitHub/" +
        "Microsoft/SSO) those fields belong on a DIFFERENT page reached by clicking through, never the current " +
        "one; the result tells you exactly when to click vs. when to type, follow it literally. Pass every option " +
        "actually visible on the page — if it's not clear yet whether a field is email or phone, or password vs. " +
        "one-time-code, pass all the plausible provider types you see and let the picker sort it out. \"password\" " +
        "specifically means an actual password input is visible right now — a bare identity field (email/phone) " +
        "with just a Continue/Next button isn't a password login yet, even if it turns out to be one later. " +
        "Always pauses for a real pick — never resolves silently, same as load_saved_card.",
      parameters: {
        type: "object",
        properties: {
          providers: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["password", "google_oauth", "apple_oauth", "github_oauth", "microsoft_oauth", "sso", "email_otp", "phone_otp"],
                },
                label: { type: "string", description: "Exact button/link text read off the page, e.g. \"Continue with Google\"" },
              },
              required: ["type"],
            },
          },
        },
        required: ["providers"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "report_credential_result",
      description:
        "Call this right after actually attempting to use a login or card that load_login/load_saved_card's " +
        "\"add new\" branch just collected THIS task (not one you picked from existing saved ones — those are " +
        "already trusted). `kind` is \"login\" right after attempting sign-in, or \"card\" right after attempting " +
        "a real payment. `success: true` saves it to the wallet for next time. `success: false` requires `reason` " +
        "(a concrete, page-grounded description of what went wrong — e.g. \"invalid password\" or \"card " +
        "declined\") and reopens the same form pre-filled with what was just entered plus that reason shown to " +
        "the user, so they can fix just the wrong field and you can retry — call this again once you've retried. " +
        "Never skip this for a freshly-collected login/card, and never call it for one you didn't just add.",
      parameters: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["login", "card"] },
          success: { type: "boolean" },
          reason: { type: "string", description: "Required when success is false" },
        },
        required: ["kind", "success"],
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
        "someone to just say the option they want rather than expecting a menu). For anything about HOW to sign " +
        "into a site or which credential to use, call load_login instead — this is for everything else.",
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
      name: "end_task",
      description:
        "Call this once you've finished what you were JUST asked to do — not necessarily the whole task, just " +
        "this instruction (e.g. \"added it to the cart\" is a real checkpoint even if checkout might come next). " +
        "This does NOT close your browser session or actually end anything by itself — it reports back to the " +
        "person (through the main agent) and waits. You'll get a reply as your next tool result: either a new " +
        "instruction to keep going with (your session/page state is still intact — just continue), or nothing " +
        "further, in which case call end_task again once you're truly done to report that. Only the main agent " +
        "actually closes things out on its end, based on how the conversation goes — that's not your call to " +
        "make. `summary` is what actually gets spoken back to the person, same voice/style as any other reply: " +
        "short, natural, no markdown.",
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
        "close_tab(label) when that branch is truly done. If you've nothing to do but wait, just give a short " +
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
      name: "close_tab",
      description:
        "End a spawn_parallel worker and close its tab, by label (or `all: true`). This is your version of the " +
        "way the main agent decides to finish a task: a worker REPORTING BACK is not the same as being DONE " +
        "(\"form filled, ready to submit\" still has a submit to go; \"found 3 options\" still needs one picked and " +
        "acted on). Close a worker only once its actual goal is complete and you won't act on its page again — " +
        "otherwise resume it with tell_worker. Browsers/tabs are a limited resource, so close finished workers " +
        "rather than leaving them; anything still open is ended automatically when the whole task finishes, so " +
        "skip this if you're about to finish anyway.",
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

// Everything except grep, always available — plus grep itself, only once needsGrep says this
// task has actually earned it (see dispatch below). Built once and reused per task rather than
// re-filtering the full list every turn.
const toolsWithoutGrep = tools.filter((t) => t.function.name !== "grep");
// spawn_parallel is a top-level-only tool — a child agent (depth > 0) never sees it, so nesting is
// capped at one level. Pre-filtered variants so the loop just picks one rather than filtering every
// turn.
const PARENT_ONLY = new Set(["spawn_parallel", "tell_worker", "close_tab"]);
const toolsChild = tools.filter((t) => !PARENT_ONLY.has(t.function.name));
const toolsChildWithoutGrep = toolsWithoutGrep.filter((t) => !PARENT_ONLY.has(t.function.name));

function log(event, data) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  const full = `[${ts}] ${event}: ${line.slice(0, 500)}`;
  console.log(full);
  logSink?.(`[agent] ${full}`);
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
  if (name === "type_saved") return resolveTypeSaved(taskId, userId, args);
  // Both gated behind the main agent's unlock_wallet now, not fired immediately — see
  // waitForWalletGate's own comment for why (concurrent tasks were racing for the same phone
  // sheet). The actual resolveLoadSavedCard/resolveLoadLogin call only ever runs once that gate
  // opens; until then this just blocks, same as ask_user/a checkpoint would.
  if (name === "load_saved_card") {
    return waitForWalletGate(userId, taskId, "needs a payment method", () => resolveLoadSavedCard(taskId, userId));
  }
  if (name === "load_login") {
    const site = siteKeyFromUrl(await currentUrl(taskId, userId));
    return waitForWalletGate(userId, taskId, `needs a login for ${site}`, () => resolveLoadLogin(taskId, userId, args));
  }
  if (name === "ask_user") return resolveAskUser(taskId, userId, args);
  if (name === "request_confirmation") return resolveRequestConfirmation(taskId, userId, args);
  if (name === "end_task") return endOrCheckpoint(taskId, userId, args?.summary, depth);
  if (name === "spawn_parallel") return resolveSpawnParallel(taskId, userId, args, depth);
  if (name === "tell_worker") return resolveTellWorker(taskId, args);
  if (name === "close_tab") return resolveCloseTab(taskId, args);
  if (name === "report_credential_result") return resolveReportCredentialResult(taskId, userId, args);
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
// (activeCard/activeIdentity, tools.js's pages/sensitiveRefs/etc.) — the two ids answer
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
// tools.js's pages/sensitiveRefs) — not a registry entry anywhere, just an identifier threaded
// through everywhere a Map needs a key. Defaults to a fresh id for the CLI direct-run path at the
// bottom of this file and any other caller that doesn't need to generate its own.
// `depth`: 0 for a normal top-level task (spawned by the main agent), > 0 for a child of a
// spawn_parallel call. At depth > 0 the loop has no spawn_parallel tool (nesting cap) and end_task
// / a bare reply ends the run immediately and hands the summary to the parent instead of parking a
// human checkpoint — see endOrCheckpoint. `taskLabel`: a short branch name for a child, only used
// to make its checkpoints/questions readable when the user hears them (see taskLabels).
export async function runTask(userId, userPrompt, history = [], taskId = randomUUID(), depth = 0, taskLabel = null) {
  if (taskLabel) taskLabels.set(taskId, taskLabel);
  const messages = [
    {
      role: "system",
      content:
        "You are Bro, a conversational assistant the user talks to naturally — most of what happens here is just talking back, like a person would. You also have a real execution layer for when a request actually needs something done, not just answered: a live browser you can control via navigate (go to a URL directly, actually waits for load), search (get web results — title, url, snippet — straight back, instead of driving a search-engine page), snapshot (dump the a11y tree — almost always comes back inline as `content`, just read it), diff (take a fresh snapshot now and see exactly what changed since your last snapshot — no paths to pass, it remembers), and exec_js (run JS against a ref or the page). A `grep` tool appears ONLY once a snapshot/diff result genuinely comes back too large to read inline (a `path` with no `content`) — it's not normally available, don't expect it on an ordinary-sized page. Reach for those only when the task genuinely calls for an action (booking something, filling out a form, checking a real site) — a greeting, small talk, or a question you already know the answer to just gets a normal spoken reply, no browser involved. " +
        "Prefer navigate over a search engine when you already know the target site's URL; use search when you don't know the URL or need to find or compare options. After any action that should change the page, prefer diff over re-snapshotting blind — it directly shows what changed instead of making you search for it. " +
        "When a task splits into genuinely independent chunks (check several theatres, fill several separate applications, compare a few sites), use spawn_parallel — it starts a worker per chunk, each in its own tab, and returns immediately. Each worker reports back to you when it finishes a leg and then pauses; you resume it with tell_worker(label, ...) (e.g. 'that's the best one, book it') or close_tab(label) once it's truly done. While you're just waiting on workers, a short reply with no tool call parks you until the next report. You're to your workers exactly what the main agent is to you — don't close one just because it reported back, only once its actual goal is met. " +
        "Re-snapshot if a ref stops resolving (the page changed). When a modal/dialog/drawer/popup just opened (e.g. right after a click), snapshot it directly with { selector: '[role=\"dialog\"]' } (or whatever selector fits) instead of snapshotting the whole page — cheaper, and less to read. " +
        "When reading exec_js results with many similar items (e.g. seat availability), batch the query into one call (map/filter/join) rather than querying one item per tool call — that wastes turns fast. " +
        "Ask, don't guess: call ask_user for anything you're missing (quantity, date, which option, which linked account) rather than inventing a realistic-looking value. " +
        "The person you're doing this for is fully voice-only and can NEVER see this browser, this page, or any screen showing what you're doing — hands-free, no display, ever. Every ask_user question, checkpoint, and end_task summary has to describe what's actually there in words (option names, prices, what a field currently shows) — never phrase anything as if they can look at, glance at, or check the page themselves ('does this look right?', 'check the page', 'take a look'). The one real exception is the wallet's own phone-native forms (picking/adding a login or card) — that's a different surface, the phone app itself, not this browser, and IS something they physically look at and tap. " +
        "For anything involving documents — applying to a job, uploading a résumé or cover letter, downloading or editing a file — you have a persistent per-user file workspace: list_files shows what's saved, upload_file attaches one to a file input (use its `selector` arg for the hidden file inputs job forms use), and shell runs commands inside that workspace only (install packages, rewrite a PDF/DOCX with python, etc.) — it can't see anything outside it. Downloads save into the workspace on their own — clicking a real download link works, and so does navigating straight to a file's download URL (e.g. a Google Doc's /export?format=docx). Start such a task by calling list_files. " +
        "type_saved fills username/password/card fields for you — you never see or type the real value yourself. Reading a field back the same way (el.value, outerHTML, or exec_js on/near it) is redacted too and won't tell you anything — check for a validation state instead (an \"invalid\"/error class or message near it) to know whether it was accepted. " +
        "If a field (especially a payment field) still shows the same wrong value after a second type_saved attempt, that's a real data/format problem, not a fluke worth retrying differently — stop and call report_credential_result(success: false) with what you saw, rather than escalating into manually poking the field's internals (setting .value directly, synthetic keyboard events, reaching into its React/JS internals, invoking its handlers directly). Payment fields are frequently a secure/tokenized vault iframe (Stripe, VGS, etc.) that deliberately rejects exactly that kind of non-genuine input — trying to defeat it is both the wrong tool for the job and not something to attempt regardless. report_credential_result's retry path (a corrected value, retyped normally) is the right next step, not a workaround. " +
        "After your first type_saved + submit attempt on a credential, whether it worked or not, always call report_credential_result with the real outcome — that's what actually saves a freshly-added login/card to the wallet on success, or reopens the form with your reason on failure. Check the actual page for an error (a decline banner, a validation message, still stuck on the login/payment form) — if there isn't one, that's success, report it as such; you don't need to wait for a full order-confirmation page or a final receipt, just the absence of an actual error right after submitting. " +
        "Call end_task the moment you've finished whatever you were just asked, even if there might be more to do later (adding something to a cart is a real end_task even if checkout might come next — that's not your call to anticipate). Your tab/session stays open either way. " +
        "Every word you write outside a tool call — your final reply, every ask_user question, every request_confirmation summary, every end_task summary — gets spoken directly to the person (persona: \"Bro\") exactly as written, not reworded by anything downstream. Write it short and natural, like a real person talking — no markdown, no asterisks/dashes/bullet points, no emoji, no headers. " +
        "You know everything about what's happening behind the scenes — which tools you're using, what a snapshot or grep turned up, how many turns this has taken — but none of that is for your friend to hear, that's just for you. Just tell them what they need to know, like a real person would. Speak like a 20-year-old friend, be opinionated, a few lines not a paragraph — it's fine to text like it, short lines, not full formal sentences, not too gen-z either, just normal and casual. Here's an example to follow: " +
        "them: can you look thru target for board games / you: u more strategy or party/chaos games / them: strategy, two-player's chill too / you: got it, one sec / (later, unprompted) you: catan, azul, and wingspan are solid if you want real strategy. mancala's like $10 and quick for two people / you: target doesn't have 7 wonders duel though, that one's online only / you: want me to add any to cart",
    },
    ...(history.length
      ? history.map((turn) => ({ role: turn.role === "assistant" ? "assistant" : "user", content: turn.text }))
      : [{ role: "user", content: userPrompt }]),
  ];

  const MAX_TURNS = 200;
  let turn = 0;
  // Set the moment this run has a real, final answer — end_task (explicit) or a bare no-tool-call
  // reply (implicit, same meaning: nothing else to do this turn). Single-task-flow, no
  // pause/registry/continuation machinery (that whole layer — tasks.js's registry, kill_task,
  // continue_task — is gone; see project.md for why): a task just runs straight through to a real
  // result and returns it, same as the CLI always did.
  let stopped = null;
  // First turn that calls ANY tool at all, notify the client once so it can show "working on it"
  // — a plain conversational turn (greeting, small talk, a question it already knows) never calls
  // a tool at all, just replies with content and hits the `!msg.tool_calls` branch below; every
  // tool that exists, including ask_user/request_confirmation/end_task/report_credential_result,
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

      // A worker being closed mid-run (close_tab on a still-running one, or the parent task ending)
      // breaks out of the loop here — its finally then closes its tab.
      if (depth > 0 && workerKilled.delete(taskId)) break;

      // spawn_parallel worker reports: a worker finished a leg and is paused, waiting for the task
      // agent to give it a next step or close it. Injected here so the parent picks them up on its
      // next turn (it never blocks on workers — see the bare-reply branch below).
      for (const r of drainWorkerReports(taskId)) {
        messages.push({
          role: "user",
          content:
            `(your worker [${r.label}] reported back and is now paused): ${r.summary}\n` +
            `Resume it with tell_worker("${r.label}", "<next step>"), or close_tab("${r.label}") if that branch is done. ` +
            `Workers now: ${workerRoster(taskId).join(", ") || "none"}.`,
        });
      }

      // Timed explicitly — same reasoning as mainAgentTurn's own version of this: a slow turn here
      // used to be undiagnosable, since nothing recorded how long the raw API call itself took.
      const llmCallStartedAt = Date.now();
      const grepAvailable = !GREP_NEVER && needsGrep.has(taskId);
      const res = await llm.chat.completions.create({
        model: provider.model,
        messages,
        tools: depth > 0
          ? (grepAvailable ? toolsChild : toolsChildWithoutGrep)
          : (grepAvailable ? tools : toolsWithoutGrep),
      });
      benchRecordLlm(Date.now() - llmCallStartedAt);
      log("llm_call", { ms: Date.now() - llmCallStartedAt, turn });
      const msg = res.choices[0].message;
      messages.push(msg);

      if (msg.content) log("assistant", msg.content);

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        // `!msg.tool_calls` alone isn't enough — confirmed directly as a real bug, by request: an
        // empty array is truthy in JS, and the deepinfra-deepseek provider returns `tool_calls: []`
        // rather than omitting the field for a plain conversational reply, so `!msg.tool_calls` was
        // false and this fell through to the (zero-iteration) tool-dispatch loop below instead of
        // stopping — which just called the model again with no new input, and THAT'S what drifted
        // it into fabricating an entire unrelated task (checking email for a fictional "Jane") and
        // actually executing it for real. Explicit `.length === 0` check catches both shapes.
        //
        // Task agent with spawn_parallel workers still outstanding and nothing to do this turn —
        // don't end, just park until the next worker event (report or exit), same as the main
        // agent's loop sits idle between user turns. The model literally said "ok, kicked those
        // off"; we discard that text and wait. (A worker never has its own workers, so depth > 0
        // never parks here.)
        if (depth === 0 && hasOutstandingWorkers(taskId)) {
          await waitForWorkerEvent(taskId);
          continue;
        }
        // Defensive fallback — end_task is the model's actual explicit way to signal it's done; a
        // bare reply with no tool call at all still means the same thing in practice (there's
        // nothing else for this turn to do), so it's routed through the exact same path as end_task
        // (endOrCheckpoint): a top-level task parks a human checkpoint, a worker (depth > 0) reports
        // to its task agent and pauses. This loop doesn't get to unilaterally decide a top-level
        // task is over — only that THIS turn is; if the main agent relays something back instead of
        // finishing, it's injected as a fresh user turn and reasoning continues here.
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
      for (const call of msg.tool_calls) {
        log("tool_call", { name: call.function.name, args: call.function.arguments });

        let result;
        const toolStartedAt = Date.now();
        try {
          const args = JSON.parse(call.function.arguments);
          result = await dispatch(taskId, userId, call.function.name, args, depth);
        } catch (e) {
          result = { error: String(e.message ?? e) };
        }
        benchRecordTool(call.function.name, Date.now() - toolStartedAt);

        log("tool_result", result);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        if (result?.__done) doneSummary = result.summary;
      }

      if (doneSummary !== null) { stopped = doneSummary; break; }
    }
    if (turn >= MAX_TURNS) log("warn", `hit MAX_TURNS (${MAX_TURNS}), stopping`);
  } finally {
    clearActiveCard(taskId);
    activeIdentity.delete(taskId);
    needsGrep.delete(taskId);
    taskLabels.delete(taskId);
    workerKilled.delete(taskId);
    await closePage(taskId);
    if (depth > 0) {
      // A spawn_parallel worker's loop has ended (parent close_tab, parent-task-end, or a crash).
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
      wakeParent(parentTaskId); // in case the parent is parked and this was the last outstanding worker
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
      parentWaiters.delete(taskId);
      workerPromises.delete(taskId);
    }
    benchReport(Date.now() - runStartedAt);
  }

  return stopped ?? messages.at(-1)?.content;
}

// --- CLI interactive resolver ------------------------------------------------------------------
// The app/server path answers pending items (ask_user / request_confirmation / end_task
// checkpoints) through mainAgentTurn + a WebSocket to the UI. A bare `node agent.js "..."` run has
// neither, so those items would just sit in `pendingItems` forever. This drains them straight to
// the terminal via readline: ask_user prints the question and takes a typed answer,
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
        else finishTask(userId, item.taskId);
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
