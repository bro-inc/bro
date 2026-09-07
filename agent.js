import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage, typeSecret, typeText, clickRef, currentUrl, fileUpload, runShell, drainRecentDownloads } from "./tools.js";
import { listFiles } from "./files.js";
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
    const pick = await pickCard(userId, { cards });

    if (pick.cancelled) return { error: "User cancelled card selection — do not proceed with payment." };

    if (pick.addNew) {
      // Deliberately NOT saved yet — see report_credential_result below. A card only earns a
      // spot in the wallet once it's actually been used successfully; until then it just sits in
      // activeCard (pendingAdd flags it as unverified) so type_saved can still fill it in.
      // setPendingCard, not setActiveCard — this card was never decrypted via the phone (nothing
      // to unlock, it was just typed into the add-card form), so CARD_TTL_MS's short clock
      // doesn't apply; it lives for the task's duration until verified.
      const collected = await collectCard(userId, prefill ? { previousCard: prefill.card, error: prefill.reason } : {});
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
    if (entry && (await confirmDefaultLogin(userId, { site, identityLabel: describeIdentity(entry), providerType: entry.type }))) {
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
  });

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
  });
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
async function resolveAskUser(userId, { questions = [] } = {}) {
  const answers = await askQuestions(userId, questions.map((q) => (typeof q === "string" ? q : q.text)));
  return { result: questions.map((q, i) => ({ question: typeof q === "string" ? q : q.text, answer: answers[i] })) };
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

// Declining does NOT end the task — see stop_task below. A "no" here means "not that specific
// action," not "abort everything": the browser tab, the conversation, and everything already
// figured out (which theatre, which flight) all stay alive. The system prompt tells the model
// to treat a decline as a cue to ask what to do differently (try another option, a different
// site) and keep going in the same task — only stop_task, a distinct explicit signal, actually
// ends the run early.
async function resolveRequestConfirmation(userId, { summary }) {
  log("confirmation_requested", summary);
  const approved = await confirmAction(userId, summary);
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
    });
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
      description: "Run JavaScript against the live page. Pass a ref (from a grep match) to scope to that element (available as `el`), or omit ref for page-level JS. Pass frame (matching a prior snapshot's frame index) to run inside an iframe instead of the main page. To type into a plain field: native value setter (Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set) + dispatch 'input'/'change'. This does NOT work on fields the snapshot marks [managed] (a JS framework owns the value) — use type_text / click_ref for those.",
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
      name: "type_text",
      description:
        "Type into a field with real CDP keystrokes (clicks it to focus, then types character by " +
        "character) — indistinguishable from a human at the browser level. Use this instead of exec_js " +
        "for any field the snapshot marks [managed]: those are owned by a JS framework (React/Vue/etc.) " +
        "or are custom widgets, and a synthetic value-set sets the DOM but never reaches the framework, " +
        "so the form still treats the field as empty on submit. Also use it for masked inputs, " +
        "type-ahead/autocomplete, and anything that reacts per keystroke. Not for credentials/card fields " +
        "— use type_saved for those. REPLACES the field's entire contents (it selects-all + deletes " +
        "first), so always pass the complete final value — never a fragment to append. No length or time " +
        "limit; a long essay answer in one call is fine.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Ref of the field, from a snapshot" },
          text: { type: "string", description: "Text to type" },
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
        "Click an element with a real CDP mouse event (trusted input). Use this instead of exec_js el.click() " +
        "for [managed] choice controls — radios, checkboxes, switches, and the options inside a custom " +
        "dropdown/listbox/radiogroup: setting el.checked or el.value won't register with the framework. " +
        "Flow for a custom dropdown: click_ref the trigger to open it, snapshot, then click_ref the option " +
        "by its ref. Also the right call for Submit/Confirm/Pay buttons that gate on trusted input.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Ref of the element to click, from a snapshot" },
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
        "they want instead (a different option, a different site, or to actually stop). Only stop_task actually " +
        "ends the task early; a decline by itself never does.",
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
      name: "stop_task",
      description:
        "Ends the task right now, cleanly — call this only when the user has explicitly said to stop/cancel/never " +
        "mind (including after declining a request_confirmation and then saying they don't want to keep going), " +
        "never as a guess or because you're stuck. `reason` is a short, real, page-grounded sentence explaining " +
        "why you're stopping, shown to the user as the task's final message.",
      parameters: {
        type: "object",
        properties: { reason: { type: "string" } },
        required: ["reason"],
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

// Everything except grep, always available — plus grep itself, only once needsGrep says this
// task has actually earned it (see dispatch below). Built once and reused per task rather than
// re-filtering the full list every turn.
const toolsWithoutGrep = tools.filter((t) => t.function.name !== "grep");

function log(event, data) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  console.log(`[${ts}] ${event}: ${line.slice(0, 500)}`);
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
  if (name === "exec_js") return execJs(taskId, userId, args);
  if (name === "type_text") return typeText(taskId, userId, args);
  if (name === "click_ref") return clickRef(taskId, userId, args);
  if (name === "type_saved") return resolveTypeSaved(taskId, userId, args);
  if (name === "load_saved_card") return resolveLoadSavedCard(taskId, userId);
  if (name === "load_login") return resolveLoadLogin(taskId, userId, args);
  if (name === "ask_user") return resolveAskUser(userId, args);
  if (name === "request_confirmation") return resolveRequestConfirmation(userId, args);
  if (name === "report_credential_result") return resolveReportCredentialResult(taskId, userId, args);
  if (name === "stop_task") return { result: "stopped", __stop: true, reason: args.reason };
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
export async function runTask(userId, userPrompt) {
  const taskId = randomUUID();
  const messages = [
    {
      role: "system",
      content:
        "You control a live browser via navigate (go to a URL directly, actually waits for load), snapshot (dump the a11y tree — almost always comes back inline as `content`, just read it), diff (take a fresh snapshot now and see exactly what changed since your last snapshot — no paths to pass, it remembers), and exec_js (run JS against a ref or the page). A `grep` tool appears ONLY once a snapshot/diff result genuinely comes back too large to read inline (a `path` with no `content`) — it's not normally available, don't expect it on an ordinary-sized page. " +
        "Prefer navigate over guessing through a search engine when you already know the target site's URL. After any action that should change the page, prefer diff over re-snapshotting blind — it directly shows what changed instead of making you search for it. " +
        "Re-snapshot if a ref stops resolving (the page changed). When a modal/dialog/drawer/popup just opened (e.g. right after a click), snapshot it directly with { selector: '[role=\"dialog\"]' } (or whatever selector fits) instead of snapshotting the whole page — cheaper, and less to read. " +
        "When reading exec_js results with many similar items (e.g. seat availability), batch the query into one call (map/filter/join) rather than querying one item per tool call — that wastes turns fast. " +
        "Filling form fields: a snapshot marks a field [managed] when a JS framework (React/Vue/etc.) or a custom widget owns its value. On a [managed] field an exec_js value-set (el.value = ..., el.checked = ...) updates the DOM but never reaches the framework — it looks filled, then the form rejects it as empty on submit. Use type_text for [managed] text fields and click_ref for [managed] choice controls (radio/checkbox/switch, and options inside a custom dropdown: click_ref the trigger, snapshot, click_ref the option). Plain (unmarked) fields are fine to set with exec_js. A `[react: ...]` tag on a field means the framework's value disagrees with what's on screen — your fill didn't register; redo it with type_text / click_ref and re-snapshot until the tag is gone. A snapshot with no [react: ...] tags means everything registered. " +
        "Ask, don't guess: call ask_user for anything you're missing (quantity, date, which option, which linked account) rather than inventing a realistic-looking value. " +
        "For anything involving documents — applying to a job, uploading a résumé or cover letter, downloading or editing a file — you have a persistent per-user file workspace: list_files shows what's saved, upload_file attaches one to a file input (use its `selector` arg for the hidden file inputs job forms use), and shell runs commands inside that workspace only (install packages, rewrite a PDF/DOCX with python, etc.) — it can't see anything outside it. Downloads save into the workspace on their own — clicking a real download link works, and so does navigating straight to a file's download URL (e.g. a Google Doc's /export?format=docx). Start such a task by calling list_files. " +
        "Never type a username/password/card value yourself, not even via exec_js — a snapshot shows real field values as plain text, so anything typed that way leaks straight back into your own context on the next snapshot. Use type_saved instead. Reading a value back out the same way (el.value, outerHTML, or any exec_js on/near a field type_saved just filled) is redacted too and won't tell you anything — if you need to know whether a type_saved field is accepted, check for a validation state (an \"invalid\"/error class or message near it), not its contents. " +
        "If a field (especially a payment field) still shows the same wrong value after a second type_saved attempt, that's a real data/format problem, not a fluke worth retrying differently — stop and call report_credential_result(success: false) with what you saw, rather than escalating into manually poking the field's internals (setting .value directly, synthetic keyboard events, reaching into its React/JS internals, invoking its handlers directly). Payment fields are frequently a secure/tokenized vault iframe (Stripe, VGS, etc.) that deliberately rejects exactly that kind of non-genuine input — trying to defeat it is both the wrong tool for the job and not something to attempt regardless. report_credential_result's retry path (a corrected value, retyped normally) is the right next step, not a workaround. " +
        "A freshly-added login or card (load_login/load_saved_card's \"add new\" branch) is NOT saved to the wallet yet — it only becomes trusted after you actually attempt to use it (sign in, or pay) and call report_credential_result with the real outcome. Never skip this step, and never assume it worked just because nothing errored — check the actual page (an error banner, a declined charge, still on the login page) before deciding success or failure. " +
        "Call request_confirmation exactly once, right before the click that actually commits something irreversible (Book/Pay/Submit/Confirm/Send) — a concrete summary from the page, not boilerplate. A decline means don't do THAT action, not that the task is over — stay in the task and ask_user what they'd like instead. " +
        "Only call stop_task when the user has explicitly said to stop/cancel/never mind — never on your own judgment, and never just because request_confirmation was declined.",
    },
    { role: "user", content: userPrompt },
  ];

  const MAX_TURNS = 200;
  let turn = 0;
  let stopped = null; // set by stop_task — breaks the outer loop after this turn's results are recorded

  const runStartedAt = Date.now();
  try {
    while (turn++ < MAX_TURNS) {
      const llmStartedAt = Date.now();
      const res = await llm.chat.completions.create({
        model: provider.model,
        messages,
        tools: !GREP_NEVER && needsGrep.has(taskId) ? tools : toolsWithoutGrep,
      });
      benchRecordLlm(Date.now() - llmStartedAt);
      const msg = res.choices[0].message;
      messages.push(msg);

      if (msg.content) log("assistant", msg.content);
      if (!msg.tool_calls) break;

      for (const call of msg.tool_calls) {
        log("tool_call", { name: call.function.name, args: call.function.arguments });

        let result;
        const toolStartedAt = Date.now();
        try {
          const args = JSON.parse(call.function.arguments);
          result = await dispatch(taskId, userId, call.function.name, args);
        } catch (e) {
          result = { error: String(e.message ?? e) };
        }
        benchRecordTool(call.function.name, Date.now() - toolStartedAt);

        log("tool_result", result);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        if (result?.__stop) stopped = result.reason || "Stopped.";
      }

      if (stopped) break;
    }
    if (turn >= MAX_TURNS) log("warn", `hit MAX_TURNS (${MAX_TURNS}), stopping`);
  } finally {
    clearActiveCard(taskId);
    activeIdentity.delete(taskId);
    needsGrep.delete(taskId);
    // KEEP_OPEN=1 (CLI dev only): leave the headed Chromium up on whatever page the run
    // ended on so a human can eyeball / finish the last click. Process is parked below.
    if (process.env.KEEP_OPEN !== "1") await closePage(taskId);
    benchReport(Date.now() - runStartedAt);
  }

  // stop_task's result lives in a tool-role message (raw JSON), not a readable assistant
  // message — return the human-readable reason directly in that case instead of the JSON blob.
  return stopped ?? messages.at(-1)?.content;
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
    if (process.env.KEEP_OPEN === "1") {
      console.log("\n🪟  KEEP_OPEN=1 — browser left open. Ctrl+C this process to close it.");
      setInterval(() => {}, 1 << 30); // park forever
    }
  });
}
