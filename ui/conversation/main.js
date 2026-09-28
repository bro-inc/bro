// Continuous voice conversation: press "Start conversation" once, then just talk. Each time you
// stop talking, Deepgram's own speech_final (server.js's /stt asks for endpointing=500 — see
// server.js's comment on that) tells us the turn MIGHT be over, we speculatively kick off a
// checkpoint right then — but the mic stays open. If more speech shows up before it's dispatched,
// the newer checkpoint supersedes it and the words fold onto the growing sentence instead. No
// push-to-talk — just notice when the person stops talking, and respond back.
//
// No wake word — the mic is always live once "Start conversation" is clicked, there's no on-device
// trigger phrase gating when real listening starts. Every committed utterance goes to the main
// agent (sendToMainAgent, "user_message" over /bridge) — it's the one that reasons over the whole
// conversation and decides everything: just reply, start a background task (run_thread), or
// resolve/redirect one already running (tell_thread). There's no client-side judgment of "is this
// even for me" either — that's a server-side call now (directednessCheckNeeded, always true here
// since nothing else ever confirms an utterance was actually directed at the assistant), and a
// NOT_FOR_ME reply just means stay silent. A task's own questions and results arrive independently
// (handleBridgeMessage's "main_reply", proactive: true) whenever the main agent decides to surface
// them — see agent.js/project.md for the full reasoning.
// Deliberately using speech_final directly rather than the separate UtteranceEnd message (an
// earlier version of this file used UtteranceEnd, same choice ui/wakeword-test's checkPause makes)
// — trying the simpler, lower-latency signal on purpose. speech_final can fire on a quick
// word-boundary pause or background noise, not just genuine end-of-thought; the speculative-commit
// scheme above is what makes that an invisible extra /chat-test call instead of a real interruption.
//
// --- The /stt connection is now ONE persistent session, opened once at conversation start and
// NEVER torn down until "Stop conversation" — same design BroBackgroundService.kt's
// startContinuousListening already proved out on Android, ported here after a real, confirmed bug
// on the OLD per-turn-reconnect design: every turn opened a fresh client<->server socket AND a
// fresh server<->Deepgram socket (server.js's /stt proxy), and the server's proxy drops any audio
// chunk that arrives before ITS OWN Deepgram handshake finishes (`if (dgWs.readyState !==
// WebSocket.OPEN) return;` — no buffer, no queue). Losing that first chunk is worse than losing any
// other: for a browser MediaRecorder stream it carries the container's init segment, so Deepgram
// can't decode anything sent after it either — the whole turn goes silently deaf. Confirmed
// directly against diag.log: a turn where the client reported sending 29 real audio chunks while
// Deepgram's own log showed a Metadata frame with duration:0/channels:0 the entire time, followed
// by its own idle-close. That's a race between the browser's first chunk and the server's Deepgram
// handshake, won or lost differently every turn — exactly the intermittent "sometimes it hears me,
// sometimes it doesn't" symptom.
//
// The fix isn't buffering that one chunk — it's removing the reconnect race entirely. One raw-PCM
// mic pipeline (AudioContext + ScriptProcessorNode @16kHz, same technique ui/wakeword-test uses)
// feeds the ONE persistent /stt socket continuously, for the entire "live" session: real audio
// whenever the assistant itself isn't talking, an all-zero silence buffer of the same size
// otherwise (never nothing — Deepgram idle-closes a
// connection that goes too long with zero bytes, same reasoning as BroBackgroundService.kt's own
// "ALWAYS send something" comment). Turn boundaries are no longer socket lifecycle at all — they're
// just which content (real vs. silence) is being sent moment to moment, gated by `assistantSpeaking`
// below (real audio anytime the assistant itself isn't talking — no wake word, no armed/idle split
// anymore either). This is also why the old "IMPORTANT" closure trick (per-turn local
// `socket`/`recorder` bindings, to dodge a stale-teardown race) is gone: there's nothing to tear
// down between turns anymore, so that whole class of race doesn't exist here.
//
// One mic stream is opened once at conversation start and reused for the whole session (avoids
// re-prompting for permission and avoids getUserMedia's own startup latency on every turn) — this
// was already true of the old design too, just extended now to the STT socket itself.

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
  // (module load, or anything logged before "Start conversation" is first clicked).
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

// Plain mode: routes checkpoints to /chat-test (agent.js's plainChat) instead of the /bridge
// "user_message" -> mainAgentTurn path — no system prompt beyond a minimal "friendly voice
// assistant" line, no memory, no tools, no threads. Same mic/turn-taking/TTS pipeline either way;
// this only changes which "brain" a committed checkpoint's text actually goes to. Read once per
// checkpoint dispatch (sendToMainAgent), not cached, so flipping it mid-conversation just works.
const plainModeToggle = document.getElementById("plainModeToggle");
function isPlainMode() {
  return !!plainModeToggle?.checked;
}

// Endpointing mode: reverts the checkpoint trigger back to Deepgram's own is_final decision — the
// pre-QUIET_MS design (see QUIET_MS's own comment for why that was replaced) — so it can be
// compared directly against the quiet-timer approach without editing code back and forth. Toggled
// live, read fresh per message in handleSttMessage, same pattern as isPlainMode.
const endpointingModeToggle = document.getElementById("endpointingModeToggle");
function isEndpointingMode() {
  return !!endpointingModeToggle?.checked;
}

