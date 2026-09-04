// Continuous voice conversation: press "Start conversation" once, then just talk. Each time you
// stop talking, Deepgram's own speech_final (server.js's /stt asks for endpointing=500 — see
// server.js's comment on that) tells us the turn MIGHT be over, we speculatively kick off a
// checkpoint right then — but the mic stays open. If more speech shows up before it's dispatched,
// the newer checkpoint supersedes it and the words fold onto the growing sentence instead. No
// push-to-talk — just notice when the person stops talking, and respond back.
//
// Every committed utterance goes to the main agent (sendToMainAgent, "user_message" over /bridge)
// — it's the one that reasons over the whole conversation and decides everything: just reply,
// start a background task (run_thread), or resolve/redirect one already running (tell_thread). There's
// no more client-side judgment of "is this even for me" against one fixed pending-question string
// — that folds into the same server-side call now (directednessCheckNeeded), and a NOT_FOR_ME
// reply just means stay silent. A task's own questions and results arrive independently
// (handleBridgeMessage's "main_reply", proactive: true) whenever the main agent decides to surface
// them — see agent.js/project.md for the full reasoning. Wake word (see the on-device pipeline
// further down) and this same core loop are what open every turn; nothing about the turn-taking
// mechanics below changed for any of this.
// Deliberately using speech_final directly rather than the separate UtteranceEnd message (an
// earlier version of this file used UtteranceEnd, same choice ui/wakeword-test's checkPause makes)
// — trying the simpler, lower-latency signal on purpose. speech_final can fire on a quick
// word-boundary pause or background noise, not just genuine end-of-thought; the speculative-commit
// scheme above is what makes that an invisible extra /chat-test call instead of a real interruption.
//
// One mic stream is opened once at conversation start and reused for every turn (avoids
// re-prompting for permission and avoids getUserMedia's own startup latency on every turn); a
// fresh MediaRecorder + STT websocket is created per turn, same as ui/chat-test's proven
// stop-then-flush sequence (the final MediaRecorder chunk arrives asynchronously after .stop(),
// and Deepgram needs a moment after that to finalize its own last message — closing early drops
// the tail end of what was just said, a real bug ui/chat-test already hit and fixed once).

const apiBaseEl = document.getElementById("apiBase");
const toggleBtn = document.getElementById("toggleBtn");
const resetBtn = document.getElementById("resetBtn");
const statusEl = document.getElementById("status");
const turnsEl = document.getElementById("turns");
const logEl = document.getElementById("log");
const walletStubEl = document.getElementById("walletStub");
const walletStubPayloadEl = document.getElementById("walletStubPayload");
const walletStubCancelBtn = document.getElementById("walletStubCancel");

// `state` drives #status's color/animation (see index.html's CSS) — per request, "a task is
// running" vs "back to listening" need to be visually unmistakable, not just different wording.
// One state per call site below; "working" (a real task dispatched, nothing is being listened to
// right now) is deliberately the loudest — solid orange, pulsing — since that's the one state
// where staying silent/off-mic is correct and you need to be able to tell that's what's happening
// at a glance, not accidentally think it's just stuck.
function setStatus(text, state = "idle") {
  statusEl.textContent = text;
  statusEl.dataset.state = state;
}

