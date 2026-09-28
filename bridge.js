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
import { WebSocket } from "ws";

const sockets = new Map(); // userId -> ws
const pending = new Map(); // id -> { resolve, reject, type, userId, taskId }

// Single outbound queue per user for everything that isn't a request()/reply round trip (those
// already survive a reconnect structurally — see request()'s own comment). Replaces what used to
// be TWO separate, near-identical queue-and-flush-on-reconnect mechanisms — this file's own
// pendingNotifies (proactive main_reply pushes) and server.js's own pendingReplies (reactive
// user_message replies) — that duplicated the same logic in two files for no real reason.
// Confirmed directly as a real, reproducible loss before either existed: a reply generated in the
// ~3s window between a disconnect and reconnect used to just vanish (a plain fire-and-forget send
// with no fallback), and worse, mainAgentTurn had already folded the reply into its own history —
// so the model believed it had told them, permanently, even though nothing ever reached the phone.
//
// `key`, when given to sendToUser below, makes an entry a LATEST-STATE slot instead of a plain
// event: pushing a new message for the same key overwrites whatever was still queued for it,
// rather than appending. That's what browser_view/task_working need — only the CURRENT state of a
// thread's card matters; a stale "paused" replayed after it's since moved to "running" (or a
// stale "open" replayed after the thread's long since closed) would be actively wrong, which is
// exactly why the old notify()/notifyOrQueue split existed in the first place (see git history) —
// this keeps that same judgment, just as one mechanism instead of an opt-in/opt-out pair. A reply
// or a proactive push has no such key: every one of those matters and order matters, so they
// always append.
const outbound = new Map(); // userId -> Array<{ key?: string, message: object }>

// Shared by sendToUser and request() below — a live-looking `ws` that's actually gone dead
// underneath (see sendToUser's own comment on readyState) must never be trusted just because
// send() didn't throw; queue instead so setSocket's flush on the real reconnect delivers it.
function enqueue(userId, message, key) {
  if (!outbound.has(userId)) outbound.set(userId, []);
  const list = outbound.get(userId);
  if (key) {
    const idx = list.findIndex((e) => e.key === key);
    if (idx !== -1) { list[idx] = { key, message }; return; }
  }
  list.push({ key, message });
}

export function setSocket(userId, ws) {
  sockets.set(userId, ws);
  const queued = outbound.get(userId);
  if (queued?.length) {
    for (const { message } of queued) {
      try { ws.send(JSON.stringify(message)); } catch {}
    }
    outbound.delete(userId);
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

// The one send path for everything that isn't a request()/reply round trip — replaces the old
// notify()/notifyOrQueue() pair. Always tries the live socket first; if that fails or nobody's
// connected, queues into `outbound` (see its own comment above) instead of silently dropping.
//
// Pass `key` for a status that only ever has ONE current value per something (browser_view,
// task_working — both keyed by taskId): a later call for the same key overwrites the queued one,
// so a client that reconnects gets the truth as of right now, never a stale replay. Omit `key` for
// a genuine one-off event where every message matters and order matters (a reply, a proactive
// push, a reaction) — those always append and all get delivered, in order, on reconnect.
export function sendToUser(userId, type, payload = {}, { key } = {}) {
  const message = { type, ...payload };
  const ws = getSocket(userId);
  // readyState, not just truthiness — confirmed live as a real, reproducible loss: a socket that's
  // gone dead underneath (a USB/adb-reverse blip, a network drop) can sit in the map still "open"
  // by object identity for seconds before its own "close" event fires. ws.send() on a socket like
  // that doesn't throw — it just accepts the bytes into nothing — so the old truthy-only check
  // skipped the queue below and the message vanished for good, even though the client reconnected
  // moments later with nothing to flush. Mirrors the exact fix already shipped client-side
  // (ui/text/app.js's sendOrQueue, commit 764f2eb) for the opposite direction of the same bug.
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(message));
      return;
    } catch {
      // fall through to queuing below — the send itself failed, so treat it the same as no socket
    }
  }
  enqueue(userId, message, key);
}

// Live browser-view push — the client renders these as a card with an embedded stream so someone
// testing on their phone can watch what a thread's browser is actually doing behind the scenes.
// Keyed by taskId (sendToUser's `key`) so a missed "open" isn't just lost the way it used to be —
// confirmed directly as a real, reproducible bug: a thread's very first browser_view landed while
// the client's socket happened to be down (reconnecting), and since it was plain fire-and-forget,
// that card simply never appeared, even after the client reconnected moments later. Keying by
// taskId means whatever's queued for this thread when it reconnects is always this card's CURRENT
// state, not a stale one — `state`: "open" (carries `liveUrl`), "paused" (thread parked — browser
// idle, not closed), "running" (resumed), "closed" (torn down, card blanks). The Browser Use
// liveUrl embeds the per-session subdomain, which IS the session credential — same trust boundary
// as everything else on this authenticated socket, but like cdpUrl it must never be logged.
export function browserView(userId, taskId, state, extra = {}) {
  sendToUser(userId, "browser_view", { taskId, state, ...extra }, { key: `browser_view:${taskId}` });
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
  const id = randomUUID();
  const message = { id, type, payload, taskId };
  return new Promise((resolve, reject) => {
    // Parked before the send is even attempted — a socket-connected/queued distinction only
    // matters for how the bytes go out, never for whether this promise is listening for the
    // reply. Same readyState guard as sendToUser (see its comment): no live socket right now, or
    // the one in the map is a dead-but-not-yet-closed zombie, both fall through to the same
    // queue setSocket flushes on the real reconnect — a task waiting on a wallet/login gate just
    // waits, exactly as it already does while a connected client hasn't answered yet, instead of
    // erroring out just because the app happened to be mid-reconnect at this exact instant.
    pending.set(id, { resolve, reject, type, userId, taskId });
    const ws = sockets.get(userId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(message));
        return;
      } catch {
        // fall through to queuing below
      }
    }
    enqueue(userId, message);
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
  return request(userId, "wallet_collect_identity", { label, identityFields, secretFields, previousValues }, taskId);
  // -> { cancelled: true } | { values: {...} } — same shape pickCard already returns whole,
  // rather than unwrapping to just `.values` here and losing a cancel on the way past.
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