// --- Turn-taking: is a given utterance even addressed to the assistant? ---
// The mic is always live once the conversation starts — there's no wake word and no distinct
// "answer window" anymore, so nothing client-side ever confirms an utterance was actually directed
// at the assistant (it could just as easily be you talking to someone else in the room). Every
// utterance therefore always goes through the server-side judgment call, inside the same
// mainAgentTurn call that decides everything else — see sendToMainAgent's directednessCheckNeeded
// (always true here) and handleCheckpoint's NOT_FOR_ME check below. NOT_FOR_ME must match agent.js's
// exported sentinel of the same name exactly.
// How long to wait, after the last NEW word (interim or final), before treating whatever's been
// said so far as a real checkpoint — rather than waiting on Deepgram's own is_final/speech_final
// timing. Confirmed directly as a real bug, by request: gating checkpoints on is_final alone means
// the actual delay before we notice a pause is however long DEEPGRAM takes to decide to finalize a
// chunk (its own endpointing plus network/model latency on top), not a fixed number we control —
// this was observed running several seconds behind a real pause. Racing our own short local silence
// timer against new words arriving is a tighter, predictable bound: as soon as nothing NEW has been
// transcribed (interim included) for this long, fire — the existing speculative-commit/supersede
// machinery in handleCheckpoint already makes an early/premature fire harmless (more speech before a
// reply lands just supersedes it, same as it always has for a noisy is_final).
const QUIET_MS = 1500;
const NOT_FOR_ME = "NOT_FOR_ME";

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
// real speech starts accumulating until it commits or gives up — see beginListening/handleCheckpoint.
let userTurnActive = false;
// True for the entire duration audio is actually playing — set in sayAndWait, not just at commit
// time. Confirmed directly as a real bug, by request: `userTurnActive` used to be the ONLY guard
// here, and it flips false the instant a turn COMMITS — well before the reply actually finishes
// being spoken, which for a long reply can be many more seconds of real TTS playback. A second,
// unrelated proactive push (a different task's own checkpoint) landing in that gap sailed straight
// through the `!userTurnActive` check and started speaking immediately, audibly overlapping the
// first reply's still-playing audio. Both flags have to be clear before an unprompted message is
// allowed to speak.
let assistantSpeaking = false;
let pendingProactive = null;
const UNPROMPTED_TYPES = new Set(["wallet_pick_card", "wallet_pick_login", "wallet_collect_card", "wallet_collect_identity"]);

// --- Interruption (barge-in): the currently-playing <audio> element and the AbortController tied
// to it, so a real interruption can cut playback off immediately from outside sayAndWait/speak's
// own call stack. Set at the start of each sayAndWait call, cleared once that call actually
// finishes (naturally or via interrupt) — see interruptSpeaking below.
let activeAudioEl = null;
let ttsAbortController = null;