function log(msg) {
  // Timestamped (ms precision) — this is the debug trail for exactly when things happen
  // (audio.play() calls, fold-in discards, etc.), so precision matters more than tidiness here.
  const ts = new Date().toISOString().slice(11, 23);
  const line = `[${ts}] ${msg}`;
  console.log(line);
  if (logEl) {
    logEl.textContent += line + "\n";
    logEl.scrollTop = logEl.scrollHeight;
  }
  // Also forwarded to server.js's /log (same mechanism ui/wakeword-test/main.js's log() uses) so
  // every line lands in diag.log, readable directly without needing terminal or browser-devtools
  // access to this tab. Fire-and-forget, never throws; silently skipped before apiBase is set
  // (module load, or anything logged before "Start conversation"/"Arm wake word" is first clicked).
  if (apiBase) {
    fetch(`${apiBase}/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: line }),
    }).catch(() => {});
  }
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function addTurn(role, text) {
  const div = document.createElement("div");
  div.className = `turn ${role}`;
  div.innerHTML = `<div class="label">${role}</div><div>${escapeHtml(text)}</div>`;
  turnsEl.appendChild(div);
  turnsEl.scrollTop = turnsEl.scrollHeight;
}

// Fades a checkpoint's bubble AND labels why it was thrown away — per request, these are genuinely
// different situations and looked identical before (both just "faded"): "not-for-me" means the
// model heard it fine and judged it wasn't addressed to the assistant (e.g. talking to someone
// else in the room); "superseded" means you just kept talking and a later checkpoint took over —
// no judgment involved, that one's still very likely part of the same real thought.
function discardBubble(el, reason) {
  if (!el || el.querySelector(".discard-reason")) return; // already labeled — don't stack duplicate reasons if something calls this twice for the same bubble
  el.classList.add("discarded");
  const label = document.createElement("div");
  label.className = "discard-reason";
  label.textContent = reason;
  el.appendChild(label);
}

let apiBase = "";
let sessionToken = null;
let history = []; // [{role, content}, ...] — matches agent.js's plainChat

// --- Turn-taking: is a given utterance even addressed to the assistant? ---
// Real transcription only ever runs for two kinds of turn: right after the wake word fires (see
// onWakeTriggered below — always addressed to the assistant, no gating needed at all), or inside a
// short window right after the assistant's own last reply left something open (pendingQuestion),
// since there was no wake word to confirm THIS turn is addressed to it. The actual judgment call
// (is this genuinely directed at the assistant) is made server-side now, inside the same
// mainAgentTurn call that decides everything else — see sendToMainAgent's directednessCheckNeeded
// and handleBridgeMessage's NOT_FOR_ME check below. NOT_FOR_ME must match agent.js's exported
// sentinel of the same name exactly.
const ANSWER_WINDOW_MS = 20000; // how long "the assistant just asked something" stays eligible for a no-wake-word reply
const COMMAND_TIMEOUT_MS = 8000; // how long a post-wake-word turn waits for you to actually say something before giving up and re-arming the wake word
const NOT_FOR_ME = "NOT_FOR_ME";
let pendingQuestion = null; // the assistant's own last reply, IF it left something open (ends in "?", or a task's own item is still pending) — null means no open question
let pendingQuestionAt = 0; // performance.now() when pendingQuestion was set — window is measured from here

// --- Real task execution, over the same /bridge socket bridge.js/server.js already use for the
// native (iOS/Android) app — see project.md. Every judged, directed utterance goes to the main
// agent (sendToMainAgent, "user_message") — it reasons over the whole conversation and decides for
// itself: just reply, delegate to a background task (run_thread), or relay something to a task
// that's already running/waiting (tell_thread). The client never routes an answer to a specific
// task itself anymore — no more matching against one fixed "pending question" string; the SERVER
// figures out what a reply means and what it resolves. The reply always comes back as
// "main_reply" and is what actually gets spoken.
let bridgeSocket = null;

// A server-pushed message that speaks unprompted (a proactive main_reply, or a wallet_*
// announcement) held back because the user was actively mid-turn when it arrived — "we don't want
// to cut them off if they're speaking to us." Only one slot: at most one such message is ever
// waiting (task questions are already serialized server-side, one open at a time), delivered the
// instant the current turn actually ends (see armNextTurn). `userTurnActive` is true from when
// real listening starts (a wake-word command, or an answer-window turn) until it commits or gives
// up — see listenOneTurn/handleCheckpoint.
let userTurnActive = false;
// True for the entire duration audio is actually playing — set in sayAndWait, not just at commit
// time. Confirmed directly as a real bug, by request: `userTurnActive` used to be the ONLY guard
// here, and it flips false the instant a turn COMMITS (mic closes) — well before the reply
// actually finishes being spoken, which for a long reply can be many more seconds of real TTS
// playback. A second, unrelated proactive push (a different task's own checkpoint) landing in
// that gap sailed straight through the `!userTurnActive` check and started speaking immediately,
// audibly overlapping the first reply's still-playing audio. Both flags have to be clear before an
// unprompted message is allowed to speak.
let assistantSpeaking = false;
let pendingProactive = null;
const UNPROMPTED_TYPES = new Set(["wallet_pick_card", "wallet_pick_login", "wallet_collect_card", "wallet_collect_identity"]);

// A checkpoint (handleCheckpoint, below) registers its own entry here, keyed by the id it sent
// with its "user_message" — the mic stays open while this is in flight (speculative, same trick
// /chat-test's judgment call always used); `callback` IS the actual commit point for that
// checkpoint's turn, invoked only once/if its reply wins (see cancelInFlightMainAgentCall for what
// happens if a newer checkpoint supersedes it first). `bubbleEl` is that checkpoint's own frozen
// user bubble — kept here specifically so cancellation can fade it immediately (see below) rather
// than depending on `callback` ever running, which it won't if the cancel actually succeeds. A
// "main_reply"/"main_reply_error" carrying an `id` always means "reactive, tied to a specific
// checkpoint" and routes here instead of through handleBridgeMessage — one without an `id` is
// always proactive (server-initiated) and goes through the normal path below.
const pendingMainAgentCallbacks = new Map(); // id -> { bubbleEl, callback(msg) }

// Cancels whatever checkpoint is currently in flight — sent both when a NEWER checkpoint is about
// to supersede it, and when the whole turn gives up/ends. Tells the server to abort the underlying
// LLM call (see server.js/mainAgentTurn's own comment on why aborting before it returns is what
// keeps this safe — no tool call ever dispatches for a cancelled call) and drops the local entry so
// an unlikely late reply, if the abort loses that race, is silently ignored rather than acted on.
//
// Fades the bubble HERE, synchronously, rather than leaving that to `callback` — confirmed
// directly as a real bug, by request: once triggering on every is_final (not just speech_final)
// made supersession routine (a normal continued thought supersedes itself every phrase), several
// "committed"-looking, never-faded bubbles piled up for what was really one continuous thought
// with brief pauses in it. That's because `callback`'s own fade-on-supersede branch only runs if a
// reply actually arrives for a cancelled id — which it usually won't, since the whole point of
// cancelling is to abort the call before it ever returns. Fading right here, the instant a
// checkpoint is known to be superseded, doesn't depend on that.
function cancelInFlightMainAgentCall(id) {
  if (!id) return;
  const entry = pendingMainAgentCallbacks.get(id);
  pendingMainAgentCallbacks.delete(id);
  if (entry?.bubbleEl) discardBubble(entry.bubbleEl, "superseded — you kept talking");
  if (bridgeSocket?.readyState === WebSocket.OPEN) bridgeSocket.send(JSON.stringify({ type: "cancel_user_message", id }));
}

function routeBridgeMessage(msg) {
  if ((msg.type === "main_reply" || msg.type === "main_reply_error") && msg.id) {
    const entry = pendingMainAgentCallbacks.get(msg.id);
    if (entry) entry.callback(msg);
    else log(`[bridge] reply for ${msg.id} arrived after it was already cancelled/superseded — ignored`);
    return;
  }
  const isUnprompted = msg.proactive || UNPROMPTED_TYPES.has(msg.type);
  if (isUnprompted && (userTurnActive || assistantSpeaking)) {
    pendingProactive = msg;
    log(`[defer] ${userTurnActive ? "user is mid-turn" : "assistant is still speaking"} — holding ${msg.type} until it ends`);
    return;
  }
  handleBridgeMessage(msg).catch((e) => console.error(`[bridge] handling "${msg.type}" failed: ${e.stack || e}`));
}

resetBtn.addEventListener("click", () => {
  history = [];
  pendingQuestion = null;
  pendingProactive = null;
  pendingMainAgentCallbacks.clear();
  turnsEl.innerHTML = "";
  if (logEl) logEl.textContent = "";
  console.log("[reset] conversation cleared");
});

async function getDevToken() {
  const res = await fetch(`${apiBase}/auth/dev`, { method: "POST" });
  if (!res.ok) throw new Error(`/auth/dev -> ${res.status} (is ALLOW_DEV_LOGIN=1 set on that server?)`);
  const { sessionToken: token } = await res.json();
  return token;
}

// --- Real task execution over /bridge — the same WebSocket bridge.js/server.js already use for
// the native app (ui/ios's app.js). Opened once at conversation start, alongside the mic, and left
// open for the whole session — server.js re-resolves whichever connection is currently live
// (getSocket) when a task result is ready, so this doesn't need to handle reconnect-and-resume
// itself for this to work; a dropped/reopened connection just re-registers via setSocket().
function connectBridge() {
  const wsBase = apiBase.replace(/^http/, "ws");
  bridgeSocket = new WebSocket(`${wsBase}/bridge?token=${encodeURIComponent(sessionToken)}`);
  bridgeSocket.addEventListener("open", () => log("[bridge] connected"));
  bridgeSocket.addEventListener("close", () => log("[bridge] disconnected"));
  bridgeSocket.addEventListener("error", () => console.error("[bridge] socket error"));
  bridgeSocket.addEventListener("message", (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    routeBridgeMessage(msg);
  });
}

// Speaks `text` and waits for playback to finish, for lines that come from the task/bridge side
// (questions, results, wallet announcements) rather than from a checkpoint's own /chat-test reply
// — reuses the same speak() the checkpoint-commit path uses, just with no supersede/abort signal
// (nothing here ever gets raced against a newer checkpoint the way a spoken chat reply can) and an
// onReadyToPlay that always says yes immediately.
async function sayAndWait(text) {
  // The actual reply text, not just a length — diag.log's /tts dispatch line only ever logged
  // textLen, never the content itself, which made a real bug report ("did it really say X") on
  // this exact turn-taking logic impossible to confirm from the log alone. This is the one place
  // every spoken reply passes through, reactive or proactive, so logging it here covers all of them.
  log(`[assistant] "${text}"`);
  addTurn("assistant", text);
  history.push({ role: "assistant", content: text });
  // Set for the FULL duration of playback, not just up to commit — see assistantSpeaking's own
  // comment for the real bug this fixes (a second, unrelated proactive push audibly overlapping
  // this reply's still-playing audio). try/finally so a TTS failure still clears it.
  assistantSpeaking = true;
  try {
    await speak(text, undefined, () => true, () => setStatus("🔊 speaking…", "speaking"));
  } catch (e) {
    console.error(`[bridge] TTS failed for "${text}": ${e}`);
  } finally {
    assistantSpeaking = false;
  }
}

// Sends a judged utterance to the main agent (mainAgentTurn, agent.js) — it reasons over the whole
// conversation and decides for itself: just reply, delegate to a new background task (run_thread),
// or relay something to a task already running (tell_thread). The reply always comes back as
// "main_reply", generally fast (it never blocks on a spawned task), so status starts at
// "thinking…" here the same as plain conversation always felt, not the louder "working" state —
// that's reserved for server.js's task_working ping. `history` is this file's own `{role,
// content}` array (matches plainChat's shape), snapshotted here as-is — NOT pushed onto until this
// exact call actually commits (see handleCheckpoint's callback). Confirmed directly as a real bug,
// by request: pushing here unconditionally meant every superseded speculative call (one per
// speech_final of a single still-forming thought — routine under this design, not an edge case)
// left its own stale, truncated duplicate behind in `history` forever, since cancelling the network
// call never undid the push. A single multi-clause utterance could leave four or five
// near-identical fragments stacked back to back with no assistant reply between them — exactly the
// kind of malformed context that can make a model lose track of what it's actually being asked.
// `directednessCheckNeeded` — true only for an answer-window turn with no fresh wake word (a
// wake-word command is already unambiguous) — tells the main agent it's allowed to judge this as
// not-for-it and reply with NOT_FOR_ME rather than always answering. `id` is the checkpoint's own
// generated id (see handleCheckpoint) — echoed back on the reply so routeBridgeMessage knows which
// pending callback to invoke, and passed to cancelInFlightMainAgentCall if a newer checkpoint
// supersedes this one before it replies.
function sendToMainAgent(text, directednessCheckNeeded, id) {
  log(`[bridge] sending to main agent (${id}): "${text}"`);
  const historySnapshot = history.slice();
  setStatus("thinking…", "thinking");
  bridgeSocket.send(JSON.stringify({ type: "user_message", id, text, history: historySnapshot, directednessCheckNeeded }));
}

function resolveBridgeRequest(id, payload) {
  log(`[bridge] resolving ${id} with ${JSON.stringify(payload)}`);
  bridgeSocket.send(JSON.stringify({ id, payload }));
  setStatus("thinking…", "thinking");
}

// Fixed phrasing per request ("one task at a time" — no need for anything fancier yet). The real
// picker sheet already exists in ui/ios's app.js and is out of scope for this pass (see
// project.md) — web gets a stub (#walletStub) instead, a manual "Cancel" to resolve it while
// testing locally, since the actual pick has to stay a real on-device tap either way (that's the
// whole reason it's off the voice path at all: the sensitive value only ever decrypts on a tap).
const WALLET_ANNOUNCEMENTS = {
  wallet_pick_card: "Hey, check your app and pick a card.",
  wallet_pick_login: "Hey, check your app and pick a login.",
  wallet_collect_card: "Hey, check your app to add a new card.",
  wallet_collect_identity: "Hey, check your app to add a new login.",
};

// The actual handling of a main agent reply — factored out so both paths that can receive one
// share it: a proactive, unprompted push (handleBridgeMessage below — a task's question/result or
// a 5-min idle reminder, see agent.js) and a REACTIVE reply to something just said, which now
// arrives asynchronously via pendingMainAgentCallbacks (see handleCheckpoint) rather than through
// this function directly, since committing the turn (stopping the mic) has to happen first and is
// specific to that one checkpoint's own closure.
async function handleMainReplyMessage(msg) {
  if (msg.type === "main_reply_error") {
    await sayAndWait(`Something went wrong: ${msg.error}`);
    // Same "stay listening after ANY reply" rule as a normal one below — an error is still a
    // finished exchange, no reason to require the wake word again right after it.
    pendingQuestion = msg.error || "…";
    pendingQuestionAt = performance.now();
    armNextTurn();
    return;
  }
  if (msg.reply?.trim() === NOT_FOR_ME) {
    // Not directed at the assistant — stay silent, leave pendingQuestion/pendingQuestionAt exactly
    // as they were so a real answer arriving in a later checkpoint (still inside the original
    // window) gets a fair shot.
    log(`[turntaking] main agent judged this wasn't directed at it — staying silent`);
    armNextTurn();
    return;
  }
  // A genuinely EMPTY reply (msg.reply === "") is a deliberate "nothing to say" from the main
  // agent — see agent.js's own silence-placeholder handling, which now lets it correctly say
  // nothing when nothing's actually pending, rather than always filling proactive silence with
  // something. Confirmed directly as a real bug, by request: `|| "…"` below used to treat that
  // the same as a genuinely MISSING reply (null/undefined — a broken response), so intentional
  // silence still got spoken as a literal "…" through sayAndWait, producing an audible blip for
  // what was supposed to be true silence. Only a truly missing reply falls back to "…" now.
  if (msg.reply === "") {
    armNextTurn();
    return;
  }
  await sayAndWait(msg.reply ?? "…");
  // Stay listening for ANSWER_WINDOW_MS after ANY reply now — not just ones that happen to end in
  // "?" or leave a task item open (openItemPending). A natural back-and-forth doesn't require
  // literally being asked something to keep going; per request, always give a real window to
  // reply without needing the wake word again. `pendingQuestionAt` is set right here, after
  // sayAndWait's own `await` — i.e. once playback has actually finished, not from whenever the
  // reply text arrived or started playing (sayAndWait already blocks on full TTS playback).
  pendingQuestion = msg.reply ?? "…";
  pendingQuestionAt = performance.now();
  log(`[turntaking] answer window opened for ${ANSWER_WINDOW_MS / 1000}s — playback finished, now listening without needing the wake word`);
  armNextTurn();
}

async function handleBridgeMessage(msg) {
  // Pushed once by a task's own runTask the first time it actually calls a real browser tool —
  // purely informational, never held back: it doesn't speak or open a turn, so there's nothing to
  // defer even while the user's mid-conversation about something else.
  if (msg.type === "task_working") {
    setStatus("🟠 a task is working in the background…", "working");
    return;
  }

  // Only ever a PROACTIVE main_reply/main_reply_error reaches here (no `id`) — a reactive one
  // (answering something just said) is intercepted in routeBridgeMessage and handled by the
  // checkpoint's own callback instead, since committing the turn has to happen first. See
  // handleCheckpoint/pendingMainAgentCallbacks.
  if (msg.type === "main_reply" || msg.type === "main_reply_error") {
    await handleMainReplyMessage(msg);
    return;
  }

  if (msg.type in WALLET_ANNOUNCEMENTS) {
    await sayAndWait(WALLET_ANNOUNCEMENTS[msg.type]);
    walletStubPayloadEl.textContent = JSON.stringify(msg, null, 2);
    walletStubEl.classList.add("visible");
    walletStubCancelBtn.onclick = () => {
      walletStubEl.classList.remove("visible");
      resolveBridgeRequest(msg.id, { cancelled: true });
    };
    // Deliberately NOT opening an answer-window turn — resolving this one happens via the app/stub
    // tap, not speech (see WALLET_ANNOUNCEMENTS' own comment for why).
    armNextTurn();
    return;
  }

  log(`[bridge] unhandled message type: ${msg.type}`);
}

// --- Conversation loop state ---
let live = false; // true from "Start conversation" until "Stop conversation"
let micStream = null;

// Per-turn state, reset at the start of every listenOneTurn() call.
let sttSocket = null;
let mediaRecorder = null;
let transcript = "";
let turnEnding = false; // guards against UtteranceEnd firing twice for the same turn
let unexpectedCloseStreak = 0; // consecutive no-audio-ever-arrived closes — caps the auto-reconnect
// below so a genuinely broken connection (bad key, network down) fails loud after a few tries
// instead of spinning silently forever. Reset to 0 the moment any real audio actually gets through.
let turnGen = 0; // bumped by every listenOneTurn() call — lets a turn's own "close" handler tell
// whether it's still the current turn or has already been superseded by a newer one, so a stale
// close event can't trigger a second, redundant reconnect on top of one that's already happening.

// --- Latency instrumentation ---
// turnStartAt: wall-clock time (performance.now()) mediaRecorder.start() was called — audio starts
// flowing to Deepgram essentially immediately after this, so it's the zero point for translating
// Deepgram's own audio-relative word timestamps (seconds since ITS stream start) into wall time.
// lastWordEndSec: the `end` timestamp (seconds) of the last word Deepgram has transcribed so far
// this turn, updated on every Results message (both interim and final carry word timestamps) so
// whichever one is freshest when UtteranceEnd fires is used — UtteranceEnd's own `last_word_end`
// field is preferred when present since it's Deepgram's own authoritative value for exactly this.
let turnStartAt = 0;
let lastWordEndSec = 0;

toggleBtn.addEventListener("click", () => {
  if (live) stopConversation();
  else startConversation().catch((e) => {
    console.error(e);
    setStatus(`error: ${e.message}`, "error");
    live = false;
    toggleBtn.textContent = "Start conversation";
    toggleBtn.classList.remove("live");
  });
});

async function startConversation() {
  if (!apiBase) {
    apiBase = apiBaseEl.value.trim().replace(/\/$/, "");
    apiBaseEl.disabled = true;
    sessionToken = await getDevToken();
  }
  micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  connectBridge();

  live = true;
  toggleBtn.textContent = "Stop conversation";
  toggleBtn.classList.add("live");
  listenOneTurn();
}

function stopConversation() {
  live = false;
  pendingQuestion = null;
  pendingProactive = null;
  pendingMainAgentCallbacks.clear();
  userTurnActive = false;
  assistantSpeaking = false;
  turnGen++; // any in-flight turn's handlers are now stale — live:false already stops reconnect, this just makes it explicit
  toggleBtn.textContent = "Start conversation";
  toggleBtn.classList.remove("live");
  setStatus("stopped", "idle");
  if (bridgeSocket?.readyState === WebSocket.OPEN) bridgeSocket.close();
  bridgeSocket = null;
  if (sttSocket?.readyState === WebSocket.OPEN) sttSocket.close();
  if (mediaRecorder?.state === "recording") mediaRecorder.stop();
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null;
}

// Opens one turn's STT connection and streams the (already-open) mic into it until UtteranceEnd
// fires with something actually said. Mirrors ui/chat-test's startRecording/stopRecording, just
// triggered by Deepgram's own silence detection instead of a second button press.
//
// IMPORTANT: `socket`/`recorder` below are LOCAL to this one call — every handler in this function
// (including handleCheckpoint) closes over these local bindings, never the shared `sttSocket`/
// `mediaRecorder` globals (those two still get updated, but only so stopConversation() has
// something to reach for from outside; nothing in here reads them back). This was a real, confirmed
// bug: with handlers reading the shared globals instead, a reconnect (see the "close" listener
// below) reassigns those globals to the NEW turn's socket/recorder while the OLD recorder is still
// mid-teardown — MediaRecorder.stop() doesn't fire its final 'dataavailable' synchronously, so that
// last, stale chunk lands after the reassignment and gets checked against (and sent into) the NEW
// socket instead of the dead one, corrupting the very start of the new turn's audio. Confirmed
// directly against server.js's logs: sockets closing with code 1005 and zero Results messages ever
// received, and one turn that captured a single stray word ("So") then died with no UtteranceEnd —
// both are this bug, not Deepgram's own idle-close (which has its own distinct signature, a
// Metadata frame with duration:0 immediately followed by a clean code:1000 close).
function listenOneTurn() {
  const myGen = ++turnGen; // this turn's identity — see the "close" handler below for why
  transcript = "";
  turnEnding = false;
  lastWordEndSec = 0;
  userTurnActive = true; // real listening is starting — a proactive server push arriving now defers until this turn ends (see routeBridgeMessage); cleared the moment this turn actually commits or gives up

  // Captured ONCE, right now, rather than read live off the `pendingQuestion` global throughout
  // this turn: this is what tells handleCheckpoint's gate below whether this turn was opened as an
  // explicit wake-word command (pendingQuestion already cleared to null by the wake-trigger handler
  // in processWakeWordChunk before calling here — always addressed to the assistant, no gating
  // needed) or as an answer-window follow-up (pendingQuestion still set to the question just asked
  // — needs the NOT_FOR_ME check).
  const answerWindowQuestion = pendingQuestion;
  const timeoutMs = answerWindowQuestion
    ? Math.max(1000, ANSWER_WINDOW_MS - (performance.now() - pendingQuestionAt))
    : COMMAND_TIMEOUT_MS;
  setStatus(answerWindowQuestion ? "🎤 listening for an answer…" : "🎤 listening…", "listening");

  const wsBase = apiBase.replace(/^http/, "ws");
  const socket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}`);
  sttSocket = socket; // for stopConversation()'s external shutdown only — never read back in here

  let recorder = null;
  let checkpointGen = 0; // bumped on every speech_final within this one turn — see handleCheckpoint
  let inFlightMessageId = null; // id of the checkpoint currently awaiting a main-agent reply — see cancelInFlightMainAgentCall
  let lastCheckpointedText = ""; // guards against a spurious duplicate speech_final — see handleCheckpoint

  // Gives up and drops back to on-device wake-word listening if nothing NEW gets said within `ms`
  // — rearmable, not just a one-shot at turn start, specifically so a NOT_FOR_ME discard (see
  // handleCheckpoint's answer-window gate) can re-arm it for whatever's left of the answer window
  // instead of leaving the turn to hang forever. Confirmed directly as a real bug, by request: a
  // NOT_FOR_ME discard already clears whatever timer got it this far (real speech DID happen, it
  // just wasn't judged as an answer) and then just `return`s — nothing was left to ever recover the
  // turn, so it sat on "thinking… (still listening)" permanently even with zero interim text ever
  // shown. `myTimerGen` pins this specific timer instance to the current checkpointGen at the
  // moment it's armed — if a real new checkpoint starts before it fires, checkpointGen moves past
  // it and it silently no-ops instead of firing a stale "give up."
  let silenceTimer = null;
  function armGiveupTimer(ms) {
    clearTimeout(silenceTimer);
    const myTimerGen = checkpointGen;
    silenceTimer = setTimeout(() => {
      if (checkpointGen !== myTimerGen || turnEnding || myGen !== turnGen) return;

      // Confirmed directly as a real bug, by request: Deepgram can finalize a real, correct
      // segment (is_final=true, e.g. "Hey. What's up?") and then never send speech_final at all —
      // background noise right after apparently breaks its own endpointing, trailing into empty
      // alt="" until this timer fires. `transcript` already has that finalized content sitting in
      // it (accumulated on every is_final, not just speech_final — see the STT message handler
      // above), even though no checkpoint ever ran for it since nothing here reacts to anything but
      // speech_final. The OLD behavior discarded that perfectly good, already-confirmed transcript
      // as if nothing had been said at all. Treat leftover content as the real checkpoint instead —
      // same commit path as a normal one, just triggered by "gave up waiting for speech_final" that
      // has something to act on, rather than by speech_final itself.
      const leftover = transcript.slice(consideredStart).trim();
      if (leftover) {
        log(`[turntaking] nothing NEW said within ${Math.round(ms / 1000)}s, but "${leftover}" was already captured — using it instead of discarding`);
        handleCheckpoint(performance.now());
        return;
      }

      log(`[turntaking] nothing new said within ${Math.round(ms / 1000)}s — giving up, back to wake-word listening`);
      discardBubble(liveUserBubbleEl, "gave up — nothing more was said"); // any partial mumble that never became a real checkpoint — thrown away too
      turnGen++; // invalidate this turn so its own "close" handler doesn't also try to reconnect it
      pendingQuestion = null;
      userTurnActive = false; // no commit happened, but the mic's about to close either way — safe for a deferred proactive message to speak now
      if (recorder?.state === "recording") recorder.stop();
      if (socket.readyState === WebSocket.OPEN) socket.close();
      armNextTurn();
    }, ms);
  }
  armGiveupTimer(timeoutMs);

  // --- Live user bubble, one per checkpoint attempt: renders directly in the turns list as you
  // talk, instead of only appearing once the turn commits. `segmentStart` is the offset into
  // `transcript` where the CURRENTLY-open bubble's text begins — it only ever advances when a
  // checkpoint actually dispatches (see handleCheckpoint), which is also the moment that bubble
  // gets frozen (stops receiving live updates, `liveUserBubbleEl` is nulled) and a fresh one starts
  // for whatever's said next. So each checkpoint ends up with its own distinct bubble showing
  // exactly the new text that attempt added — not the full cumulative text sent to the model (that
  // would just repeat everything every bubble), the delta since the last one. Per request: a
  // checkpoint that gets thrown away (superseded, or the turn gives up on silence) fades that
  // specific bubble's opacity (the `.discarded` class, see index.html) rather than just silently
  // vanishing — so what actually happened is visible, not just inferred from the log. A
  // NOT_FOR_ME judgment is no longer decided here at all (see mainAgentTurn, agent.js) — the
  // committed bubble just stays solid either way; nothing fades it after the fact right now.
  let segmentStart = 0;
  // Offset into `transcript` marking where the text actually SENT to the model starts — separate
  // from segmentStart (which is purely a bubble-display concern). Normally 0 (every checkpoint
  // sends the full growing transcript); advanced past a NOT_FOR_ME-rejected utterance's own text
  // once that server-side judgment (mainAgentTurn) comes back, so a later, actually-directed
  // checkpoint in the same open-mic turn doesn't drag the discarded content along with it — see the
  // NOT_FOR_ME branch in handleCheckpoint's callback.
  let consideredStart = 0;
  let liveUserBubbleEl = null;
  function renderUserBubble(interimText) {
    const segmentText = transcript.slice(segmentStart).trim();
    if (!segmentText && !interimText) return;
    if (!liveUserBubbleEl) {
      liveUserBubbleEl = document.createElement("div");
      liveUserBubbleEl.className = "turn user live";
      liveUserBubbleEl.innerHTML = `<div class="label">user</div><div class="text"></div>`;
      turnsEl.appendChild(liveUserBubbleEl);
    }
    let html = escapeHtml(segmentText);
    if (interimText) html += (html ? " " : "") + `<span class="interim">${escapeHtml(interimText)}</span>`;
    liveUserBubbleEl.querySelector(".text").innerHTML = html || "…";
    turnsEl.scrollTop = turnsEl.scrollHeight;
  }

  socket.addEventListener("open", () => {
    // Defensive: MediaRecorder(mimeType) throws synchronously if the browser doesn't support that
    // mimeType (e.g. Safari has no "audio/webm" at all) — inside an event-listener callback, an
    // uncaught throw here shows up only in devtools, never in our on-page log, so a turn just goes
    // silent with no audio ever sent and no visible reason why. Surfacing it in log() instead.
    try {
      if (!MediaRecorder.isTypeSupported("audio/webm")) {
        log(`[stt] WARNING: audio/webm not supported by this browser's MediaRecorder — recording will fail`);
      }
      recorder = new MediaRecorder(micStream, { mimeType: "audio/webm" });
    } catch (e) {
      log(`[stt] ERROR creating MediaRecorder: ${e.message} — nothing will be recorded this turn`);
      return;
    }
    mediaRecorder = recorder; // for stopConversation()'s external shutdown only

    let chunkCount = 0, byteCount = 0;
    recorder.addEventListener("dataavailable", (e) => {
      if (e.data.size > 0 && socket.readyState === WebSocket.OPEN) {
        socket.send(e.data);
        chunkCount++;
        byteCount += e.data.size;
        unexpectedCloseStreak = 0; // real audio is flowing — any past close streak no longer applies
      }
    });
    recorder.addEventListener("error", (e) => log(`[stt] MediaRecorder error: ${e.error?.message || e}`));
    recorder.addEventListener("stop", () => log(`[stt] recorder stopped — sent ${chunkCount} chunks, ${byteCount} bytes total this turn`));
    turnStartAt = performance.now(); // zero point for Deepgram's audio-relative word timestamps
    recorder.start(250); // see project.md/this file's history — anything shorter risks a corrupt first chunk on a freshly-granted stream
  });

  socket.addEventListener("close", (e) => {
    if (turnEnding) return; // our own handleCheckpoint already closed this socket on purpose — not a failure
    if (myGen !== turnGen) return; // a newer turn already superseded this one — this is just its own belated close event, nothing to do
    clearTimeout(silenceTimer);
    // Deepgram itself closes an idle connection if no audio ever arrives on it within its own
    // short grace window (a Metadata frame with duration:0/channels:0 immediately followed by a
    // clean code:1000 close, zero Results in between). That mostly happens right as a fresh turn
    // opens, before any actual speech has started. Recovering automatically here — just opening a
    // new turn — is the fix, not chasing the timeout itself.
    unexpectedCloseStreak++;
    if (recorder?.state === "recording") recorder.stop();
    if (unexpectedCloseStreak > 5) {
      log(`[stt] socket closed unexpectedly ${unexpectedCloseStreak}x in a row with no audio ever getting through — stopping instead of looping (check mic permission / DEEPGRAM_API_KEY)`);
      stopConversation();
      return;
    }
    log(`[stt] socket closed unexpectedly (code=${e.code}) before any pause was detected — reconnecting`);
    if (live) listenOneTurn();
  });

  socket.addEventListener("message", (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }

    if (msg.type === "error") {
      console.error(`[stt] ${msg.error}`);
      return;
    }

    const words = msg.channel?.alternatives?.[0]?.words;
    if (words?.length) lastWordEndSec = words[words.length - 1].end;

    // Diagnostics only, per request: the raw cadence of every message Deepgram actually sends, one
    // log line each, wall-clock timestamped (log() prefixes ms-precision timestamps already) —
    // silence-wait is currently a single DERIVED number (turnStartAt + lastWordEndSec vs. when
    // speech_final arrived); this shows the real messages behind it, so we can see directly whether
    // a long silence-wait is Deepgram genuinely taking a long time to decide you're done, or
    // something arriving late/out of order that the derived number would otherwise hide.
    log(`[stt][diag] type=${msg.type ?? "Results"} is_final=${msg.is_final ?? "-"} speech_final=${msg.speech_final ?? "-"} alt="${msg.channel?.alternatives?.[0]?.transcript ?? ""}"`);

    const alt = msg.channel?.alternatives?.[0]?.transcript;
    if (alt) {
      // Any real transcript chunk — finalized or still-interim — is a live sign the person is
      // still actively talking, so the giveup timer resets here too, not just inside
      // handleCheckpoint (which only ever runs on a full speech_final, i.e. a real pause).
      // Confirmed directly as a real bug, by request: without this, one continuous sentence
      // longer than the giveup window (8s for a command, e.g.) with no natural pause in it got cut
      // off mid-thought — the timer had no way to know they were still speaking through it, since
      // nothing reset it until they actually paused.
      //
      // Guarded on `!inFlightMessageId` — this is a SECOND real bug the first fix introduced,
      // confirmed directly, by request: once a checkpoint has actually been dispatched and is just
      // waiting on the main agent's reply (which can legitimately take several seconds, especially
      // under load), a late/trailing Deepgram message for content already sent (Deepgram doesn't
      // always go perfectly quiet right after speech_final) re-armed a FRESH giveup window that had
      // nothing to do with silence anymore — and it fired while a real reply was still in flight,
      // killing a turn that was never actually abandoned. The giveup timer's whole job is "did the
      // user ever start/keep talking" — once a checkpoint is in flight, that question is already
      // answered (yes), so nothing here should touch the timer until it's cleared again (a newer
      // checkpoint superseding this one, right below, or the reply itself arriving).
      if (!turnEnding && !inFlightMessageId) armGiveupTimer(timeoutMs);
      if (msg.is_final) {
        transcript = transcript ? `${transcript} ${alt}` : alt;
        renderUserBubble("");
      } else {
        // Any detected speech — even before Deepgram finalizes it into a real word — is a real
        // signal the person is still talking. Confirmed directly, by request: waiting for this
        // interim text to itself become a new speech_final before superseding a pending checkpoint
        // left a real gap — a whole word ("if") showed up live on screen while an EARLIER reply was
        // still allowed to finish and get spoken, because nothing had told it to abort yet. Bump
        // checkpointGen right here instead — this doesn't start a new checkpoint (no new finalized
        // text exists to send yet), it just invalidates whatever's currently in flight so it
        // discards cleanly whenever it does resolve. The real new checkpoint still only fires once
        // this interim word actually finalizes and its own speech_final arrives.
        if (!turnEnding && inFlightMessageId) {
          cancelInFlightMainAgentCall(inFlightMessageId);
          inFlightMessageId = null;
          checkpointGen++;
        }
        renderUserBubble(alt);
      }
    }

    // TESTING: triggering on is_final directly instead of waiting for speech_final — per request,
    // to see whether is_final alone already captures whole thoughts reliably enough in practice.
    // is_final fires more often (every locked-in chunk, not just a real endpointing-detected
    // pause), but the existing speculative-commit/supersede machinery in handleCheckpoint already
    // makes extra, premature attempts harmless — each one just gets cancelled the instant more
    // speech arrives, same as it already handles a noisy speech_final. The tradeoff if this stays:
    // more LLM calls fired (most immediately superseded/discarded) than the speech_final-gated
    // version. If this doesn't feel right in practice, revert to `if (msg.speech_final)`.
    if (msg.is_final) {
      handleCheckpoint(performance.now());
    }
  });

  socket.addEventListener("error", () => console.error("[stt] socket error"));

  // Called on every speech_final — may fire several times for what turns out to be ONE sentence
  // (each time speech_final fires early on a mid-thought pause). Nested here (rather than a
  // top-level function) specifically so it closes over THIS turn's local `socket`/`recorder` — see
  // the big comment above listenOneTurn for why that matters.
  //
  // Speculative-commit scheme: fire /chat-test immediately on the current transcript, but do NOT
  // stop the recorder or close the socket — keep listening. `checkpointGen` identifies which
  // "attempt" this call is; if the person keeps talking, the message handler above keeps growing
  // `transcript` and the NEXT speech_final calls handleCheckpoint again, which bumps
  // checkpointGen (superseding this one) and aborts this call's in-flight fetch. When a call's own
  // reply actually comes back, it checks whether it's still the current checkpoint — if a newer
  // one has already started, the person kept talking while this reply was being generated, so it's
  // silently discarded and folded into whatever the newer attempt is doing instead of being spoken.
  // Only a checkpoint that's STILL current when its reply arrives actually commits: stops the
  // recorder, closes the socket, speaks the reply, and opens a fresh turn.
  //
  // `turnEndAt`: performance.now() at the moment speech_final actually arrived — captured by the
  // caller right as the message comes in, not re-read in here after the `await`s below, so the
  // silence-wait measurement isn't polluted by this function's own (synchronous, but still real)
  // startup cost.
  async function handleCheckpoint(turnEndAt) {
    // Once ANY checkpoint has started actually committing (turnEnding flips true synchronously,
    // inside onReadyToPlay below, the instant it decides to commit — see there), no new checkpoint
    // may start, full stop. Without this guard there's a real race: a checkpoint's onReadyToPlay
    // can pass its staleness check and set turnEnding, then `await recorder.stop()` yields control
    // back to the event loop — if a NEW speech_final arrives in that exact window, a second
    // handleCheckpoint call could pass ITS OWN staleness checks (checkpointGen/turnGen haven't
    // moved from its perspective) and independently commit too, both replies getting spoken.
    // Confirmed directly: this is what "starts speaking twice" plus "I spoke but it didn't catch
    // it" was — a speech_final landing in that gap got silently dropped instead of folded in, and
    // in some runs the second checkpoint caught up and also spoke.
    if (turnEnding) return;
    const text = transcript.slice(consideredStart).trim(); // consideredStart usually 0 (full growing transcript) — see its own declaration for the one exception
    log(`[turntaking][diag] checkpoint text built: consideredStart=${consideredStart}, transcript.length=${transcript.length}, text="${text}"`);
    if (!text) return; // nothing said yet — false alarm, stay in this same listening turn
    clearTimeout(silenceTimer); // real speech happened — the "gave up, nothing was said" path no longer applies to this turn
    // Deepgram can fire speech_final more than once for the same content — notably with an EMPTY
    // transcript on that particular message (silence/room noise right after you actually stop
    // talking), which renders nothing on screen since that's gated on `alt` being truthy, entirely
    // separate from this speech_final check. Confirmed directly as a real bug, by request: without
    // this guard, `text` here is just whatever `transcript` already accumulated, so a content-free
    // repeat speech_final still passes the check above and goes on to abort whatever LEGITIMATE
    // checkpoint is currently in flight (below) and restart an identical, redundant one — and if
    // Deepgram does this more than once before a fetch can finish, each repeat re-aborts the last,
    // live-locking the turn on "thinking…" forever with nothing ever spoken, invisibly, since none
    // of it ever rendered. Only start a new checkpoint if the text has actually grown since the
    // last attempt — a repeat with identical text is a no-op, let whatever's in flight finish.
    if (text === lastCheckpointedText) return;
    lastCheckpointedText = text;
    renderUserBubble(""); // final render of this segment's text before freezing it below

    // Freeze the current live bubble as THIS checkpoint's own bubble — captured now, before we even
    // know whether it'll be superseded/discarded or committed, so every exit path below has a
    // reference to fade (with a reason — see discardBubble) if it doesn't pan out. Its content is
    // expanded to `text` (the FULL transcript-so-far, what's
    // actually being sent to the model this checkpoint) rather than left at whatever delta it had
    // been showing live — per request, this bubble is specifically "what's being considered in the
    // new llm call," not just the newest fragment. `segmentStart` advances so anything said next
    // starts a fresh (delta-only, clean) bubble instead of re-showing text this one already covers.
    const myBubbleEl = liveUserBubbleEl;
    if (myBubbleEl) {
      myBubbleEl.classList.remove("live");
      myBubbleEl.querySelector(".text").textContent = text;
    }
    segmentStart = transcript.length; // an ABSOLUTE position in transcript — NOT text.length, since text is sliced from consideredStart and so isn't transcript-relative once consideredStart has moved
    liveUserBubbleEl = null;

    if (inFlightMessageId) cancelInFlightMainAgentCall(inFlightMessageId); // supersede any earlier still-in-flight attempt
    const myCheckpoint = ++checkpointGen;
    const myId = crypto.randomUUID();
    inFlightMessageId = myId;

    // The actual "notices when I stop talking" latency: estimated wall-clock time of the last word
    // (turnStartAt + Deepgram's own audio-relative last_word_end) vs. when speech_final actually
    // arrived. This is mostly server.js's configured endpointing=500 (Deepgram won't finalize
    // before ~500ms of silence) plus real network/processing overhead on top. Diagnostics only —
    // no chat/TTS-stage timing to add it to anymore now that a real task's own timing (which can
    // legitimately take a long time) isn't something to lump into one latency number.
    const silenceWaitMs = Math.round(turnEndAt - (turnStartAt + lastWordEndSec * 1000));
    log(`[latency] silence-wait: ${silenceWaitMs}ms`); // diagnostics only

    setStatus(checkpointGen > 1 ? "thinking… (still listening)" : "thinking…", "thinking");

    // Speculative-commit, same trick this file always used for /chat-test: fire the main-agent
    // call right now, but do NOT stop the recorder or close the socket — keep listening. If more
    // speech shows up before a reply comes back, the interim-speech handler above cancels this
    // exact call (server-side abort — see server.js/mainAgentTurn's own comment on what that does
    // and doesn't protect against) and the next speech_final starts a fresh checkpoint on the
    // fuller transcript. Only a reply that's STILL current when it arrives — checked inside the
    // callback below, since it can land well after this function returns — actually commits: stops
    // the recorder, closes the socket, and hands off to handleMainReplyMessage. Directedness ("is
    // this even for me") isn't judged here either — it's folded into the same mainAgentTurn call,
    // via directednessCheckNeeded, so a NOT_FOR_ME reply is just one more possible outcome the
    // callback below has to handle, not a separate pre-check.
    pendingMainAgentCallbacks.set(myId, { bubbleEl: myBubbleEl, callback: (msg) => {
      pendingMainAgentCallbacks.delete(myId);
      if (myCheckpoint !== checkpointGen || myGen !== turnGen) {
        // A newer checkpoint (or a whole new turn) already took over — this reply answers a
        // sentence that's no longer complete, or a turn that's already moot. Discard silently;
        // nothing here ever touched the recorder/socket, so there's nothing to undo. In practice
        // this branch rarely fires now that cancelInFlightMainAgentCall fades the bubble
        // immediately on supersede — this is just the fallback for whatever narrow race lets a
        // reply arrive anyway (see its own comment).
        discardBubble(myBubbleEl, "superseded — you kept talking");
        return;
      }
      if (inFlightMessageId === myId) inFlightMessageId = null;

      if (msg.type === "main_reply" && msg.reply?.trim() === NOT_FOR_ME) {
        // Not directed at the assistant — no reason to stop the mic for this at all, same as a
        // superseded checkpoint: discard, keep listening on this exact still-open recorder/socket,
        // and re-arm the giveup timer for whatever's left of the window. This is what actually
        // restores the old seamless behavior (see project.md) — the mic was never touched either
        // way, so there's nothing to restart.
        //
        // Also advance consideredStart past this rejected text — confirmed directly as a real bug,
        // by request: `transcript` spans the whole open-mic turn and never gets cleared here (the
        // mic staying open is the whole point), so without this, the NEXT checkpoint's `text` was
        // still `transcript.slice(0)` — the full growing transcript, rejected content and all. That
        // meant the moment something genuinely directed was said next, it got sent to the model
        // stapled behind whatever unrelated thing (e.g. a remark to someone else) was just declined,
        // instead of that being discarded like it should've been. Safe to use `transcript.length` as
        // of right now: reaching this branch already means this checkpoint wasn't superseded (the
        // staleness check above returns first if it was), so nothing's been appended since this
        // checkpoint captured its own text.
        consideredStart = transcript.length;
        log(`[turntaking][diag] consideredStart advanced to ${consideredStart} (past rejected text)`);
        log(`[turntaking] main agent judged this wasn't directed at it — staying silent, still listening`);
        discardBubble(myBubbleEl, "not directed at the assistant");
        armGiveupTimer(Math.max(0, ANSWER_WINDOW_MS - (performance.now() - pendingQuestionAt)));
        return;
      }

      // This IS the call that actually won — real commit point, so this is the one place `history`
      // gains a user entry for it (see sendToMainAgent's own comment on why it doesn't push itself).
      history.push({ role: "user", content: text });
      turnEnding = true; // synchronous — blocks any new checkpoint from starting, effective immediately
      if (myBubbleEl) myBubbleEl.classList.remove("live"); // this IS the committed turn — stays solid, no discard
      if (recorder?.state === "recording") recorder.stop();
      if (socket.readyState === WebSocket.OPEN) socket.close();
      userTurnActive = false; // the turn's own mic is closed now — safe for a deferred proactive message (see routeBridgeMessage) to speak from here on
      handleMainReplyMessage(msg).catch((e) => console.error(`[bridge] handling main_reply failed: ${e.stack || e}`));
    } });

    sendToMainAgent(text, !!answerWindowQuestion, myId);
    // No armNextTurn() here — this checkpoint stays "live" (mic still open) until its own callback
    // above fires, whether that's a real commit or a silent discard-by-supersession.
  }
}

