// Replaces prompts.js. prompts.js was terminal scaffolding to get agent.js/wallet.js working
// fast (readline) — this is the real thing it was always standing in for: every
// human-in-the-loop gate (ask_user_login, load_saved_card, ask_user, request_confirmation, plus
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

// Queued `notifyOrQueue` payloads that missed a live socket — see notifyOrQueue's own comment for
// why this exists and why it's opt-in per call site rather than built into every notify().
const pendingNotifies = new Map(); // userId -> array of already-JSON.stringify-able payloads

export function setSocket(userId, ws) {
  sockets.set(userId, ws);
  // Flush anything a proactive push (maybeSurfaceNow, a heartbeat firing) queued while nobody was
  // connected — confirmed directly as a real, reproducible loss: a reply generated in the ~3s
  // window between a disconnect and this reconnect used to just vanish (notify() is fire-and-
  // forget), and worse, mainAgentTurn had already spliced the underlying pending item out and
  // folded the reply into its own history — so the model believed it had told them, permanently,
  // even though nothing ever reached the phone. Independent of server.js's own pendingReplies
  // (that one covers reactive user_message replies, this one covers proactive pushes) — two
  // separate queues, same reconnect moment, no reason to unify them.
  const queued = pendingNotifies.get(userId);
  if (queued?.length) {
    for (const payload of queued) {
      try { ws.send(JSON.stringify(payload)); } catch {}
    }
    pendingNotifies.delete(userId);
  }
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

// One-way, no reply expected — for status pushes mid-task that aren't a request/response round
// trip (see `request()` below for those). Currently just `task_working` (agent.js's runTask, the
// first time a turn actually calls a real browser tool) — lets a client tell "this turn is just
// talking" apart from "this turn is now doing real browser work" without waiting for the whole
// task to finish to find out. Silently a no-op if nobody's connected right now; this is a status
// hint, not something worth failing a task over.
export function notify(userId, type, payload = {}) {
  try {
    getSocket(userId)?.send(JSON.stringify({ type, ...payload }));
  } catch {}
}

// Same as notify(), except a payload that misses a live socket is queued and flushed the instant
// this user's next connection sets up (see setSocket above), instead of silently vanishing.
// Deliberately NOT what plain notify() does by default — task_working/browser_view/react are all
// transient status pushes where a stale one re-delivered after reconnect would be actively wrong
// (a "paused" card flip for a browser that's long since moved on). Use this only for something
// that's genuinely content, not a status — right now that's just agent.js's proactive main_reply
// pushes (maybeSurfaceNow, a heartbeat firing), where losing the message is a real, silent loss
// (confirmed directly: a reply generated ~3s after a disconnect vanished, but the model's own
// history had already recorded itself as having said it).
export function notifyOrQueue(userId, type, payload = {}) {
  const ws = getSocket(userId);
  const message = { type, ...payload };
  if (ws) {
    try {
      ws.send(JSON.stringify(message));
      return;
    } catch {
      // fall through to queuing below — the send itself failed, so treat it the same as no socket
    }
  }
  if (!pendingNotifies.has(userId)) pendingNotifies.set(userId, []);
  pendingNotifies.get(userId).push(message);
}

// Live browser-view push — the client renders these as a card with an embedded stream so someone
// testing on their phone can watch what a thread's browser is actually doing behind the scenes.
// Keyed by taskId so the client updates the right card. `state`: "open" (carries `liveUrl`),
// "paused" (thread parked — browser idle, not closed), "running" (resumed), "closed" (torn down,
// card blanks). The Browser Use liveUrl embeds the per-session subdomain, which IS the session
// credential — same trust boundary as everything else on this authenticated socket, but like
// cdpUrl it must never be logged.
export function browserView(userId, taskId, state, extra = {}) {
  notify(userId, "browser_view", { taskId, state, ...extra });
}


// Every UI round trip funnels through here: push { id, type, payload } down this user's socket,
// park a resolver keyed by id, return the promise. No timeout — these all gate a real user action
// (tap, dictate, type), which has no natural deadline; a task that's actually waiting on one of
// these just... waits, same as the CLI did sitting at a readline prompt. Browserbase's own session
// timeout (see tools.js) is the worst-case backstop against a task's browser session sitting open
// forever with nobody ever coming back to it. `taskId` (optional — wallet/phone gates don't pass
// one) is stored purely so cancelTask() below can reject exactly ONE task's pending request
// without touching any other concurrently-running task's — see server.js's kill_thread tool.
function request(userId, type, payload, taskId) {
  const ws = sockets.get(userId);
  if (!ws) return Promise.reject(new Error("No app connected for this user — nothing can answer this prompt right now."));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, type, userId, taskId });
    try {
      ws.send(JSON.stringify({ id, type, payload, taskId }));
    } catch (e) {
      pending.delete(id);
      reject(e);
    }
  });
}

// --- wallet sheet: ask_user_login's one step (see agent.js's resolveAskUserLogin) ---
//
// `confirmDefaultLogin`/`pickLogin` (the site-default confirm and existing-identity picker
// steps) used to live here too — removed along with the `load_login` tool itself: both were
// phone-sheet tap flows, and there's no path back to a saved identity right now for either to
// operate on (see agent.js's note above resolveAskUserLogin). Rebuild voice-first, not as these
// same two functions, when that reuse path comes back.