// Called from handleSttMessage the moment real speech arrives while assistantSpeaking is true —
// see startConvoMic's own comment for why the mic even hears anything during playback at all now.
// Cuts the current reply off immediately: pausing the audio element stops sound right away;
// aborting the controller both cancels the underlying /tts fetch if it's still streaming and
// resolves speakStreamed/speakBuffered's own `playbackEnded` promise (see their `signal` listener)
// so sayAndWait's `await speak(...)` returns instead of hanging forever waiting for an `ended`
// event that a manual pause() never fires. `assistantSpeaking` flips false synchronously, right
// here — not left to sayAndWait's own `finally` — so the very next handleSttMessage content (this
// same interrupting utterance) is already treated as a normal, real turn instead of being ignored.
function interruptSpeaking() {
  if (!assistantSpeaking) return;
  log("[interrupt] user started talking — cutting off the assistant's reply");
  activeAudioEl?.pause();
  ttsAbortController?.abort();
  assistantSpeaking = false;
  setStatus("🎤 listening…", "listening");
}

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
  entry?.abort?.(); // plain-mode /chat-test fetch, if that's what this entry actually is — see sendToMainAgent
  if (bridgeSocket?.readyState === WebSocket.OPEN) bridgeSocket.send(JSON.stringify({ type: "cancel_user_message", id }));
  // Confirmed directly as a real, reliably reproducible bug: a checkpoint that fires speculatively
  // on interim content (see QUIET_MS) routinely gets cancelled moments later by Deepgram's own
  // is_final arriving for that EXACT same text — completely normal timing, not an edge case. That
  // cancelled attempt still set `lastCheckpointedText` to guard against redundant re-dispatch, but
  // it was never actually answered (the server aborts it and sends nothing back — see server.js's
  // `.catch`), so the NEXT checkpoint attempt, once the text finalizes, builds the exact same string
  // and hits `text === lastCheckpointedText` in handleCheckpoint — silently no-opping forever, with
  // nothing ever sent and the status stuck on "thinking…" from the cancelled attempt. Clearing it
  // here means a cancelled attempt's text no longer blocks a legitimate resend of that same text.
  lastCheckpointedText = "";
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
// — reuses the same speak() the checkpoint-commit path uses, with an onReadyToPlay that always
// says yes immediately (nothing here ever gets raced against a newer checkpoint superseding it
// before it starts, the way a spoken chat reply can). It DOES get a real abort signal now, though —
// see ttsAbortController/interruptSpeaking — so a genuine barge-in can still cut this off mid-line.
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
  ttsAbortController = new AbortController();
  try {
    await speak(text, ttsAbortController.signal, () => true, () => setStatus("🔊 speaking…", "speaking"));
  } catch (e) {
    if (!ttsAbortController.signal.aborted) console.error(`[bridge] TTS failed for "${text}": ${e}`);
  } finally {
    assistantSpeaking = false;
    activeAudioEl = null;
    ttsAbortController = null;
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
// `directednessCheckNeeded` — always true now (nothing client-side ever confirms an utterance was
// actually directed at the assistant, since there's no wake word) — tells the main agent it's
// allowed to judge this as not-for-it and reply with NOT_FOR_ME rather than always answering. `id`
// is the checkpoint's own
// generated id (see handleCheckpoint) — echoed back on the reply so routeBridgeMessage knows which
// pending callback to invoke, and passed to cancelInFlightMainAgentCall if a newer checkpoint
// supersedes this one before it replies.
function sendToMainAgent(text, directednessCheckNeeded, id) {
  const historySnapshot = history.slice();
  setStatus("thinking…", "thinking");

  if (isPlainMode()) {
    // Plain mode: /chat-test -> agent.js's plainChat — no system prompt beyond a minimal line, no
    // memory, no tools, no threads. Mirrors the real path's cancel-on-supersede behavior via a
    // real AbortController (stashed on the pendingMainAgentCallbacks entry, which handleCheckpoint
    // already created for this id before calling here — see cancelInFlightMainAgentCall) instead
    // of the bridge's "cancel_user_message"/inFlight-Map mechanism, since this never goes over the
    // bridge socket at all. `pendingQuestion: null` — matches the real path's directednessCheckNeeded
    // being false now, for the same reason (see sendToMainAgent's own comment on it): not asking
    // plainChat to judge NOT_FOR_ME either, since every checkpoint here already only ever fires
    // from a real, deliberate utterance during an active session.
    log(`[chat-test] sending to plainChat (${id}): "${text}"`);
    const controller = new AbortController();
    const entry = pendingMainAgentCallbacks.get(id);
    if (entry) entry.abort = () => controller.abort();
    fetch(`${apiBase}/chat-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, message: text, history: historySnapshot, pendingQuestion: null }),
      signal: controller.signal,
    })
      .then((res) => res.json())
      .then((data) => pendingMainAgentCallbacks.get(id)?.callback({ type: "main_reply", id, reply: data.reply }))
      .catch((e) => {
        if (controller.signal.aborted) return; // superseded — normal, matches the real path's silent-abort behavior
        pendingMainAgentCallbacks.get(id)?.callback({ type: "main_reply_error", id, error: String(e.message ?? e) });
      });
    return;
  }

  log(`[bridge] sending to main agent (${id}): "${text}"`);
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
// this function directly, since committing the turn (silencing the mic pipeline) has to happen
// first and is specific to that one checkpoint's own closure.
async function handleMainReplyMessage(msg) {
  if (msg.type === "main_reply_error") {
    await sayAndWait(`Something went wrong: ${msg.error}`);
    armNextTurn();
    return;
  }
  if (msg.reply?.trim() === NOT_FOR_ME) {
    // Not directed at the assistant — stay silent.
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

// --- Persistent /stt connection + mic pipeline — see the big header comment for why this replaced
// the old per-turn reconnect design. Both are opened once in startConversation() and only ever
// torn down in stopConversation(); nothing below reopens either mid-session except a genuine
// unexpected-close reconnect (sttReconnect), which is a recovery path, not routine turn handling.
let sttSocket = null;
let sttReady = false; // true once the CURRENT sttSocket has actually finished its Deepgram handshake
let sttUnexpectedCloseStreak = 0; // consecutive unexpected closes — caps auto-reconnect so a genuinely broken connection (bad key, network down) fails loud instead of looping forever
let sttReconnectTimer = null;
let sttStreamStartAt = 0; // performance.now() when the CURRENT persistent connection opened — zero point for Deepgram's own audio-relative word timestamps, which now run continuously for the life of the WHOLE connection, not per-turn (see handleCheckpoint's silenceWaitMs)
const CONVO_SAMPLE_RATE = 16000;
let convoMicStream = null, convoAudioCtx = null, convoSourceNode = null, convoProcessorNode = null;

// --- Per-exchange state — reset at the start of every fresh listening turn (beginListening), but
// no longer tied to a socket/recorder's own lifecycle since neither is recreated per turn anymore,
// and no longer gated by anything but `assistantSpeaking` (convoProcessorNode.onaudioprocess below
// sends real mic audio into sttSocket whenever the assistant itself isn't talking, silence
// otherwise — the mic is simply always live in between).
let turnGen = 0; // bumped by every beginListening() call — lets a stale timer/checkpoint recognize a newer exchange has already superseded it
let transcript = "";
let turnEnding = false; // guards against a duplicate speech_final/leftover-giveup double-committing the same exchange
let checkpointGen = 0; // bumped on every speech_final within the current exchange — see handleCheckpoint
let inFlightMessageId = null; // id of the checkpoint currently awaiting a main-agent reply — see cancelInFlightMainAgentCall
let lastCheckpointedText = ""; // guards against a spurious duplicate speech_final — see handleCheckpoint
// Deepgram's current not-yet-finalized guess for the segment in progress — combined with
// `transcript` at checkpoint-fire time (see handleCheckpoint) so the quiet timer doesn't have to
// wait for is_final at all, but deliberately NEVER merged into `transcript` itself. Confirmed
// directly as a real bug, by request: Deepgram's interim result for an open segment is CUMULATIVE
// (each update restates the whole segment so far, not just the new delta) — permanently folding it
// into `transcript` the first time a checkpoint fired on it meant every LATER interim update for
// that same still-open segment (which happens routinely: Deepgram's own update cadence can exceed
// QUIET_MS even mid-sentence with no real pause) got appended on top of what was already folded in,
// instead of replacing it — observed live as a single unfinished sentence turning into "When you
// check on When you check online, you When you check online. You you I think you ...", each firing
// gluing another full revision onto the last. `transcript` now only ever grows from a REAL is_final
// (same as before QUIET_MS existed); `interimText` is simply overwritten by each new interim update,
// exactly like the old design, and only ever read (never written into `transcript`) when a
// checkpoint needs to build its text. Cleared the moment its segment actually finalizes.
let interimText = "";
let silenceTimer = null;
// The word-end timestamp (Deepgram's own continuous-stream clock, seconds) as of the moment the
// CURRENT exchange started listening — captured once in beginListening(), not updated mid-exchange.
// Anything at or before this cutoff belongs to whatever exchange just ended, not this one: a
// checkpoint can now fire and commit before Deepgram ever marks that content is_final (see
// QUIET_MS), so the real finalization can still arrive after beginListening() has already reset for
// the next exchange — without this guard (see handleSttMessage) that late, already-handled content
// would get folded onto the FRESH transcript as if it were new speech.
let turnStartWordEndSec = 0;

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

// --- Latency instrumentation ---
// lastWordEndSec: the `end` timestamp (seconds since sttStreamStartAt) of the last word Deepgram
// has transcribed so far, updated on every Results message (both interim and final carry word
// timestamps) so whichever one is freshest when a checkpoint fires is used.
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
  live = true; // set before connectStt/startConvoMic — a reconnect or audio callback firing mid-setup should already see the session as live
  await connectStt();
  await startConvoMic();
  connectBridge();

  toggleBtn.textContent = "Stop conversation";
  toggleBtn.classList.add("live");
  beginListening();
}

function stopConversation() {
  live = false;
  pendingProactive = null;
  pendingMainAgentCallbacks.clear();
  userTurnActive = false;
  assistantSpeaking = false;
  turnGen++; // any in-flight exchange's own stale checks now fail — belt-and-suspenders alongside `live`
  clearTimeout(silenceTimer);
  clearTimeout(sttReconnectTimer);
  toggleBtn.textContent = "Start conversation";
  toggleBtn.classList.remove("live");
  setStatus("stopped", "idle");
  if (bridgeSocket?.readyState === WebSocket.OPEN) bridgeSocket.close();
  bridgeSocket = null;
  if (sttSocket?.readyState === WebSocket.OPEN) sttSocket.close();
  sttSocket = null;
  sttReady = false;
  convoProcessorNode?.disconnect();
  convoSourceNode?.disconnect();
  convoAudioCtx?.close();
  convoMicStream?.getTracks().forEach((t) => t.stop());
  convoProcessorNode = convoSourceNode = convoAudioCtx = convoMicStream = null;
}

// Opens the ONE persistent /stt connection for the whole conversation session — see the file's
// header comment for why this is no longer done per turn. Resolves once Deepgram's own handshake
// actually completes (mirrors BroBackgroundService.kt's startContinuousListening, which likewise
// never re-opens this short of the connection itself failing).
function connectStt() {
  return new Promise((resolve) => {
    const wsBase = apiBase.replace(/^http/, "ws");
    const socket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}&encoding=linear16&sample_rate=${CONVO_SAMPLE_RATE}`);
    sttSocket = socket;
    sttReady = false;

    socket.addEventListener("open", () => {
      sttReady = true;
      sttUnexpectedCloseStreak = 0; // a successful (re)connect is itself the recovery signal now — no per-turn audio flow left to reset it on
      sttStreamStartAt = performance.now();
      // Confirmed directly as a real bug: Deepgram's word timestamps are relative to THIS ONE
      // connection's own clock, resetting back near 0 on every reconnect — but turnStartWordEndSec
      // is a cutoff meant to catch trailing finalizations from an already-committed exchange (see its
      // own comment), and if it's left at its old value from the PREVIOUS connection after a
      // reconnect, every real word in the new connection looks like it's "before the cutoff" and gets
      // silently ignored forever (until the new connection's own clock organically grows past the
      // stale value, which can take a long time or never happen if it reconnects again first).
      // Observed live: a full utterance ("Hi. What's going on?") repeated for seconds, completely
      // ignored, right after an unexpected reconnect. Must reset alongside sttStreamStartAt, for the
      // same reason — both are meaningless carried over from a dead connection.
      turnStartWordEndSec = 0;
      log("[stt] persistent connection opened — will not be torn down between turns");
      resolve();
    });
    socket.addEventListener("close", (e) => {
      sttReady = false;
      if (!live || sttSocket !== socket) return; // deliberate shutdown, or already superseded by a newer reconnect — nothing to do
      sttUnexpectedCloseStreak++;
      if (sttUnexpectedCloseStreak > 5) {
        log(`[stt] persistent connection closed unexpectedly ${sttUnexpectedCloseStreak}x in a row — stopping instead of looping (check mic permission / DEEPGRAM_API_KEY)`);
        stopConversation();
        return;
      }
      log(`[stt] persistent connection closed unexpectedly (code=${e.code}) — reconnecting in 1s`);
      sttReconnectTimer = setTimeout(() => {
        if (live) connectStt();
      }, 1000);
    });
    socket.addEventListener("error", () => console.error("[stt] socket error"));
    socket.addEventListener("message", handleSttMessage);
  });
}