// Plays a TTS reply, starting playback as soon as the first audio bytes arrive instead of
// waiting for the whole file — server.js's /tts now streams Fish Audio's response straight
// through (chunked transfer-encoding, no Content-Length) rather than buffering it fully first,
// so this only has to not throw that win away on the client side. Uses MediaSource (MSE):
// append each network chunk to a SourceBuffer as it arrives and start playback the moment the
// first chunk lands — the mp3 demuxer handles chunks that split mid-frame correctly, buffering
// internally until a full frame is available, same as normal progressive HTTP audio streaming.
// Falls back to the old "download everything, then play" path if MSE/mp3 isn't supported (e.g. a
// browser without audio/mpeg MSE support) or if the streaming path throws for any reason — a
// silent reply is worse than a slightly-later one.
//
// `signal`: aborts the /tts fetch itself if a newer speech_final checkpoint supersedes this one
// while TTS is still being generated (network stage, before any audio exists yet).
// `onReadyToPlay`: awaited right before the very first audio.play() call — this is deliberately
// the LAST possible moment, so listening (mic still open, recorder still running) stays alive
// through the entire chat+TTS pipeline, not just the chat call. It does the actual commit (stop
// recorder, close socket) and returns true, or returns false if superseded by then — in which
// case playback never starts and a `{ cancelled: true }` error is thrown instead of a real
// failure (no fallback, no error log — this is a normal, expected discard, exactly like a
// chat-stage supersede).
async function speak(text, signal, onReadyToPlay, onPlayStart) {
  const t1 = performance.now();
  const canStream = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported?.("audio/mpeg");

  if (canStream) {
    try {
      return await speakStreamed(text, t1, signal, onReadyToPlay, onPlayStart);
    } catch (e) {
      if (e.cancelled || e.name === "AbortError") throw e; // deliberate discard, not a real failure — never fall back to buffered
      console.error(`[tts] streaming playback failed (${e}) — falling back to full-buffer`);
    }
  }
  return await speakBuffered(text, t1, signal, onReadyToPlay, onPlayStart);
}

