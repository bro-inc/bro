import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage, typeSecret, currentUrl } from "./tools.js";
import {
  PROVIDERS as LOGIN_PROVIDERS,
  siteKeyFromUrl,
  getSiteLogin,
  linkIdentityToSite,
  getIdentity,
  saveIdentity,
  listIdentitiesByType,
  describeIdentity,
  listCards,
  getCard,
  saveCard,
} from "./wallet.js";
import { confirmDefaultLogin, pickLogin, collectIdentity, pickCard, collectCard, askQuestions, confirmAction } from "./bridge.js";
import { setRunning, setWaitingForUser, setPaused, waitForContinuation, setFinished, getTask } from "./tasks.js";
import { rewordForSpeech } from "./communicator.js";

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
// the phone unlocks it via the private key (getCard, wallet.js) — a real gap otherwise: without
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
    const cards = listCards(userId);
    const pick = await pickCard(userId, { cards }, taskId);

    if (pick.cancelled) return { error: "User cancelled card selection — do not proceed with payment." };

    if (pick.addNew) {
      // Deliberately NOT saved yet — see report_credential_result below. A card only earns a
      // spot in the wallet once it's actually been used successfully; until then it just sits in
      // activeCard (pendingAdd flags it as unverified) so type_saved can still fill it in.
      // setPendingCard, not setActiveCard — this card was never decrypted via the phone (nothing
      // to unlock, it was just typed into the add-card form), so CARD_TTL_MS's short clock
      // doesn't apply; it lives for the task's duration until verified.
      const collected = await collectCard(userId, prefill ? { previousCard: prefill.card, error: prefill.reason } : {}, taskId);
      prefill = null; // used once — a subsequent loop back to "add new" starts blank
      if (collected.cancelled) continue; // back to the card list, not stuck on this form
      setPendingCard(taskId, { label: collected.label, card: collected.card, pendingAdd: true });
      return {
        result: `Loaded new card ending ${String(collected.card.cardNumber).slice(-4)} (not yet saved). Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call, then attempt the real payment. Once you know whether it went through, call report_credential_result({ kind: "card", success, reason }) — success saves it to the wallet for next time; failure reopens this form with your reason shown and lets you retry.`,
      };
    }

    const picked = cards.find((c) => c.label === pick.pick);
    // getCard prompts live for the phone passphrase (see phone.js) — this is the actual
    // zero-knowledge gate: nothing about the backend/WALLET_MASTER_KEY can produce this card's
    // real value without it, and it only ever happens right here, after a real human pick.
    // setActiveCard (not a raw .set) starts the CARD_TTL_MS clock right now — the plaintext
    // doesn't get to sit in memory for however long the rest of the task takes.
    setActiveCard(taskId, { label: picked.label, card: await getCard(userId, picked.label) });
    return {
      result: `Loaded card "${picked.label}" (${picked.brand} ending ${picked.last4}). Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call.`,
    };
  }
}

