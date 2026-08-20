// Replaces prompts.js. prompts.js was terminal scaffolding to get agent.js/wallet.js working
// fast (readline) — this is the real thing it was always standing in for: every
// human-in-the-loop gate (load_login, load_saved_card, ask_user, request_confirmation, plus
// phone.js's passphrase prompt) now round-trips over a WebSocket to the app UI instead of
// stdin. agent.js/wallet.js/phone.js don't otherwise change — they call named functions here
// exactly like they called prompts.js's, just with structured payloads instead of pre-formatted
// strings, so the UI can render logos/brand chips instead of a numbered text list.
//
// Multi-user: `sockets` is a userId -> ws map, not a single slot — server.js authenticates each
// WebSocket connection (session token in the query string, see auth.js) before it ever reaches
// setSocket, so every request/reply here is already scoped to one real user's own connection.
// Two different users' pending requests can never cross paths: request ids are still globally
// unique (randomUUID), but more importantly each user's replies only ever arrive on THAT user's
// own socket, whose message listener only resolves entries this module itself queued. Reconnecting
// (app backgrounded, phone locked) just calls setSocket(userId, ws) again; any request already in
// flight when the old socket dropped stays pending until a new one for that same userId answers it.

import { randomUUID } from "node:crypto";

const sockets = new Map(); // userId -> ws
const pending = new Map(); // id -> { resolve, reject, type, userId, taskId }

export function setSocket(userId, ws) {
  sockets.set(userId, ws);
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const waiting = pending.get(msg.id);
    if (!waiting || waiting.userId !== userId) return; // stale/duplicate reply, not ours, or not a reply to anything we asked
    pending.delete(msg.id);
    waiting.resolve(msg.payload);
  });
  ws.on("close", () => {
    if (sockets.get(userId) === ws) sockets.delete(userId);
  });
}

export function hasSocket(userId) {
  return sockets.has(userId);
}

// Returns whichever connection is *currently* live for this user, not necessarily the one that
// was live when some earlier async operation (e.g. runTask) started. server.js needs this for the
// task_done/task_error notification specifically: startTask() in app.js closes the connection
// that sent start_task and hands off to a new one (BroBackgroundService on Android, a reconnected
// direct socket on iOS/fallback) almost immediately, well before a real runTask() finishes — so a
// closure over the original ws is stale by the time the result is ready. Looking it up fresh here
// is the same trick the wallet/question requests above already rely on via setSocket().
export function getSocket(userId) {
  return sockets.get(userId);
}