// Converts a Float32 [-1, 1] audio buffer into little-endian PCM16 bytes — the raw format
// server.js's /stt proxy expects when `encoding`/`sample_rate` are present in the query string
// (see server.js's own comment: this is the same contract BroBackgroundService.kt's native
// AudioRecord path and ui/wakeword-test's ScriptProcessorNode path already use).
function floatTo16BitPCM(float32) {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

// Opens the ONE raw-PCM mic pipeline for the whole conversation session — own AudioContext at
// Deepgram's expected 16kHz (ScriptProcessorNode technique). Sends REAL mic audio to sttSocket
// continuously, including while the assistant itself is talking — that's deliberate, and a real
// tradeoff: it's what lets an interruption (see interruptSpeaking) actually reach Deepgram at all.
// The old design sent all-zero silence during assistantSpeaking specifically to avoid the assistant
// ever hearing its own voice (same reasoning BroBackgroundService.kt's `ttsMuted` still uses on
// Android) — that's safer but makes barge-in impossible, since Deepgram never gets a chance to
// transcribe anything while a reply is playing. Leaning on the browser's own acoustic echo
// cancellation (`echoCancellation: true` below) to keep the assistant's own audio from being
// transcribed as if it were the person talking; this is a real, imperfect tradeoff, not a
// guarantee — a headset or physically separated mic/speakers will do much better than a laptop's
// built-in mic+speakers picking each other up.
async function startConvoMic() {
  convoMicStream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  convoAudioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: CONVO_SAMPLE_RATE });
  convoSourceNode = convoAudioCtx.createMediaStreamSource(convoMicStream);
  convoProcessorNode = convoAudioCtx.createScriptProcessor(4096, 1, 1);
  convoProcessorNode.onaudioprocess = (e) => {
    if (!sttReady || sttSocket?.readyState !== WebSocket.OPEN) return;
    const input = e.inputBuffer.getChannelData(0);
    sttSocket.send(floatTo16BitPCM(input));
  };
  convoSourceNode.connect(convoProcessorNode);
  convoProcessorNode.connect(convoAudioCtx.destination); // required by some browsers to keep the node alive; silent (no gain change to output)
}