// Always shows the picker, even with exactly one card saved or zero — so "add a new card" is
// always reachable and a wrong-guess tool call never forces a real choice out of the human.
// The picker itself now lives in the wallet sheet (pickCard/collectCard, bridge.js) — this just
// hands it the same data listCards(userId) always returned, plus the plaintext expiry (see
// wallet.js).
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
    if (entry && (await confirmDefaultLogin(userId, { site, identityLabel: describeIdentity(entry), providerType: entry.type }, taskId))) {
      activeIdentity.set(taskId, { key: siteLogin.default, identity: entry });
      return { result: loginResultMessage(entry, labelFor(entry.type)) };
    }
  }

  const candidateKeys = new Set(siteLogin?.used ?? []);
  for (const p of known) for (const c of listIdentitiesByType(userId, p.type)) candidateKeys.add(c.key);
  const candidates = [...candidateKeys].map((key) => ({ key, entry: getIdentity(userId, key) })).filter((c) => c.entry);

  const pick = await pickLogin(userId, {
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
  }, taskId);

  if (pick.cancelled) return { error: "User cancelled sign-in selection — do not proceed with login." };

  if (pick.pick) {
    const picked = candidates.find((c) => c.key === pick.pick);
    linkIdentityToSite(userId, site, picked.key);
    activeIdentity.set(taskId, { key: picked.key, identity: picked.entry });
    return { result: loginResultMessage(picked.entry, labelFor(picked.entry.type)) };
  }

  const providerPicked = known.find((p) => p.type === pick.addNew);
  const provider = LOGIN_PROVIDERS[providerPicked.type];
  const values = await collectIdentity(userId, {
    type: providerPicked.type,
    label: provider.label,
    identityFields: provider.identityFields,
    secretFields: provider.secretFields,
  }, taskId);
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
// type_saved). Always free text now — no tappable-options rendering (the UI answers this the
// same surface as everything else: the mic/text bar, above the robot), so there's nothing here
// to branch on besides the question text itself. Batched one at a time, sequential bubbles —
// see askQuestions (bridge.js) / askQuestion (app.js).
async function resolveAskUser(taskId, userId, { questions = [] } = {}) {
  const raw = questions.map((q) => (typeof q === "string" ? q : q.text));
  // Reworded by the communicator (same voice as everything else the person hears) before it ever
  // reaches them — see communicator.js's rewordForSpeech. askQuestions still gets `raw` too:
  // bridge.js/the app fall back to it verbatim if the reword call ever fails or a client hasn't
  // adopted spokenText yet.
  const spoken = await rewordForSpeech(userId, taskId, raw.join(" Also, "));
  const answers = await askQuestions(userId, raw, taskId, spoken);
  return { result: raw.map((q, i) => ({ question: q, answer: answers[i] })) };
}

// Declining does NOT end the task. A "no" here means "not that specific action," not "abort
// everything": the browser tab, the conversation, and everything already figured out (which
// theatre, which flight) all stay alive. The system prompt tells the model to treat a decline as
// a cue to ask what to do differently (try another option, a different site) and keep going in
// the same task — ending a task early is the communicator's call now (see kill_task in
// server.js), not something this loop decides on its own.
async function resolveRequestConfirmation(taskId, userId, { summary }) {
  log("confirmation_requested", summary);
  const spoken = await rewordForSpeech(userId, taskId, `${summary} Ask them to confirm yes or no.`);
  const approved = await confirmAction(userId, summary, taskId, spoken);
  return { result: approved ? "approved" : "declined — do not proceed with that action, but stay in this task; ask the user what they'd like to do instead" };
}

// Reports whether a freshly-added (not-yet-saved) login or card actually worked on the real
// page — the gate that decides whether it ever reaches the wallet at all. Only applies to
// something load_login/load_saved_card's "add new" branch just collected this task (marked by
// `pendingAdd` on the active entry, set above) — reusing an already-saved identity/card never
// needs this, only first-time use does. On success, THIS is where saveIdentity/saveCard actually
// run — a credential earns wallet persistence by working, not just by being typed once. On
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
      await saveCard(userId, active.label, active.card);
      setActiveCard(taskId, { label: active.label, card: active.card });
      return { result: "Saved — this card is now in the wallet for next time." };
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

// Extra chat-completion params, spread into every real completion call below — provider-specific
// since there's no standard field for this across APIs (same shape as communicator.js's own
// judgeExtraParams). Empty for now: reasoning_effort:"none" was tried here first, on the theory
// that deepseek-v4-flash's default reasoning was behind the "garbled looping replies" bug, and it
// DID look like a fix in an isolated single-turn test — but re-running the real runTask
// reproduction (tools attached) with it applied still looped for ~40 minutes. Turned out the loop
// itself was the actual bug (see the `.length` fix on the tool_calls check below), completely
// unrelated to reasoning — so this was reverted rather than left in paying its real cost (worse
// multi-step judgment, the same tradeoff communicator.js already chose against for its own judge
// calls) for zero actual benefit. Kept as a real, working hook for if a genuine reasoning-related
// need shows up later, not removed entirely.
const PROVIDER_EXTRA_PARAMS = {
  grok: {},
  deepseek: {},
  "deepinfra-deepseek": {},
};
const providerExtraParams = PROVIDER_EXTRA_PARAMS[providerName] ?? {};

