// Replaces prompts.js. prompts.js was terminal scaffolding to get agent.js/wallet.js working
// fast (readline) — this is the real thing it was always standing in for: every
// human-in-the-loop gate (load_login, load_saved_card, ask_user, request_confirmation, plus
// phone.js's passphrase prompt) now round-trips over a WebSocket to the app UI instead of
// stdin. agent.js/wallet.js/phone.js don't otherwise change — they call named functions here
// exactly like they called prompts.js's, just with structured payloads instead of pre-formatted
// strings, so the UI can render logos/brand chips instead of a numbered text list.
//
// One assumption baked in: single local user, one app connected at a time (see project.md /
// the "local process" decision) — `socket` below is a single slot, not a room. Reconnecting
// (app backgrounded, phone locked) just calls setSocket again; any request already in flight
// when the old socket dropped stays pending until a new one answers it — see `pending` below.

import { randomUUID } from "node:crypto";

let socket = null;
const pending = new Map(); // id -> { resolve, reject, type }

export function setSocket(ws) {
  socket = ws;
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const waiting = pending.get(msg.id);
    if (!waiting) return; // stale/duplicate reply, or not a reply to anything we asked
    pending.delete(msg.id);
    waiting.resolve(msg.payload);
  });
  ws.on("close", () => {
    if (socket === ws) socket = null;
  });
}

export function hasSocket() {
  return socket !== null;
}

// Every UI round trip funnels through here: push { id, type, payload } down the socket, park a
// resolver keyed by id, return the promise. No timeout — these all gate a real user action
// (tap, dictate, type), which has no natural deadline; a task that's actually waiting on one of
// these just... waits, same as the CLI did sitting at a readline prompt.
function request(type, payload) {
  if (!socket) return Promise.reject(new Error("No app connected — nothing can answer this prompt right now."));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, type });
    try {
      socket.send(JSON.stringify({ id, type, payload }));
    } catch (e) {
      pending.delete(id);
      reject(e);
    }
  });
}

// --- wallet sheet: load_login's three steps (see agent.js's resolveLoadLogin) ---

// Step 1, only when a site has a saved default: two rows, "Use this" / "No, choose another" —
// rendered inside the wallet sheet, not the question dropdown (this is a wallet decision, not a
// generic agent question).
export async function confirmDefaultLogin({ site, identityLabel, providerType }) {
  const { value } = await request("wallet_confirm_default_login", { site, identityLabel, providerType });
  return value === true;
}

// Step 2: "Login to {site}" — identities already used here or matching a supported provider
// (most-recent-used first, sheet renders the ordering), plus one "Add {Provider} account" row
// per provider the current page actually supports. `candidates`/`addRows` are pre-shaped so the
// UI never has to know about wallet.js's PROVIDERS table itself.
export async function pickLogin({ site, candidates, addRows }) {
  return request("wallet_pick_login", { site, candidates, addRows });
  // -> { cancelled: true } | { pick: <identity key> } | { addNew: <provider type> }
}

// Step 3 (only on "add new"): one field per identityField + secretField the provider declares.
// The sheet builds the form from this list — nothing provider-specific is hardcoded client-side.
// `previousValues`/`error` are set on a retry after report_credential_result(success: false,
// reason) — see agent.js: the sheet pre-fills the form with what was just typed and shows the
// failure reason instead of starting the whole add-account flow over from a blank form.
export async function collectIdentity({ type, label, identityFields, secretFields, previousValues, error }) {
  const { values } = await request("wallet_collect_identity", { type, label, identityFields, secretFields, previousValues, error });
  return values;
}

// --- wallet sheet: load_saved_card's two steps (see agent.js's resolveLoadSavedCard) ---

export async function pickCard({ cards }) {
  return request("wallet_pick_card", { cards });
  // -> { cancelled: true } | { pick: <label> } | { addNew: true }
}

// The sheet validates client-side (Luhn/expiry/CVV/zip — same rules as wallet.js's own
// validateExpiry/validateCvv/validateZip/luhnCheck, mirrored in ui so it can retry inline
// without a round trip per keystroke) and only resolves once a fully valid card comes back.
// `previousCard`/`error` — same retry-prefill shape as collectIdentity above, driven by
// report_credential_result(kind: "card", success: false, reason) in agent.js. Can also resolve
// `{ cancelled: true }` now — a "back" out of the form to the card list, for when the card that
// was just entered (or just failed) isn't the one to keep fighting with; agent.js's
// pickOrAddCard loops back to pickCard on that outcome rather than being stuck on this form.
export async function collectCard({ previousCard, error } = {}) {
  const result = await request("wallet_collect_card", { previousCard, error });
  return result.cancelled ? { cancelled: true } : { label: result.label, card: result.card };
}

// --- question bubble: ask_user / request_confirmation (see agent.js) ---
// Deliberately a different UI surface from the wallet sheet above — these are one-off
// questions, answered on the same mic/text bar as everything else, typed out above the robot's
// head one at a time (see askQuestion() in app.js).

// `questions`: string[]. Always free text — no tappable-options rendering. Batched into one
// round trip (the app walks through them sequentially), same as the old ask_user did with
// askPlain in a loop, just resolved together instead of one at a time.
export async function askQuestions(questions) {
  const { answers } = await request("ask_questions", { questions });
  return answers; // string[], one per question, same order
}

export async function confirmAction(summary) {
  const { value } = await request("confirm_action", { summary });
  return value === true;
}

// --- phone.js's passphrase gate — structurally a secret prompt, not a wallet browse/pick step,
// so it gets its own type even though it renders as a simple secure field. ---

export async function unlockPhone(reason) {
  const { value } = await request("unlock_phone", { reason });
  return value;
}

export function closeBridge() {
  pending.forEach(({ reject }) => reject(new Error("Bridge closed")));
  pending.clear();
}