// Resets the per-exchange state so the next thing said starts a clean transcript — called once at
// conversation start and again right after every commit, so the transcript is already fresh
// whether the next real content is a genuine reply after TTS finishes, or a barge-in interruption
// arriving mid-playback (see interruptSpeaking) — there's no more "socket/recorder" to (re)create
// the way the old per-turn design needed.
function beginListening() {
  turnGen++;
  turnStartWordEndSec = lastWordEndSec; // cutoff for the NEXT exchange — anything at or before this belongs to the one just ending (see its own declaration)
  transcript = "";
  interimText = "";
  turnEnding = false;
  lastWordEndSec = 0;
  checkpointGen = 0;
  inFlightMessageId = null;
  lastCheckpointedText = "";
  segmentStart = 0;
  consideredStart = 0;
  liveUserBubbleEl = null;
  userTurnActive = false; // nothing said yet this exchange — set true the moment real speech starts (see handleSttMessage)
  setStatus("🎤 listening…", "listening");
  armQuietTimer(QUIET_MS);
}

// Fires a checkpoint on whatever's been said once QUIET_MS passes with no NEW word (interim or
// final) — see QUIET_MS's own comment for why this replaced gating on is_final/speech_final
// directly. Also doubles as the "Deepgram never sent speech_final at all" catch-all the old design
// needed (background noise right after real speech can apparently break its own endpointing,
// trailing into empty alt="" forever) — that's not a special case anymore, just the normal path:
// `transcript`/`interimText` already have whatever was actually said, checkpointed the same way
// regardless of why nothing NEW showed up. If there's genuinely nothing pending, this is a no-op
// (still always listening either way, nothing to "give up" on since there's no wake word to drop
// back to).
// `myTimerGen`/`myTurnGen` pin this specific timer instance to the current checkpointGen/turnGen at
// the moment it's armed — if a real new checkpoint (or a whole new exchange) starts before it
// fires, one of those moves past it and it silently no-ops instead of firing stale.
function armQuietTimer(ms) {
  clearTimeout(silenceTimer);
  const myTimerGen = checkpointGen;
  const myTurnGen = turnGen;
  silenceTimer = setTimeout(() => {
    if (checkpointGen !== myTimerGen || turnEnding || myTurnGen !== turnGen) return;

    const leftover = (transcript.slice(consideredStart) + " " + interimText).trim();
    if (leftover) {
      log(`[turntaking] nothing NEW said within ${ms}ms, but "${leftover}" was already captured — checkpointing it`);
      handleCheckpoint(performance.now());
      return;
    }

    // Genuinely nothing pending — just a quiet moment. Discard whatever partial mumble never
    // finalized and mark the exchange as not-actively-mid-speech (safe for a deferred proactive
    // message to interrupt now) — but skip the actual armNextTurn() call while the assistant is
    // mid-reply (beginListening() re-arms this timer immediately at commit, before TTS playback
    // even starts, so this CAN fire while assistantSpeaking is true): handleMainReplyMessage
    // already calls armNextTurn() itself right after that reply finishes playing, so firing it here
    // too would risk delivering a deferred proactive message or sending client_idle mid-speech.
    discardBubble(liveUserBubbleEl, "gave up — nothing more was said");
    userTurnActive = false;
    if (!assistantSpeaking) armNextTurn();
  }, ms);
}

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