async function speakStreamed(text, t1, signal, onReadyToPlay, onPlayStart) {
  log(`[tts][diag] dispatching /tts (streamed), textLen=${text.length}`); // diagnostics only
  const res = await fetch(`${apiBase}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: sessionToken, text }),
    signal,
  });
  log(`[tts][diag] /tts response headers received, ${Math.round(performance.now() - t1)}ms since dispatch`); // diagnostics only — before any body bytes are read
  if (!res.ok) throw new Error(`/tts -> ${res.status}`);

  const mediaSource = new MediaSource();
  const audio = new Audio();
  audio.src = URL.createObjectURL(mediaSource);
  const playbackEnded = new Promise((resolve) => {
    audio.onended = resolve;
    audio.onerror = resolve;
  });

  await new Promise((resolve) => mediaSource.addEventListener("sourceopen", resolve, { once: true }));
  const sourceBuffer = mediaSource.addSourceBuffer("audio/mpeg");
  const waitIdle = () => (sourceBuffer.updating
    ? new Promise((r) => sourceBuffer.addEventListener("updateend", r, { once: true }))
    : Promise.resolve());
  // Checking `updating` once and immediately calling appendBuffer right after isn't airtight —
  // confirmed directly (a real InvalidStateError: "This SourceBuffer is still processing an
  // appendBuffer or remove operation" surfaced live), so retry against the flag instead of trusting
  // a single check. Bounded (10 tries, each gated on a real 'updateend') so a genuinely stuck
  // SourceBuffer still fails loud eventually instead of hanging forever.
  async function appendSafe(value) {
    for (let attempt = 0; attempt < 10; attempt++) {
      await waitIdle();
      try {
        sourceBuffer.appendBuffer(value);
        return;
      } catch (e) {
        if (e.name !== "InvalidStateError" || attempt === 9) throw e;
      }
    }
  }

  let firstByteMs = null;
  let playStartedAt = null;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstByteMs === null) firstByteMs = Math.round(performance.now() - t1);
    await appendSafe(value);
    if (playStartedAt === null) {
      if (!(await onReadyToPlay())) {
        // Superseded — more was said before this reply ever started playing. Tear down cleanly
        // and bail without playing anything.
        try { reader.cancel(); } catch {}
        try { if (mediaSource.readyState === "open") mediaSource.endOfStream(); } catch {}
        const err = new Error("cancelled — superseded before playback started");
        err.cancelled = true;
        throw err;
      }
      playStartedAt = performance.now(); // start playing on the very first chunk, don't wait for more
      onPlayStart?.();
      audio.play().catch(() => {});
    }
  }
  await waitIdle();
  const totalMs = Math.round(performance.now() - t1);
  if (mediaSource.readyState === "open") mediaSource.endOfStream();

  await playbackEnded;
  return { firstByteMs, totalMs, playStartedAt, streamed: true };
}

// Old download-everything-then-play path, kept as the fallback.
async function speakBuffered(text, t1, signal, onReadyToPlay, onPlayStart) {
  log(`[tts][diag] dispatching /tts (buffered fallback), textLen=${text.length}`); // diagnostics only
  const res = await fetch(`${apiBase}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: sessionToken, text }),
    signal,
  });
  log(`[tts][diag] /tts response headers received, ${Math.round(performance.now() - t1)}ms since dispatch`); // diagnostics only
  if (!res.ok) throw new Error(`/tts -> ${res.status}`);
  const blob = await res.blob();
  const totalMs = Math.round(performance.now() - t1);
  if (!(await onReadyToPlay())) {
    const err = new Error("cancelled — superseded before playback started");
    err.cancelled = true;
    throw err;
  }
  const url = URL.createObjectURL(blob);
  const playStartedAt = performance.now();
  onPlayStart?.();
  await new Promise((resolve) => {
    const audio = new Audio(url);
    audio.onended = resolve;
    audio.onerror = resolve;
    audio.play().catch(resolve);
  });
  URL.revokeObjectURL(url);
  return { firstByteMs: totalMs, totalMs, playStartedAt, streamed: false };
}