// Defensive cleanup applied to every piece of model-generated text before it's used/spoken/logged
// — a safety net alongside reasoning_effort above, not a replacement for it: even with reasoning
// off, DeepInfra's hosting of this model has been seen leaking raw special tokens
// (<｜begin▁of▁sentence｜> and friends) and/or an unterminated <think> block straight into
// `content` rather than keeping them out of it or in the separate `reasoning_content` field where
// they belong. Strips both patterns; harmless no-op against clean output from any other provider.
function sanitizeModelText(text) {
  if (!text) return text;
  return text
    .replace(/<｜[^｜]*｜>/g, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*?<\/think>/i, "") // an unterminated/leading </think> with no matching open tag
    .trim();
}

// Used by communicator.js's ask_subagent tool (injected in by server.js, not imported directly —
// see communicator.js's top-of-file note on why): forwards a side question into a running/waiting
// task's own conversation and gets back a natural reply based on what that task actually
// knows/has done, instead of the communicator having to keep its own separate summary in sync.
// Reuses the SAME model as real task execution (quality matters for "did the agent actually
// understand what it found"), but as a one-off call with no tools attached — this is a
// read/summarize step, not another turn of real browser work — and against a COPY of the live
// messages array (`[...liveMessages, ...]`), never mutating the original, so it can't race with or
// disrupt whatever that task's own loop is doing concurrently.
export async function quickSideReply(liveMessages, question) {
  const res = await llm.chat.completions.create({
    model: provider.model,
    messages: [...liveMessages, { role: "user", content: question }],
    ...providerExtraParams,
  });
  return sanitizeModelText(res.choices[0]?.message?.content ?? "");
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
  const res = await llm.chat.completions.create({ model: provider.model, messages, ...providerExtraParams }, { signal });
  return sanitizeModelText(res.choices[0]?.message?.content ?? "");
}

// The judge/communicator model (used for /judge-listening's directed/complete call, task
// announcements, and rewordForSpeech above) lives entirely in communicator.js now — it's a
// separate concern from real task execution and has its own provider table there.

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
      name: "snapshot",
      description: "Take an accessibility-tree snapshot of the live page (or a scoped ref) and save it to disk. Small results (a scoped ref, a short dialog) come back with the content directly in `content` — read it, don't grep it. Large results only return a `path` — use grep for those. A line reading just \"- iframe\" means content is nested inside an iframe and invisible to this snapshot — the result includes an `iframes` count when that happens; re-snapshot with { frame: 0 }, { frame: 1 }, etc. to look inside one.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional aria-ref to scope the snapshot to a subtree" },
          scope: { type: "string", enum: ["main", "body"], description: "Defaults to 'main'" },
          frame: { type: "number", description: "Index into the page's iframes (0-based) to snapshot inside one instead of the main page" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "diff",
      description: "Take a fresh snapshot right now and see exactly what changed since the last snapshot you took — use this after an action (click/type/navigate) instead of re-snapshotting and grepping blind to figure out what happened. No file paths to pass; it automatically diffs against whatever you last snapshotted. Ref numbers are ignored (they change on every snapshot regardless of real content changes), so the diff reflects actual content/state changes only. Same optional scoping params as snapshot.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional aria-ref to scope the new snapshot to a subtree" },
          scope: { type: "string", enum: ["main", "body"], description: "Defaults to 'main'" },
          frame: { type: "number", description: "Index into the page's iframes (0-based)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search a saved snapshot file for a pattern. The only way to explore snapshot content — reference lines will show [ref=eNN] tags usable with exec_js.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          file: { type: "string", description: "Path returned by a prior snapshot call" },
          flags: {
            type: "array",
            items: { type: "string" },
            description: "grep flags, e.g. -n, -i, -A3, -B2, -C2, -E, -c, -v",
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
        "one from the wallet. Always pauses to let the person at the terminal pick which saved card to use (or " +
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
        "this instruction (e.g. \"added it to the cart\" is a real end_task even if checkout might come next). " +
        "The browser tab stays open exactly as it is; the communicator decides whether to give you a next step " +
        "or wrap things up from here — that's not your call to make. `summary` is what actually gets " +
        "communicated to the person, same voice/style as any other reply: short, natural, no markdown.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
      },
    },
  },
];

