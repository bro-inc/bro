import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage, typeSecret, typeSecretBySelector, currentUrl } from "./tools.js";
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
import { askPlain, askSecret, askChoice, askYesNo, collectNewCard, closePrompts } from "./prompts.js";
import { findFieldSelector } from "./siteMaps.js";

// Maps type_saved's existing field-name vocabulary (kebab-case, what the model already knows)
// to siteMaps.js's field keys (camelCase, matching Map the Web's own schema vocabulary —
// see siteMaps.js's header for why that's the convention used there). Kept here rather than
// in siteMaps.js because this mapping is specifically about bridging this tool surface to that
// data, not a property of the data itself.
const SITE_MAP_FIELD_KEYS = {
  "card-number": "cardNumber",
  "expiry-month": "cardExpirationMonth",
  "expiry-year": "cardExpirationYear",
  // Combined MM/YY box — confirmed live on DoorDash (VGS Collect renders expiration as one
  // field, not separate month/year inputs). Value is built specially in
  // resolveFillMappedField below, since CARD_FIELDS has no single "expiry" property to read.
  expiry: "cardExpirationDate",
  cvv: "cardCvv",
  name: "cardholderName",
  zip: "zipCode",
  username: "username",
  password: "password",
  email: "email",
};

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
// below, which is also global, not resolved automatically off the current domain.
//
// CARD_TTL_MS bounds how long the decrypted plaintext can sit in this process's memory after
// the phone unlocks it — a real gap otherwise: without this, activeCard only ever got cleared
// in runTask's `finally`, meaning a card unlocked early in a task stayed in memory for however
// long the REST of the task took, possibly many more turns/minutes, not just the few seconds
// actually needed to fill six fields. This doesn't eliminate the exposure (something has to
// hold the value locally to issue the CDP keystroke commands at all — that's unavoidable given
// this process is the one driving Browserbase), it bounds it to a fixed, short worst case
// regardless of what else the task does afterward. A card form that legitimately needs fields
// filled in more than one type_saved call across screens still works fine within the window;
// past it, type_saved just errors same as "no card loaded" and the model calls load_saved_card
// again, re-prompting the phone — a deliberate fail-closed tradeoff, not a bug.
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

function clearActiveCard(taskId) {
  clearTimeout(cardTimers.get(taskId));
  cardTimers.delete(taskId);
  activeCard.delete(taskId);
}

// Which sign-in identity is "loaded" right now, per task — set by load_login, consumed by
// type_saved's identity-field branch (email/username/password). Same shape as activeCard:
// identities are global objects (see wallet.js), load_login is the one step that picks which
// one applies to the current site and makes it active for typing.
const activeIdentity = new Map();

// Resolves one { ref, field } pair. Real keystrokes are inherently sequential/per-element —
// there's no such thing as one trusted browser operation that types into 8 fields at once —
// so type_saved (below) just calls this once per pair in a loop; batching only collapses the
// *tool-call* round trip, not the underlying keystrokes.
//
// Pure resolve-and-type — never itself prompts a human, and never looks anything up by
// domain. Both identities and cards are global wallet objects now; the only thing that scopes
// either one to "this site" is whichever load_login/load_saved_card call the model already
// made. If nothing's loaded, this just errors and tells the model which tool to call first.
async function resolveOneSavedField(taskId, { ref, field }) {
  const cardProp = CARD_FIELDS[field];
  if (cardProp) {
    const active = activeCard.get(taskId);
    if (!active) return { ref, field, ok: false, error: "No card loaded — call load_saved_card first." };
    const r = await typeSecret(taskId, { ref, value: active.card[cardProp] });
    return r.error ? { ref, field, ok: false, error: r.error } : { ref, field, ok: true };
  }

  const active = activeIdentity.get(taskId);
  if (!active) return { ref, field, ok: false, error: "No sign-in identity loaded — call load_login first." };
  const value = active.identity[field];
  if (value == null) {
    return { ref, field, ok: false, error: `The loaded identity has no "${field}" field. It has: ${Object.keys(active.identity).join(", ")}.` };
  }
  const r = await typeSecret(taskId, { ref, value });
  return r.error ? { ref, field, ok: false, error: r.error } : { ref, field, ok: true };
}