// The persistent sttSocket's one "message" handler for the whole session (see connectStt) — where
// the old design had a fresh closure-scoped handler per turn, this now runs continuously for the
// entire always-listening session, gated only on `turnEnding` (already-committing this exchange).
function handleSttMessage(event) {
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
  // silence-wait is currently a single DERIVED number (sttStreamStartAt + lastWordEndSec vs. when
  // speech_final arrived); this shows the real messages behind it, so we can see directly whether
  // a long silence-wait is Deepgram genuinely taking a long time to decide you're done, or
  // something arriving late/out of order that the derived number would otherwise hide.
  log(`[stt][diag] type=${msg.type ?? "Results"} is_final=${msg.is_final ?? "-"} speech_final=${msg.speech_final ?? "-"} alt="${msg.channel?.alternatives?.[0]?.transcript ?? ""}"`);

  if (turnEnding) return; // already committing this exchange — nothing more to process until beginListening() resets

  const alt = msg.channel?.alternatives?.[0]?.transcript;
  if (alt) {
    // Trailing content from an exchange we've ALREADY moved past — a checkpoint can fire and commit
    // on QUIET_MS before Deepgram itself ever finalizes that segment, so its real finalization can
    // still arrive after beginListening() has reset for the next exchange. See turnStartWordEndSec's
    // own comment for why this is a fixed per-exchange cutoff, not something updated mid-exchange.
    if (words?.length && words[words.length - 1].end <= turnStartWordEndSec + 0.01) {
      log(`[turntaking][diag] ignoring trailing content from the previous exchange: "${alt}"`);
      return;
    }

    // Barge-in: genuinely new speech arrived while the assistant was still talking — cut it off
    // right now, before doing anything else with this content. Whatever's said falls straight
    // through into the normal handling below (transcript/interimText, quiet timer, eventual
    // checkpoint) as if it were any other turn — beginListening() already reset that state back at
    // commit time, before TTS even started, so there's nothing stale left over to clear here.
    if (assistantSpeaking) interruptSpeaking();

    userTurnActive = true; // actively mid-speech right now — holds off any proactive interruption (see routeBridgeMessage) until this resolves

    if (msg.is_final) {
      transcript = transcript ? `${transcript} ${alt}` : alt;
      interimText = ""; // this segment just finalized into `transcript` — nothing left to preview
      renderUserBubble("");
    } else {
      interimText = alt; // Deepgram's interim transcript is cumulative per segment, not a delta — safe to just overwrite
      renderUserBubble(alt);
    }

    // Any NEW content at all — interim or final — means the person is still talking (or just
    // finished a segment): supersede whatever checkpoint's currently in flight (their words moved
    // on since it was sent) and push the quiet timer back out. Confirmed directly as a real bug, by
    // request, on the interim side of this: waiting for interim text to itself become a new
    // speech_final before superseding a pending checkpoint left a real gap — a whole word ("if")
    // showed up live on screen while an EARLIER reply was still allowed to finish and get spoken,
    // because nothing had told it to abort yet.
    if (!turnEnding) {
      if (inFlightMessageId) {
        cancelInFlightMainAgentCall(inFlightMessageId);
        inFlightMessageId = null;
        checkpointGen++;
      }
      // In endpointing mode this is just the fallback (Deepgram never sends another is_final for
      // trailing leftover content) — the real trigger is the is_final check below, fired directly
      // off Deepgram's own decision instead of this local clock. Same QUIET_MS either way now.
      armQuietTimer(QUIET_MS);
    }
  }

  // Endpointing mode only: trigger a checkpoint the instant Deepgram itself marks this is_final,
  // same as the pre-QUIET_MS design. Deliberately OUTSIDE the `if (alt)` block above and unguarded
  // on `alt` being truthy — Deepgram can send an is_final with an empty transcript (silence/noise
  // right after real speech), and that's still a legitimate moment to check for pending leftover
  // content via handleCheckpoint's own `if (!text) return` guard, not something to skip here.
  if (isEndpointingMode() && !turnEnding && msg.is_final) {
    handleCheckpoint(performance.now());
  }
}