// --- Wake word: "hey jarvis", added as simply as possible on top of everything above, which is
// otherwise completely untouched. Own separate mic stream (own getUserMedia call, own
// echoCancellation/noiseSuppression/autoGainControl-off constraints tuned for the model) — does
// NOT share anything with the conversation loop's own mic/constraints above, specifically so it
// can't affect that already-working path. On trigger, it just clicks the existing "Start
// conversation" button programmatically — the untouched startConversation()/listenOneTurn() flow
// takes it from there exactly as if you'd pressed it yourself. No re-arming after a turn, no
// answer-window, nothing — the smallest possible integration, to see if this alone breaks
// anything before building anything more on top of it.
//
// Pipeline per 80ms (1280-sample) chunk @ 16kHz (openWakeWord's own models, via onnxruntime-web —
// ported from ui/wakeword-test/main.js, which mirrors ui/ios/App/App/WakeWordDetector.swift):
//   1. melspectrogram.onnx on the last 1760 raw samples (1280 new + 480 lookback) -> 8 new
//      32-bin mel rows, transformed by x/10+2.
//   2. embedding_model.onnx on the last 76 accumulated mel rows -> one 96-dim embedding.
//   3. hey_jarvis_v0.1.onnx on the last 16 accumulated embeddings -> one score in [0,1].
ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/";