// One tool call for one field or many — a batch of one is just one. Runs each pair
// sequentially (real click+type per field) and always returns a per-field outcome instead of
// failing the whole call on the first miss, so the model can re-snapshot and retry only
// whichever fields actually failed (a stale ref, a validation popup that stole focus) rather
// than re-typing everything.
async function resolveTypeSaved(taskId, { fields }) {
  const results = [];
  for (const pair of fields) {
    try {
      results.push(await resolveOneSavedField(taskId, pair));
    } catch (e) {
      results.push({ ref: pair.ref, field: pair.field, ok: false, error: String(e.message ?? e) });
    }
  }
  return { result: results };
}

// Deterministic alternative to type_saved for a known-mapped site (siteMaps.js) — the target
// field is looked up by a curated selector, never a ref the model picked off a snapshot, so
// injected page content (a review, a listing, a compromised ad) has nothing to influence for
// this field. Value resolution is otherwise identical to resolveOneSavedField above — same
// activeCard/activeIdentity, same "load_saved_card/load_login first" requirement — only the
// targeting mechanism differs. Deliberately NOT a merge with resolveOneSavedField: keeping
// them separate means this new, less-tested path can't regress the existing ref-based one.
async function resolveFillMappedField(taskId, { category, field }) {
  const mapKey = SITE_MAP_FIELD_KEYS[field];
  if (!mapKey) {
    return { error: `Unknown field "${field}". Known: ${Object.keys(SITE_MAP_FIELD_KEYS).join(", ")}.` };
  }

  const url = await currentUrl(taskId);
  const resolved = findFieldSelector(url, category, mapKey);
  if (!resolved) {
    return { error: `No curated field map for this site/category/field — fall back to snapshot + type_saved for this one field.` };
  }
  const { selector, frame } = resolved;

  let value;
  if (field === "expiry") {
    // Combined MM/YY box — see SITE_MAP_FIELD_KEYS above for why this can't go through
    // CARD_FIELDS like every other card property.
    const active = activeCard.get(taskId);
    if (!active) return { error: "No card loaded — call load_saved_card first." };
    const { expiryMonth, expiryYear } = active.card;
    value = `${String(expiryMonth).padStart(2, "0")}/${String(expiryYear).slice(-2)}`;
  } else {
    const cardProp = CARD_FIELDS[field];
    if (cardProp) {
      const active = activeCard.get(taskId);
      if (!active) return { error: "No card loaded — call load_saved_card first." };
      value = active.card[cardProp];
    } else {
      const active = activeIdentity.get(taskId);
      if (!active) return { error: "No sign-in identity loaded — call load_login first." };
      value = active.identity[field];
      if (value == null) return { error: `The loaded identity has no "${field}" field.` };
    }
  }

  const r = await typeSecretBySelector(taskId, { selector, value, frame });
  return r.error ? { error: r.error } : { result: `Filled "${field}" via the curated site map — no ref, no page content involved in targeting it.` };
}