// Called by armQuietTimer once QUIET_MS passes with no new word — may fire several times for what
// turns out to be ONE sentence (each time a mid-thought pause happens to run long enough).
//
// Speculative-commit scheme: fire /chat-test immediately on the current transcript, but do NOT
// silence the mic pipeline — keep listening. `checkpointGen` identifies which "attempt" this call
// is; if the person keeps talking, handleSttMessage keeps growing `transcript` and the NEXT
// speech_final calls handleCheckpoint again, which bumps checkpointGen (superseding this one) and
// aborts this call's in-flight fetch. When a call's own reply actually comes back, it checks
// whether it's still the current checkpoint — if a newer one has already started, the person kept
// talking while this reply was being generated, so it's silently discarded and folded into
// whatever the newer attempt is doing instead of being spoken. Only a checkpoint that's STILL
// current when its reply arrives actually commits: resets for the next exchange (beginListening)
// and speaks the reply — the mic itself never actually stops, not even while that reply plays back
// (see interruptSpeaking for what happens if real speech arrives during it).
//
// `turnEndAt`: performance.now() at the moment speech_final actually arrived — captured by the
// caller right as the message comes in, not re-read in here after the `await`s below, so the
// silence-wait measurement isn't polluted by this function's own (synchronous, but still real)
// startup cost.
async function handleCheckpoint(turnEndAt) {
  const myGen = turnGen; // this turn's identity — for the staleness check inside the async callback below

  // Once ANY checkpoint has started actually committing (turnEnding flips true synchronously,
  // right below, the instant it decides to commit), no new checkpoint may start, full stop.
  // Without this guard there's a real race: a checkpoint's commit can pass its staleness check and
  // set turnEnding, then yield control back to the event loop (an await further down) — if a NEW
  // speech_final arrives in that exact window, a second handleCheckpoint call could pass ITS OWN
  // staleness checks (checkpointGen/turnGen haven't moved from its perspective) and independently
  // commit too, both replies getting spoken. Confirmed directly: this is what "starts speaking
  // twice" plus "I spoke but it didn't catch it" was — a speech_final landing in that gap got
  // silently dropped instead of folded in, and in some runs the second checkpoint caught up and
  // also spoke.
  if (turnEnding) return;

  // Combine whatever's actually finalized (`transcript`) with whatever's still just a live guess
  // (`interimText`) to build THIS checkpoint's text — deliberately NOT merged into `transcript`
  // itself. That's what lets a checkpoint fire on QUIET_MS without waiting for Deepgram to mark
  // anything is_final (see QUIET_MS's own comment), without the bug that approach had at first:
  // Deepgram's interim guess for a still-open segment is CUMULATIVE (each update restates the whole
  // segment, not just the new delta), so permanently folding it into `transcript` meant every LATER
  // interim update for that same still-open segment (routine — Deepgram's own update cadence can
  // exceed QUIET_MS even mid-sentence) got appended on top of what was already folded in, instead of
  // replacing it. `transcript` only ever grows from a real is_final now, exactly like before QUIET_MS
  // existed; `interimText` is simply overwritten by each new interim update either way.
  const text = (transcript.slice(consideredStart) + (interimText ? ` ${interimText}` : "")).trim(); // consideredStart usually 0 (full growing transcript) — see its own declaration for the one exception
  log(`[turntaking][diag] checkpoint text built: consideredStart=${consideredStart}, transcript.length=${transcript.length}, text="${text}"`);
  if (!text) return; // nothing said yet — false alarm, stay in this same listening turn
  clearTimeout(silenceTimer); // real speech happened — the "gave up, nothing was said" path no longer applies to this turn
  // Guards against firing a redundant checkpoint on text that hasn't actually changed since the
  // last attempt — e.g. the quiet timer's own leftover-checkpoint fallback (armQuietTimer) can call
  // in here more than once for the same already-checkpointed content if it gets re-armed and fires
  // again before a reply lands. Confirmed directly as a real bug, by request: without this guard,
  // a content-unchanged repeat still passes the check above and goes on to abort whatever
  // LEGITIMATE checkpoint is currently in flight (below) and restart an identical, redundant one —
  // and if that repeats before a fetch can finish, each repeat re-aborts the last, live-locking the
  // exchange on "thinking…" forever with nothing ever spoken. Only start a new checkpoint if the
  // text has actually grown since the last attempt — a repeat with identical text is a no-op, let
  // whatever's in flight finish.
  if (text === lastCheckpointedText) return;
  lastCheckpointedText = text;
  renderUserBubble(""); // final render of this segment's text before freezing it below

  // Freeze the current live bubble as THIS checkpoint's own bubble — captured now, before we even
  // know whether it'll be superseded/discarded or committed, so every exit path below has a
  // reference to fade (with a reason — see discardBubble) if it doesn't pan out. Its content is
  // expanded to `text` (the FULL transcript-so-far, what's actually being sent to the model this
  // checkpoint) rather than left at whatever delta it had been showing live — per request, this
  // bubble is specifically "what's being considered in the new llm call," not just the newest
  // fragment. `segmentStart` advances so anything said next starts a fresh (delta-only, clean)
  // bubble instead of re-showing text this one already covers.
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
  // (sttStreamStartAt + Deepgram's own audio-relative last_word_end) vs. when speech_final actually
  // arrived. This is mostly server.js's configured endpointing=500 (Deepgram won't finalize
  // before ~500ms of silence) plus real network/processing overhead on top. Diagnostics only —
  // no chat/TTS-stage timing to add it to anymore now that a real task's own timing (which can
  // legitimately take a long time) isn't something to lump into one latency number.
  const silenceWaitMs = Math.round(turnEndAt - (sttStreamStartAt + lastWordEndSec * 1000));
  log(`[latency] silence-wait: ${silenceWaitMs}ms`); // diagnostics only

  setStatus(checkpointGen > 1 ? "thinking… (still listening)" : "thinking…", "thinking");

  // Speculative-commit, same trick this file always used for /chat-test: fire the main-agent
  // call right now, but do NOT silence the mic — keep listening. If more speech shows up before a
  // reply comes back, the interim-speech handler in handleSttMessage cancels this exact call
  // (server-side abort — see server.js/mainAgentTurn's own comment on what that does and doesn't
  // protect against) and the next speech_final starts a fresh checkpoint on the fuller transcript.
  // Only a reply that's STILL current when it arrives — checked inside the callback below, since
  // it can land well after this function returns — actually commits: resets for the next exchange
  // (beginListening) and hands off to handleMainReplyMessage.
  //
  // directednessCheckNeeded is FALSE now — no longer asking the server to judge whether this was
  // even directed at the assistant. Confirmed directly as a real, measured tradeoff: on the actual
  // phone app, "is this for me" is answered by hardware (proximity — are you actually holding it
  // up), so the LLM never has to guess; this browser harness has no such signal, and asking the
  // model to guess in its place was a net loss on both fronts — turned on, it added several extra
  // seconds of latency on ambiguous input (the model visibly second-guessing itself at length) and,
  // when turned OFF entirely as an experiment, made the model commit to real actions (spawning an
  // actual background thread) on the exact same ambiguous input instead of just declining. Given
  // every checkpoint here only ever fires from a real, deliberate utterance during an active
  // conversation session (not ambient room audio the way a real always-on phone would pick up),
  // treating everything as directed is the better default for THIS harness specifically. The
  // NOT_FOR_ME handling below stays in place regardless — the model can still emit it unprompted
  // even without asking (confirmed directly: it has), so this is a hint that lowers the odds it
  // second-guesses itself, not a hard guarantee it never will.
  pendingMainAgentCallbacks.set(myId, { bubbleEl: myBubbleEl, callback: (msg) => {
    pendingMainAgentCallbacks.delete(myId);
    if (myCheckpoint !== checkpointGen || myGen !== turnGen) {
      // A newer checkpoint (or a whole new turn) already took over — this reply answers a
      // sentence that's no longer complete, or a turn that's already moot. Discard silently.
      // In practice this branch rarely fires now that cancelInFlightMainAgentCall fades the
      // bubble immediately on supersede — this is just the fallback for whatever narrow race lets
      // a reply arrive anyway (see its own comment).
      discardBubble(myBubbleEl, "superseded — you kept talking");
      return;
    }
    if (inFlightMessageId === myId) inFlightMessageId = null;

    if (msg.type === "main_reply" && msg.reply?.trim() === NOT_FOR_ME) {
      // Not directed at the assistant — no reason to silence the mic for this at all, same as a
      // superseded checkpoint: discard and keep listening — the pipeline was never touched either
      // way, since nothing here ever gates on anything but assistantSpeaking now.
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
      // Also drop any live interim content this rejected checkpoint included — it was part of
      // `text` (see the combination above) but never entered `transcript`, so consideredStart alone
      // doesn't cover it. If Deepgram's still-open segment continues with more words after this,
      // its next interim update will restate the rejected prefix too (that's an accepted, narrow
      // edge case — the alternative is holding onto partial interim state indefinitely).
      interimText = "";
      log(`[turntaking][diag] consideredStart advanced to ${consideredStart} (past rejected text)`);
      log(`[turntaking] main agent judged this wasn't directed at it — staying silent, still listening`);
      discardBubble(myBubbleEl, "not directed at the assistant");
      armQuietTimer(QUIET_MS);
      return;
    }

    // This IS the call that actually won — real commit point, so this is the one place `history`
    // gains a user entry for it (see sendToMainAgent's own comment on why it doesn't push itself).
    history.push({ role: "user", content: text });
    turnEnding = true; // synchronous — blocks any new checkpoint from starting, effective immediately
    if (myBubbleEl) myBubbleEl.classList.remove("live"); // this IS the committed exchange — stays solid, no discard
    beginListening(); // reset immediately for the next exchange — real audio stays gated off by assistantSpeaking during the reply's own TTS playback regardless
    handleMainReplyMessage(msg).catch((e) => console.error(`[bridge] handling main_reply failed: ${e.stack || e}`));
  } });

  sendToMainAgent(text, false, myId);
  // No armNextTurn() here — this checkpoint stays "live" (mic still open) until its own callback
  // above fires, whether that's a real commit or a silent discard-by-supersession.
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
  activeAudioEl = audio; // exposed so interruptSpeaking() can pause it from outside this call
  const playbackEnded = new Promise((resolve) => {
    audio.onended = resolve;
    audio.onerror = resolve;
    // A manual pause() (interruptSpeaking) never fires 'ended'/'error' — without this, an
    // interruption mid-playback would leave this promise (and sayAndWait's own `await speak(...)`)
    // hanging forever. The abort also cancels the fetch itself if still streaming.
    signal?.addEventListener("abort", () => resolve(), { once: true });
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
    activeAudioEl = audio; // exposed so interruptSpeaking() can pause it from outside this call
    audio.onended = resolve;
    audio.onerror = resolve;
    signal?.addEventListener("abort", () => resolve(), { once: true }); // see speakStreamed's own comment — pause() alone never fires 'ended'
    audio.play().catch(resolve);
  });
  URL.revokeObjectURL(url);
  return { firstByteMs: totalMs, totalMs, playStartedAt, streamed: false };
}