const WAKE_SAMPLE_RATE = 16000;
const WAKE_CHUNK_SIZE = 1280; // 80ms @ 16kHz
const WAKE_MEL_LOOKBACK = 480;
const WAKE_MEL_WINDOW = 76;
const WAKE_EMBED_WINDOW = 16;
const WAKE_MEL_BINS = 32;
const WAKE_THRESHOLD = 0.5;
const WAKE_MEL_BUFFER_CAP = 970;
const WAKE_FEATURE_BUFFER_CAP = 120;

const wakeBtn = document.getElementById("wakeBtn");
const wakeScoreEl = document.getElementById("wakeScore");
const wakeBarFillEl = document.getElementById("wakeBarFill");

let melspecSession, embeddingSession, wakewordSession;
let wakeMicStream, wakeAudioCtx, wakeSourceNode, wakeProcessorNode;
let wakeArmed = false;

let wakeRawBuffer = [];     // Int16-scaled floats
let wakeMelBuffer = [];     // rows of WAKE_MEL_BINS floats
let wakeFeatureBuffer = []; // rows of 96 floats
let wakePending = [];
let wakeChunksProcessed = 0;
let wakeHasTriggered = false;

// --- Diagnostics only, per request: is the ONNX pipeline actually keeping up with real-time
// audio, or is it falling behind and piling up work on the main thread? `wakeInFlight` counts how
// many processWakeWordChunk() calls are concurrently mid-execution RIGHT NOW — since
// onnxruntime-web's default WASM backend runs synchronously per session.run() (the Promise only
// resolves once the computation finishes, no real off-thread parallelism unless you opt into
// ort.env.wasm.proxy/threads, which isn't set here), a number above 1 here directly means multiple
// inferences are contending for the one JS main thread rather than actually running in parallel.
// `wakeMaxInFlight` is the high-water mark for the whole armed session. Logged periodically, not
// every chunk, to stay readable.
let wakeInFlight = 0;
let wakeMaxInFlight = 0;
let wakeSlowestChunkMs = 0;