// Always shows the picker, even with exactly one card saved or zero — so "add a new card" is
// always reachable and a wrong-guess tool call never forces a real choice out of the human.
async function resolveLoadSavedCard(taskId) {
  const cards = listCards();
  const items = cards.map((c) => `${c.label} (${c.brand} ending ${c.last4})`);
  const choice = await askChoice("Select a card to use for this checkout:", items, { addLabel: "Add a new card" });

  if (choice.cancelled) return { error: "User cancelled card selection — do not proceed with payment." };

  if (choice.addNew) {
    const { label, card } = await collectNewCard();
    await saveCard(label, card);
    setActiveCard(taskId, { label, card });
    return {
      result: `Added and loaded card "${label}". Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call.`,
    };
  }

  const picked = cards[choice.index];
  // getCard prompts live for the phone passphrase (see phone.js) — this is the actual
  // zero-knowledge gate: nothing about the backend/WALLET_MASTER_KEY can produce this card's
  // real value without it, and it only ever happens right here, after a real human pick.
  // setActiveCard (not a raw .set) starts the CARD_TTL_MS clock right now — the plaintext
  // doesn't get to sit in memory for however long the rest of the task takes.
  setActiveCard(taskId, { label: picked.label, card: await getCard(picked.label) });
  return {
    result: `Loaded card "${picked.label}" (${picked.brand} ending ${picked.last4}). Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call.`,
  };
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
async function resolveLoadLogin(taskId, { providers = [] } = {}) {
  const site = siteKeyFromUrl(await currentUrl(taskId));
  const known = providers.filter((p) => LOGIN_PROVIDERS[p.type]);
  const labelFor = (type) => known.find((p) => p.type === type)?.label;
  const siteLogin = getSiteLogin(site);

  if (siteLogin?.default) {
    const entry = getIdentity(siteLogin.default);
    if (entry && (await askYesNo(`Use ${describeIdentity(entry)} for ${site}?`))) {
      activeIdentity.set(taskId, { key: siteLogin.default, identity: entry });
      return { result: loginResultMessage(entry, labelFor(entry.type)) };
    }
  }

  const candidateKeys = new Set(siteLogin?.used ?? []);
  for (const p of known) for (const c of listIdentitiesByType(p.type)) candidateKeys.add(c.key);
  const candidates = [...candidateKeys].map((key) => ({ key, entry: getIdentity(key) })).filter((c) => c.entry);

  const items = candidates.map((c) => describeIdentity(c.entry));
  const addRows = known.map((p) => `Add new ${LOGIN_PROVIDERS[p.type].label}${p.label ? ` ("${p.label}")` : ""}`);
  const choice = await askChoice(`How do you want to sign into ${site}?`, [...items, ...addRows]);

  if (choice.cancelled) return { error: "User cancelled sign-in selection — do not proceed with login." };

  if (choice.index < candidates.length) {
    const picked = candidates[choice.index];
    linkIdentityToSite(site, picked.key);
    activeIdentity.set(taskId, { key: picked.key, identity: picked.entry });
    return { result: loginResultMessage(picked.entry, labelFor(picked.entry.type)) };
  }

  const providerPicked = known[choice.index - candidates.length];
  const provider = LOGIN_PROVIDERS[providerPicked.type];
  const values = {};
  for (const f of [...provider.identityFields, ...provider.secretFields]) {
    values[f] = provider.secretFields.includes(f) ? await askSecret(`${f}: `) : await askPlain(`${f}: `);
  }
  const key = saveIdentity(providerPicked.type, values);
  linkIdentityToSite(site, key);
  const entry = getIdentity(key);
  activeIdentity.set(taskId, { key, identity: entry });
  return { result: `Added. ${loginResultMessage(entry, providerPicked.label)}` };
}

// Plain questions only now — deciding HOW to sign in and collecting a missing credential both
// moved into load_login (the picker IS the discovery/add-new mechanism, same as
// load_saved_card). This is left for everything else: quantities, dates, which linked account,
// and one-time codes (email_otp has no secretFields to store — a fresh code every time is
// structurally only ever answerable here, never via type_saved).
async function resolveAskUser(taskId, { questions = [] } = {}) {
  const answers = [];
  for (const q of questions) answers.push(await askPlain(`\n${q}\n> `));
  return { result: questions.map((q, i) => ({ question: q, answer: answers[i] })) };
}

async function resolveRequestConfirmation({ summary }) {
  console.log(`\n⚠️  Confirmation requested: ${summary}`);
  const approved = await askYesNo("Proceed?");
  return { result: approved ? "approved" : "declined" };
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
      name: "fill_mapped_field",
      description:
        "Call this INSTEAD of type_saved, before ever taking a snapshot of this form, for a field that might be on " +
        "a site with a curated field map (checkout/payment forms and login forms on major, well-known sites). No " +
        "ref needed — the target field is looked up deterministically for this exact site, never guessed from page " +
        "content. If it errors saying there's no curated map, that's expected for most sites — fall back to the " +
        "normal snapshot -> grep -> type_saved flow for that field, same as always; this is a shortcut for sites " +
        "that have one, not a required first step everywhere. Requires load_saved_card or load_login to already be " +
        "active first, same as type_saved. category is the kind of form; field uses the same names type_saved does.",
      parameters: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["account-login", "payment"] },
          field: {
            type: "string",
            enum: ["email", "username", "password", "card-number", "expiry-month", "expiry-year", "expiry", "cvv", "name", "zip"],
          },
        },
        required: ["category", "field"],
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
      name: "ask_user",
      description:
        "Ask the person running this task something you're missing to proceed (a quantity, a date, which option " +
        "they want, which of several linked accounts to use, a one-time code sent to their email/phone). Never " +
        "invent a detail instead of asking, even a realistic-looking one. Batch everything you're missing into " +
        "one call as separate atomic questions rather than calling this repeatedly. For anything about HOW to " +
        "sign into a site or which credential to use, call load_login instead — this is for everything else.",
      parameters: {
        type: "object",
        properties: {
          questions: { type: "array", items: { type: "string" } },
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
        "sentence you write yourself (real price/time/destination, not boilerplate). If declined, stop immediately " +
        "and report back instead of proceeding.",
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

async function dispatch(taskId, name, args) {
  if (name === "navigate") return navigateTo(taskId, args);
  if (name === "snapshot") return takeSnapshot(taskId, args);
  if (name === "diff") return diffSnapshots(taskId, args);
  if (name === "grep") return runGrep(args);
  if (name === "exec_js") return execJs(taskId, args);
  if (name === "type_saved") return resolveTypeSaved(taskId, args, log);
  if (name === "fill_mapped_field") return resolveFillMappedField(taskId, args);
  if (name === "load_saved_card") return resolveLoadSavedCard(taskId);
  if (name === "load_login") return resolveLoadLogin(taskId, args);
  if (name === "ask_user") return resolveAskUser(taskId, args);
  if (name === "request_confirmation") return resolveRequestConfirmation(args);
  return { error: `unknown tool: ${name}` };
}

export async function runTask(userPrompt) {
  const taskId = randomUUID();
  const messages = [
    {
      role: "system",
      content:
        "You control a live browser via navigate (go to a URL directly, actually waits for load), snapshot (dump the a11y tree — small results come back inline as `content`, large ones as a `path` to grep), diff (take a fresh snapshot now and see exactly what changed since your last snapshot — no paths to pass, it remembers), grep (search a large snapshot file, matches show [ref=eNN]), and exec_js (run JS against a ref or the page). " +
        "Prefer navigate over guessing through a search engine when you already know the target site's URL. After any action that should change the page, prefer diff over re-snapshotting and grepping blind — it directly shows what changed instead of making you search for it. " +
        "Always snapshot before grepping, and re-snapshot if a ref stops resolving (the page changed). " +
        "When reading exec_js results with many similar items (e.g. seat availability), batch the query into one call (map/filter/join) rather than querying one item per tool call — that wastes turns fast. " +
        "Ask, don't guess: call ask_user for anything you're missing (quantity, date, which option, which linked account) rather than inventing a realistic-looking value. " +
        "Never type a username/password/card value yourself, not even via exec_js — a snapshot shows real field values as plain text, so anything typed that way leaks straight back into your own context on the next snapshot. Use type_saved instead. " +
        "Call request_confirmation exactly once, right before the click that actually commits something irreversible (Book/Pay/Submit/Confirm/Send) — a concrete summary from the page, not boilerplate. If declined, stop and report back instead of proceeding.",
    },
    { role: "user", content: userPrompt },
  ];

  const MAX_TURNS = 100;
  let turn = 0;

  try {
    while (turn++ < MAX_TURNS) {
      const res = await llm.chat.completions.create({
        model: provider.model,
        messages,
        tools,
      });
      const msg = res.choices[0].message;
      messages.push(msg);

      if (msg.content) log("assistant", msg.content);
      if (!msg.tool_calls) break;

      for (const call of msg.tool_calls) {
        log("tool_call", { name: call.function.name, args: call.function.arguments });

        let result;
        try {
          const args = JSON.parse(call.function.arguments);
          result = await dispatch(taskId, call.function.name, args);
        } catch (e) {
          result = { error: String(e.message ?? e) };
        }

        log("tool_result", result);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    if (turn >= MAX_TURNS) log("warn", `hit MAX_TURNS (${MAX_TURNS}), stopping`);
  } finally {
    clearActiveCard(taskId);
    activeIdentity.delete(taskId);
    await closePage(taskId);
    closePrompts();
  }

  return messages.at(-1)?.content;
}

// Run directly: node agent.js "your task here"
if (import.meta.url === `file://${process.argv[1]}`) {
  const prompt = process.argv.slice(2).join(" ") || "Go to example.com and tell me the page title.";
  const startedAt = Date.now();
  runTask(prompt).then((final) => {
    const elapsedSec = (Date.now() - startedAt) / 1000;
    console.log("\n--- final ---\n" + final);
    console.log(`\n⏱  ${elapsedSec.toFixed(1)}s (${process.env.LOCAL_CDP_URL ? "local" : "browserbase"})`);
  });
}