// Fired from ask_user_login (agent.js, behind the same wallet_pending gate as pickCard below —
// see waitForWalletGate), once an actual secret-shaped field is visible mid-sign-in — not
// immediately when the sub-agent first notices a sign-in page, since there's no fixed field
// list to ask for up front. `identityFields` carries the identifier field NAME only when it
// hasn't been collected yet (the sheet asks for it); when the sub-agent already asked the human
// for it and typed it onto the real page itself, `identityFields` is empty and the sheet only
// asks for `secretFields` — the identifier is folded into the saved identity either way, just
// not re-shown to the human when it's already known. `previousValues` is set when the model
// passed `last: true` (a retry) — the sheet pre-fills the form with what was just typed so a
// typo is a one-field fix, not a restart. No `error` prop — a failure has no dedicated tool call
// at all any more (see agent.js's resolveAddToWallet), the reason is just spoken by the main
// agent as whatever `context` the model's next ask_user_login call supplied, not shown here.
export async function collectIdentity(userId, { label, identityFields, secretFields, previousValues }, taskId) {
  const { values } = await request(userId, "wallet_collect_identity", { label, identityFields, secretFields, previousValues }, taskId);
  return values;
}

// --- wallet sheet: load_saved_card's two steps (see agent.js's resolveLoadSavedCard) ---

// No `cards` payload anymore — the phone is the only place cards actually live now (see
// CardVaultPlugin.kt), so it reads its own list rather than being handed one. A pick now also
// carries the real decrypted card directly: CardVaultPlugin's useCard does the biometric-gated
// decrypt as part of the SAME native tap, so there's no separate server-side decrypt round trip
// left to make (the old getCard/phoneUnlockAesKey step this replaced).
export async function pickCard(userId, taskId) {
  return request(userId, "wallet_pick_card", {}, taskId);
  // -> { cancelled: true } | { pick: <label>, brand, last4, card: {...} } | { addNew: true }
}

// The sheet validates client-side (Luhn/expiry/CVV/zip — same rules as wallet.js's own
// validateExpiry/validateCvv/validateZip/luhnCheck, mirrored in ui so it can retry inline
// without a round trip per keystroke) and only resolves once a fully valid card comes back.
// No pre-fill/`error` on a retry — unlike the login side, a card retry (agent.js's
// pickOrAddCard, called fresh via load_saved_card again) just starts blank, by request; simpler
// than carrying the same `last`-style pre-fill machinery for cards too. Can also resolve
// `{ cancelled: true }` — a "back" out of the form to the card list, for when the card that was
// just entered (or just failed) isn't the one to keep fighting with; agent.js's pickOrAddCard
// loops back to pickCard on that outcome rather than being stuck on this form.
export async function collectCard(userId, taskId) {
  const result = await request(userId, "wallet_collect_card", {}, taskId);
  return result.cancelled ? { cancelled: true } : { label: result.label, card: result.card };
}

// ask_user/request_confirmation used to round-trip straight through here (askQuestions/
// confirmAction, a bridge-pushed question the client answered directly) — removed. They now go
// through agent.js's own voice queue (waitForVoiceResolution/deliverToTask): the main agent
// decides when to surface them and resolves them by reasoning over the whole conversation, not a
// rigid per-request answer round trip. See project.md.

// Fired once — from agent.js's add_to_wallet({ kind: "card" }) — to
// actually persist a freshly-collected card on-device now that it's confirmed to have worked
// (see CardVaultPlugin.kt/handleSaveCard's own comments for why this doesn't happen at collection
// time). Deliberately timed out rather than left to `request()`'s normal no-timeout wait: every
// other wallet round trip gates something the task is genuinely stuck on, so waiting forever for a
// real human action is correct — this one is pure bookkeeping after the money already moved, and
// BroBackgroundService.kt's handleWalletMessage delivers it best-effort, silently, with no
// cache-and-notify fallback if the WebView isn't alive right now. Timing out just means "didn't
// get saved for next time," never a failed transaction — so a task calling this should treat a
// timeout the same as success and move on, not retry or surface it as an error.
const SAVE_CARD_TIMEOUT_MS = 8_000;
export async function saveCardOnDevice(userId, { label, card }, taskId) {
  const result = await Promise.race([
    request(userId, "wallet_save_card", { label, card }, taskId),
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), SAVE_CARD_TIMEOUT_MS)),
  ]);
  return result;
}

// No args -> close every connection (process shutdown); pass a userId to close just theirs.
export function closeBridge(userId) {
  for (const [id, waiting] of pending) {
    if (userId && waiting.userId !== userId) continue;
    waiting.reject(new Error("Bridge closed"));
    pending.delete(id);
  }
}

// Not currently called by anything — the tool that used to call this (communicator.js's kill_thread)
// is gone along with the rest of that system (see project.md; agent.js's runTask is a plain
// single-task-flow now, no registry, no mid-task interrupt mechanism). Left in place since the
// shape is still right for a future real cancel: rejects only the ONE pending request belonging
// to this exact taskId, so ending one task couldn't accidentally cancel a different
// concurrently-running task's own pending ask_user/confirm_action. A no-op if that task isn't
// actually blocked on anything right now (already running its next turn, or already finished).
export function cancelTask(userId, taskId, reason) {
  for (const [id, waiting] of pending) {
    if (waiting.userId !== userId || waiting.taskId !== taskId) continue;
    pending.delete(id);
    waiting.reject(new Error(reason || "Task ended."));
  }
}