async function loadWakeWordModels() {
  if (melspecSession) return; // only ever needs loading once per page load
  log("[wake] loading ONNX models…");
  [melspecSession, embeddingSession, wakewordSession] = await Promise.all([
    ort.InferenceSession.create("models/melspectrogram.onnx"),
    ort.InferenceSession.create("models/embedding_model.onnx"),
    ort.InferenceSession.create("models/hey_jarvis_v0.1.onnx"),
  ]);
  log("[wake] models loaded");
}

async function runWakeMelspectrogram(samples /* Float32Array, len 1760 */) {
  const input = new ort.Tensor("float32", samples, [1, samples.length]);
  const outputs = await melspecSession.run({ [melspecSession.inputNames[0]]: input });
  const flat = outputs[melspecSession.outputNames[0]].data;
  const rows = flat.length / WAKE_MEL_BINS;
  const result = [];
  for (let r = 0; r < rows; r++) {
    const row = new Array(WAKE_MEL_BINS);
    for (let c = 0; c < WAKE_MEL_BINS; c++) row[c] = flat[r * WAKE_MEL_BINS + c] / 10.0 + 2.0;
    result.push(row);
  }
  return result;
}

async function runWakeEmbedding(melRows /* WAKE_MEL_WINDOW x WAKE_MEL_BINS */) {
  const flat = new Float32Array(WAKE_MEL_WINDOW * WAKE_MEL_BINS);
  let i = 0;
  for (const row of melRows) for (const v of row) flat[i++] = v;
  const input = new ort.Tensor("float32", flat, [1, WAKE_MEL_WINDOW, WAKE_MEL_BINS, 1]);
  const outputs = await embeddingSession.run({ [embeddingSession.inputNames[0]]: input });
  return Array.from(outputs[embeddingSession.outputNames[0]].data); // 96-dim
}

async function runWakeWordScore(featureRows /* WAKE_EMBED_WINDOW x 96 */) {
  const embedDim = featureRows[0].length;
  const flat = new Float32Array(WAKE_EMBED_WINDOW * embedDim);
  let i = 0;
  for (const row of featureRows) for (const v of row) flat[i++] = v;
  const input = new ort.Tensor("float32", flat, [1, WAKE_EMBED_WINDOW, embedDim]);
  const outputs = await wakewordSession.run({ [wakewordSession.inputNames[0]]: input });
  return outputs[wakewordSession.outputNames[0]].data[0];
}