// Every UI round trip funnels through here: push { id, type, payload } down this user's socket,
// park a resolver keyed by id, return the promise. No timeout — these all gate a real user action
// (tap, dictate, type), which has no natural deadline; a task that's actually waiting on one of
// these just... waits, same as the CLI did sitting at a readline prompt. Browserbase's own session
// timeout (see tools.js) is the worst-case backstop against a task's browser session sitting open
// forever with nobody ever coming back to it. `taskId` (optional — wallet/phone gates don't pass
// one) is stored purely so cancelTask() below can reject exactly ONE task's pending request
// without touching any other concurrently-running task's — see server.js's kill_task tool.
function request(userId, type, payload, taskId) {
  const ws = sockets.get(userId);
  if (!ws) return Promise.reject(new Error("No app connected for this user — nothing can answer this prompt right now."));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, type, userId, taskId });
    try {
      ws.send(JSON.stringify({ id, type, payload }));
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
export async function confirmDefaultLogin(userId, { site, identityLabel, providerType }, taskId) {
  const { value } = await request(userId, "wallet_confirm_default_login", { site, identityLabel, providerType }, taskId);
  return value === true;
}

// Step 2: "Login to {site}" — identities already used here or matching a supported provider
// (most-recent-used first, sheet renders the ordering), plus one "Add {Provider} account" row
// per provider the current page actually supports. `candidates`/`addRows` are pre-shaped so the
// UI never has to know about wallet.js's PROVIDERS table itself.
export async function pickLogin(userId, { site, candidates, addRows }, taskId) {
  return request(userId, "wallet_pick_login", { site, candidates, addRows }, taskId);
  // -> { cancelled: true } | { pick: <identity key> } | { addNew: <provider type> }
}

// Step 3 (only on "add new"): one field per identityField + secretField the provider declares.
// The sheet builds the form from this list — nothing provider-specific is hardcoded client-side.
// `previousValues`/`error` are set on a retry after report_credential_result(success: false,
// reason) — see agent.js: the sheet pre-fills the form with what was just typed and shows the
// failure reason instead of starting the whole add-account flow over from a blank form.
export async function collectIdentity(userId, { type, label, identityFields, secretFields, previousValues, error }, taskId) {
  const { values } = await request(userId, "wallet_collect_identity", { type, label, identityFields, secretFields, previousValues, error }, taskId);
  return values;
}

// --- wallet sheet: load_saved_card's two steps (see agent.js's resolveLoadSavedCard) ---

export async function pickCard(userId, { cards }, taskId) {
  return request(userId, "wallet_pick_card", { cards }, taskId);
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
export async function collectCard(userId, { previousCard, error } = {}, taskId) {
  const result = await request(userId, "wallet_collect_card", { previousCard, error }, taskId);
  return result.cancelled ? { cancelled: true } : { label: result.label, card: result.card };
}

// --- question bubble: ask_user / request_confirmation (see agent.js) ---
// Deliberately a different UI surface from the wallet sheet above — these are one-off
// questions, answered on the same mic/text bar as everything else, typed out above the robot's
// head one at a time (see askQuestion() in app.js).

// `questions`: string[]. Always free text — no tappable-options rendering. Batched into one
// round trip (the app walks through them sequentially), same as the old ask_user did with
// askPlain in a loop, just resolved together instead of one at a time. `spokenText` is the
// communicator-reworded phrasing (agent.js's resolveAskUser, via communicator.js's
// rewordForSpeech) — what actually gets spoken; a client speaks this instead of building its own
// phrasing from `questions` directly, so the minion's raw wording never reaches the person. Falls
// back to `questions` client-side if a reword ever failed or a client hasn't adopted this yet.
export async function askQuestions(userId, questions, taskId, spokenText) {
  const { answers } = await request(userId, "ask_questions", { questions, spokenText }, taskId);
  return answers; // string[], one per question, same order
}

// `spokenText` — same reword-before-it-reaches-the-person deal as askQuestions above, built from
// `summary` by resolveRequestConfirmation (agent.js).
export async function confirmAction(userId, summary, taskId, spokenText) {
  const { value } = await request(userId, "confirm_action", { summary, spokenText }, taskId);
  return value === true;
}

// --- phone.js's passphrase gate — structurally a secret prompt, not a wallet browse/pick step,
// so it gets its own type even though it renders as a simple secure field. ---

export async function unlockPhone(userId, reason) {
  const { value } = await request(userId, "unlock_phone", { reason });
  return value;
}

// No args -> close every connection (process shutdown); pass a userId to close just theirs.
export function closeBridge(userId) {
  for (const [id, waiting] of pending) {
    if (userId && waiting.userId !== userId) continue;
    waiting.reject(new Error("Bridge closed"));
    pending.delete(id);
  }
}

// Called by server.js's kill_task tool (the communicator's, not the sub-agent's — see agent.js's
// system prompt) — rejects only the ONE pending request belonging to this exact taskId, so ending
// one task can never accidentally cancel a different concurrently-running task's own pending
// ask_user/confirm_action. A no-op if that task isn't actually blocked on anything right now
// (already running its next turn, or already finished) — agent.js's tool-dispatch catch only
// treats this as a real cancellation when the task's own `killed` flag (tasks.js) is set, so a
// harmless no-op here never gets mistaken for one.
export function cancelTask(userId, taskId, reason) {
  for (const [id, waiting] of pending) {
    if (waiting.userId !== userId || waiting.taskId !== taskId) continue;
    pending.delete(id);
    waiting.reject(new Error(reason || "Task ended."));
  }
}