function log(event, data) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  console.log(`[${ts}] ${event}: ${line.slice(0, 500)}`);
}

// Marks this task "waiting_for_user" in the registry (see tasks.js) for the duration of `fn` —
// so a concurrent communicator turn asking "what's the update on X" can tell this task is
// actually blocked on the user rather than still working, and forward the right kind of question
// (an answer that unblocks it, vs. a side status check) accordingly. Flips back to "running" once
// `fn` resolves, unless the task already finished out from under it (setFinished cleared
// `messages`) — re-marking a dead entry "running" would resurrect it incorrectly.
async function withWaitingForUser(userId, taskId, questionText, fn) {
  setWaitingForUser(userId, taskId, questionText);
  try {
    return await fn();
  } finally {
    const task = getTask(userId, taskId);
    if (task && task.status === "waiting_for_user") setRunning(userId, taskId, task.messages);
  }
}

function describeAskUserQuestion(args) {
  const first = args?.questions?.[0];
  if (!first) return "a question";
  return typeof first === "string" ? first : first.text ?? "a question";
}

async function dispatch(taskId, userId, name, args) {
  if (name === "navigate") return navigateTo(taskId, userId, args);
  if (name === "snapshot") return takeSnapshot(taskId, userId, args);
  if (name === "diff") return diffSnapshots(taskId, userId, args);
  if (name === "grep") return runGrep(args);
  if (name === "exec_js") return execJs(taskId, userId, args);
  if (name === "type_saved") return resolveTypeSaved(taskId, userId, args);
  if (name === "load_saved_card") return resolveLoadSavedCard(taskId, userId);
  if (name === "load_login") return resolveLoadLogin(taskId, userId, args);
  if (name === "ask_user") {
    return withWaitingForUser(userId, taskId, describeAskUserQuestion(args), () => resolveAskUser(taskId, userId, args));
  }
  if (name === "request_confirmation") {
    return withWaitingForUser(userId, taskId, args.summary ?? "a confirmation", () => resolveRequestConfirmation(taskId, userId, args));
  }
  if (name === "end_task") return { __paused: true, summary: args.summary ?? "" };
  if (name === "report_credential_result") return resolveReportCredentialResult(taskId, userId, args);
  return { error: `unknown tool: ${name}` };
}