async function processWakeWordChunk(chunk /* Float32Array len WAKE_CHUNK_SIZE, Int16-scaled */) {
  const chunkStartAt = performance.now();
  wakeInFlight++;
  wakeMaxInFlight = Math.max(wakeMaxInFlight, wakeInFlight);
  try {
    wakeRawBuffer.push(...chunk);
    const maxRaw = WAKE_CHUNK_SIZE + WAKE_MEL_LOOKBACK + WAKE_CHUNK_SIZE * 4;
    if (wakeRawBuffer.length > maxRaw) wakeRawBuffer.splice(0, wakeRawBuffer.length - maxRaw);

    const needed = WAKE_CHUNK_SIZE + WAKE_MEL_LOOKBACK;
    let window = wakeRawBuffer;
    if (window.length < needed) window = new Array(needed - window.length).fill(0).concat(window);
    else if (window.length > needed) window = window.slice(window.length - needed);

    const melRows = await runWakeMelspectrogram(Float32Array.from(window));
    wakeMelBuffer.push(...melRows);
    if (wakeMelBuffer.length > WAKE_MEL_BUFFER_CAP) wakeMelBuffer.splice(0, wakeMelBuffer.length - WAKE_MEL_BUFFER_CAP);
    if (wakeMelBuffer.length < WAKE_MEL_WINDOW) return;

    const embedding = await runWakeEmbedding(wakeMelBuffer.slice(wakeMelBuffer.length - WAKE_MEL_WINDOW));
    wakeFeatureBuffer.push(embedding);
    if (wakeFeatureBuffer.length > WAKE_FEATURE_BUFFER_CAP) wakeFeatureBuffer.splice(0, wakeFeatureBuffer.length - WAKE_FEATURE_BUFFER_CAP);

    wakeChunksProcessed++;
    if (wakeChunksProcessed <= 5 || wakeFeatureBuffer.length < WAKE_EMBED_WINDOW) return; // first few chunks are lookback-padded zeros — not real scores yet

    const score = await runWakeWordScore(wakeFeatureBuffer.slice(wakeFeatureBuffer.length - WAKE_EMBED_WINDOW));
    if (wakeScoreEl) wakeScoreEl.textContent = score.toFixed(4);
    if (wakeBarFillEl) wakeBarFillEl.style.width = `${Math.min(100, score * 100)}%`;

    if (score > WAKE_THRESHOLD && !wakeHasTriggered) {
      wakeHasTriggered = true;
      log(`[wake] *** "hey jarvis" triggered *** score=${score.toFixed(4)} · at trigger: backlog=${wakePending.length} samples (~${Math.round(wakePending.length / 16)}ms) inFlight=${wakeInFlight} maxInFlight=${wakeMaxInFlight} slowestChunk=${wakeSlowestChunkMs}ms`);
      disarmWakeWord();
      // An explicit "hey jarvis" always wins and always starts a fresh command turn — drop any
      // question that might still be "open" rather than let it leak into this unrelated request.
      pendingQuestion = null;
      // First-ever trigger: click "Start conversation" (same as pressing it yourself) to run
      // through startConversation()'s own setup (mic, token, etc.) untouched. Every trigger AFTER
      // that: the conversation is already `live` (armNextTurn only ever re-arms the wake word, it
      // never stops the conversation loop), so clicking the button again would do nothing — open a
      // fresh command turn directly instead. Without this branch, only the very first "hey jarvis"
      // of a session would ever do anything.
      if (live) listenOneTurn();
      else toggleBtn.click();
    }
  } finally {
    // try/finally (not just measuring at the bottom) so every early `return` above — the lookback-
    // padding and lookahead-buffer-not-full cases — still gets counted and timed, not just the full
    // melspec+embedding+wakeword path.
    const durationMs = Math.round(performance.now() - chunkStartAt);
    wakeSlowestChunkMs = Math.max(wakeSlowestChunkMs, durationMs);
    wakeInFlight--;
    // Real-time budget for one chunk is 80ms (WAKE_CHUNK_SIZE/WAKE_SAMPLE_RATE) — flag any chunk
    // that alone blew through that, and otherwise report a summary every ~2s (25 chunks) so this
    // stays readable instead of spamming one line per 80ms.
    if (durationMs > WAKE_CHUNK_SIZE / WAKE_SAMPLE_RATE * 1000) {
      log(`[wake][diag] SLOW chunk: ${durationMs}ms to process 80ms of audio (inFlight was ${wakeInFlight + 1}) — falling behind real time`);
    }
    if (wakeChunksProcessed > 0 && wakeChunksProcessed % 25 === 0) {
      log(`[wake][diag] chunks=${wakeChunksProcessed} backlog=${wakePending.length} samples (~${Math.round(wakePending.length / 16)}ms) inFlight=${wakeInFlight} maxInFlight=${wakeMaxInFlight} slowestChunk=${wakeSlowestChunkMs}ms`);
    }
  }
}

function feedWakeWord(samples /* Float32Array, Int16-scaled */) {
  for (const s of samples) wakePending.push(s);
  while (wakePending.length >= WAKE_CHUNK_SIZE) {
    processWakeWordChunk(Float32Array.from(wakePending.splice(0, WAKE_CHUNK_SIZE)));
  }
}

async function armWakeWord() {
  if (wakeArmed) return;
  await loadWakeWordModels();
  wakeRawBuffer = [];
  wakeMelBuffer = new Array(WAKE_MEL_WINDOW).fill(null).map(() => new Array(WAKE_MEL_BINS).fill(1.0)); // matches the Swift init
  wakeFeatureBuffer = [];
  wakePending = [];
  wakeChunksProcessed = 0;
  wakeHasTriggered = false;
  wakeInFlight = 0;
  wakeMaxInFlight = 0;
  wakeSlowestChunkMs = 0;

  // Own mic stream, own constraints — tuned for the wake-word model's accuracy (trained on raw
  // audio, not browser-DSP-processed audio). Deliberately NOT the same stream/constraints the
  // conversation loop above uses for STT, so this addition can't affect that already-working path.
  wakeMicStream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  wakeAudioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: WAKE_SAMPLE_RATE });
  wakeSourceNode = wakeAudioCtx.createMediaStreamSource(wakeMicStream);
  wakeProcessorNode = wakeAudioCtx.createScriptProcessor(4096, 1, 1);
  wakeProcessorNode.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0); // Float32, [-1, 1]
    const scaled = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) scaled[i] = Math.max(-32768, Math.min(32767, Math.round(input[i] * 32768)));
    feedWakeWord(scaled);
  };
  wakeSourceNode.connect(wakeProcessorNode);
  wakeProcessorNode.connect(wakeAudioCtx.destination); // required by some browsers to keep the node alive; silent (no gain change to output)

  wakeArmed = true;
  wakeBtn.textContent = 'Disarm wake word ("hey jarvis")';
  wakeBtn.classList.add("armed");
  setStatus('🟢 listening for "hey jarvis"…', "wake"); // real, confirmed bug: this was missing — status stayed on whatever it said last (e.g. "listening for an answer…") even once armNextTurn() dropped back to wake-word listening, misleadingly implying real STT was still active
  log('[wake] armed — listening for "hey jarvis"');
}

function disarmWakeWord() {
  wakeArmed = false;
  wakeProcessorNode?.disconnect();
  wakeSourceNode?.disconnect();
  wakeAudioCtx?.close();
  wakeMicStream?.getTracks().forEach((t) => t.stop());
  wakeProcessorNode = wakeSourceNode = wakeAudioCtx = wakeMicStream = null;
  wakeBtn.textContent = 'Arm wake word ("hey jarvis")';
  wakeBtn.classList.remove("armed");
  // Same class of bug as armWakeWord's missing setStatus, for the disarm side: without this, a
  // manual "Disarm wake word" click left the status line saying "hey jarvis" was still being
  // listened for. Harmless to also call this from the trigger-handler path (disarmWakeWord() is
  // called there too, right before it immediately starts a real turn) — that path's own
  // setStatus() call lands synchronously right after, before anything ever repaints "idle".
  setStatus("idle");
}

// Called after every turn/exchange ends, one way or another (reply spoken, TTS failed after
// commit, gave up on silence). If the last reply left something open (a question, or a task's own
// item still awaiting an answer — see agent.js's openItemPending), stay in real-listening mode for
// the answer window. Otherwise this is the actual "back to idle" moment — and idle is exactly when
// a deferred proactive message (see routeBridgeMessage/pendingProactive) gets delivered, before
// ever re-arming the wake word for real, so it doesn't sit waiting for the next natural pause once
// nothing else is going on. Calls handleBridgeMessage directly (not routeBridgeMessage) — this
// message already went through the defer check once, when it first arrived; re-checking here would
// just defer it again forever, since userTurnActive only flips false once this function is already
// running. That handled message ends by calling armNextTurn() again itself if needed.
function armNextTurn() {
  if (!live) { setStatus("idle"); return; }
  if (pendingQuestion) { listenOneTurn(); return; }
  if (pendingProactive) {
    const next = pendingProactive;
    pendingProactive = null;
    log(`[defer] turn ended — delivering held ${next.type}`);
    handleBridgeMessage(next).catch((e) => console.error(`[bridge] handling deferred "${next.type}" failed: ${e.stack || e}`));
    return;
  }
  // This IS the genuine "back to idle" moment — nothing pending, nothing playing, nothing being
  // listened to. Tell the server, so it knows it's actually safe to surface the next queued
  // background update now, rather than guessing with a timer (see agent.js's clientIdle/
  // maybeSurfaceNow) — that's what used to let several finished tasks' updates fire back to back,
  // a few seconds apart regardless of whether there was ever a real reply in between.
  if (bridgeSocket?.readyState === WebSocket.OPEN) bridgeSocket.send(JSON.stringify({ type: "client_idle" }));
  armWakeWord().catch((e) => { console.error(e); log(`[wake] ERROR: ${e.stack || e}`); });
}

wakeBtn.addEventListener("click", () => {
  if (wakeArmed) disarmWakeWord();
  else armWakeWord().catch((e) => { console.error(e); log(`[wake] ERROR: ${e.stack || e}`); });
});