// Called after every exchange ends, one way or another (reply spoken, TTS failed after commit,
// gave up on silence with nothing pending). No wake word to re-arm anymore — the mic is already
// back to real-listening the instant assistantSpeaking clears (see startConvoMic), so this is only
// responsible for: delivering a proactive message that was held back while the user was mid-turn
// or the assistant was talking, or, if nothing's waiting, telling the server it's genuinely safe to
// surface the next queued background update now (agent.js's clientIdle/maybeSurfaceNow), rather
// than guessing with a timer — that's what used to let several finished tasks' updates fire back to
// back, a few seconds apart regardless of whether there was ever a real reply in between. Calls
// handleBridgeMessage directly (not routeBridgeMessage) for a deferred proactive — it already went
// through the defer check once, when it first arrived; re-checking here would just defer it again
// forever, since userTurnActive only flips false once this function is already running.
function armNextTurn() {
  if (!live) { setStatus("idle"); return; }
  if (pendingProactive) {
    const next = pendingProactive;
    pendingProactive = null;
    log(`[defer] exchange ended — delivering held ${next.type}`);
    handleBridgeMessage(next).catch((e) => console.error(`[bridge] handling deferred "${next.type}" failed: ${e.stack || e}`));
    return;
  }
  if (bridgeSocket?.readyState === WebSocket.OPEN) bridgeSocket.send(JSON.stringify({ type: "client_idle" }));
  setStatus("🎤 listening…", "listening");
}