// Pauses a task and awaits either a real follow-up (server.js's continue_task tool) or a decision
// that nothing more is coming (kill_task) — see tasks.js. Nothing spins/polls while parked here;
// this is a single await on a Promise some OTHER call resolves. Returns true if a follow-up
// arrived (already folded onto `messages` and the task marked running again — the caller should
// just loop back and keep going), false if it was killed instead (the caller should stop).
async function pauseAndWait(userId, taskId, summary, messages) {
  setPaused(userId, taskId, summary);
  const outcome = await waitForContinuation(userId, taskId);
  if (outcome.type === "kill") return false;
  messages.push({ role: "user", content: outcome.message });
  setRunning(userId, taskId, messages); // back to live — same messages array, same tab
  return true;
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
// `taskId`: for multi-task sessions, the caller (server.js) generates this and registers it via
// tasks.js's createTask() BEFORE calling runTask, so setRunning() below has a real registry entry
// to attach `messages` to. Defaults to a fresh id for the CLI direct-run path at the bottom of
// this file and any other caller that hasn't adopted the task registry — setRunning/setFinished
// silently no-op against a taskId with no registry entry, so this stays fully backward compatible.
export async function runTask(userId, userPrompt, history = [], taskId = randomUUID()) {
  const messages = [
    {
      role: "system",
      content:
        "You are Bro, a conversational assistant the user talks to naturally — most of what happens here is just talking back, like a person would. You also have a real execution layer for when a request actually needs something done, not just answered: a live browser you can control via navigate (go to a URL directly, actually waits for load), snapshot (dump the a11y tree — small results come back inline as `content`, large ones as a `path` to grep), diff (take a fresh snapshot now and see exactly what changed since your last snapshot — no paths to pass, it remembers), grep (search a large snapshot file, matches show [ref=eNN]), and exec_js (run JS against a ref or the page). Reach for those only when the task genuinely calls for an action (booking something, filling out a form, checking a real site) — a greeting, small talk, or a question you already know the answer to just gets a normal spoken reply, no browser involved. " +
        "Prefer navigate over guessing through a search engine when you already know the target site's URL. After any action that should change the page, prefer diff over re-snapshotting and grepping blind — it directly shows what changed instead of making you search for it. " +
        "Always snapshot before grepping, and re-snapshot if a ref stops resolving (the page changed). " +
        "When reading exec_js results with many similar items (e.g. seat availability), batch the query into one call (map/filter/join) rather than querying one item per tool call — that wastes turns fast. " +
        "Ask, don't guess: call ask_user for anything you're missing (quantity, date, which option, which linked account) rather than inventing a realistic-looking value. " +
        "type_saved fills username/password/card fields for you — you never see or type the real value yourself. Reading a field back the same way (el.value, outerHTML, or exec_js on/near it) is redacted too and won't tell you anything — check for a validation state instead (an \"invalid\"/error class or message near it) to know whether it was accepted. " +
        "After your first type_saved + submit attempt on a credential, whether it worked or not, always call report_credential_result with the real outcome — that's what actually saves a freshly-added login/card to the wallet on success, or reopens the form with your reason on failure. Never assume success just because nothing errored — check the actual page (an error banner, a declined charge, still on the login page). " +
        "Call end_task the moment you've finished whatever you were just asked, even if there might be more to do later (adding something to a cart is a real end_task — you don't know or decide whether checkout is coming next, that's the communicator's call, not yours). Your tab/session stays open either way; you'll get a new message here if there's a next step. " +
        "Every word you write outside a tool call — your final reply, every ask_user question, every request_confirmation summary, every end_task summary — gets forwarded to the communicator, which is what actually talks to the user (persona: \"Bro\"), not read as text by anyone directly. Write it short and natural, like a real person talking — no markdown, no asterisks/dashes/bullet points, no emoji, no headers — so it's easy for the communicator to relay as-is.",
    },
    ...(history.length
      ? history.map((turn) => ({ role: turn.role === "assistant" ? "assistant" : "user", content: turn.text }))
      : [{ role: "user", content: userPrompt }]),
  ];

  setRunning(userId, taskId, messages); // registers the live messages reference (see tasks.js)

  const MAX_TURNS = 200;
  let turn = 0;
  // Set when the communicator ends this task early (kill_task, server.js) — never by this loop's
  // own judgment anymore. This sub-agent has no ears of its own once it's mid-task; the
  // communicator is the only thing actually listening to the user in real time, so it's the only
  // thing that can hear "stop" and act on it. killTask() (tasks.js) flips the flag checked below;
  // if this loop is currently blocked inside an ask_user/request_confirmation await instead,
  // bridge.js's cancelTask() (called alongside killTask() by the same kill_task tool) rejects
  // that pending request directly, which surfaces here as a tool-dispatch error — checked for in
  // the catch block below rather than needing its own distinct error type.
  let stopped = null;

  try {
    while (turn++ < MAX_TURNS) {
      if (getTask(userId, taskId)?.killed) {
        stopped = "Ended by the user.";
        break;
      }
      const res = await llm.chat.completions.create({
        model: provider.model,
        messages,
        tools,
        ...providerExtraParams,
      });
      const msg = res.choices[0].message;
      if (msg.content) msg.content = sanitizeModelText(msg.content);
      messages.push(msg);

      if (msg.content) log("assistant", msg.content);

      // Both branches below mean the same thing: done with what was JUST asked, not necessarily
      // the whole task — e.g. "add fried chicken to the cart" finishing doesn't mean checkout
      // won't come next. Either way, pauseAndWait() holds the exact same tab/session/message
      // history open rather than closing anything, until the communicator either gives a real
      // follow-up (continue_task) or decides nothing more is coming (kill_task) — see tasks.js.
      //
      // .length check, not just truthiness — THE actual root cause of the "garbled repeated
      // output" investigation (reasoning_effort/max_tokens above turned out to be red herrings):
      // confirmed directly that DeepInfra's OpenAI-compat wrapper for this model always returns
      // tool_calls as [] rather than omitting the field/returning null the way DeepSeek's native
      // API and (presumably) grok do. `![]` is false in JS, so the old `!msg.tool_calls` check
      // never recognized "no tool calls" for this provider at all — it fell through every single
      // turn into a zero-iteration tool-dispatch loop, then straight back to the top of `while`
      // with no pause and no delay, feeding the model its own immediately-prior ramble as context
      // on every single pass. That's the entire mechanism behind the "infinite loop of glitchy
      // repeated text": not a model quality problem, not a reasoning-token leak, just this.
      if (!msg.tool_calls?.length) {
        // Defensive fallback — end_task (below) is the model's actual explicit way to signal
        // this; a bare reply with no tool call at all still means the same thing in practice
        // (there's nothing else for this turn to do), so it's treated the same way rather than
        // risking a stuck loop if the model just forgets to call end_task.
        if (!(await pauseAndWait(userId, taskId, msg.content ?? "", messages))) {
          // msg.content, not the generic string, whenever there actually is one — confirmed
          // directly as a real, previously-undiscovered bug: server.js's legacy start_task path
          // (what the wake-word flow uses) never registers a taskId in tasks.js's registry, so
          // waitForContinuation() always hits its "no such task" fallback and resolves `kill`
          // immediately, on literally every plain conversational reply, not just genuine
          // cancellations. That discarded the sub-agent's real, correct answer every single time
          // in favor of this hardcoded string — confirmed live: asked "Sup?", got back "Hey, not
          // much — just hanging out" server-side (visible in the logs), but the phone only ever
          // heard "Ended by the user." Falls back to the generic string only when there's truly
          // no content to report (an edge case, not the common path this was hitting).
          stopped = msg.content || "Ended by the user.";
          break;
        }
        continue;
      }

      let pausedSummary = null;
      for (const call of msg.tool_calls) {
        log("tool_call", { name: call.function.name, args: call.function.arguments });

        let result;
        try {
          const args = JSON.parse(call.function.arguments);
          result = await dispatch(taskId, userId, call.function.name, args);
        } catch (e) {
          result = { error: String(e.message ?? e) };
          if (getTask(userId, taskId)?.killed) stopped = "Ended by the user.";
        }

        log("tool_result", result);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        if (result?.__paused) pausedSummary = result.summary;
      }

      if (stopped) break;

      if (pausedSummary !== null) {
        // Same fix as the plain-reply branch above, same reasoning: pausedSummary (e.g. end_task's
        // own summary) is real, just-produced content — prefer it over the generic string for the
        // same "legacy start_task path always resolves kill immediately" reason.
        if (!(await pauseAndWait(userId, taskId, pausedSummary, messages))) {
          stopped = pausedSummary || "Ended by the user.";
          break;
        }
        continue;
      }
    }
    if (turn >= MAX_TURNS) log("warn", `hit MAX_TURNS (${MAX_TURNS}), stopping`);
  } catch (e) {
    setFinished(userId, taskId, "error", String(e.message ?? e));
    clearActiveCard(taskId);
    activeIdentity.delete(taskId);
    await closePage(taskId);
    throw e;
  }
  clearActiveCard(taskId);
  activeIdentity.delete(taskId);
  await closePage(taskId);

  const finalResult = stopped ?? messages.at(-1)?.content;
  setFinished(userId, taskId, "done", finalResult);
  return finalResult;
}

// Run directly: node agent.js "your task here" — uses a fixed local dev userId since there's no
// real session to authenticate outside the app/server flow.
if (import.meta.url === `file://${process.argv[1]}`) {
  const prompt = process.argv.slice(2).join(" ") || "Go to example.com and tell me the page title.";
  const devUserId = process.env.DEV_USER_ID || "local-dev";
  const startedAt = Date.now();
  runTask(devUserId, prompt).then((final) => {
    const elapsedSec = (Date.now() - startedAt) / 1000;
    console.log("\n--- final ---\n" + final);
    console.log(`\n⏱  ${elapsedSec.toFixed(1)}s (${process.env.LOCAL_CDP_URL ? "local" : "browserbase"})`);
  });
}
