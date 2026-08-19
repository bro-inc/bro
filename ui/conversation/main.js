// Continuous voice conversation: press "Start conversation" once, then just talk. Each time you
// stop talking, Deepgram's own speech_final (server.js's /stt asks for endpointing=500 — see
// server.js's comment on that) tells us the turn is over, we send the accumulated transcript to
// /chat-test, speak the reply via /tts, then automatically start listening again for the next
// turn. No push-to-talk, no wake word, no tasks/tools/communicator — just the two things asked
// for: notice when the person stops talking, and respond back.
// Deliberately using speech_final directly rather than the separate UtteranceEnd message (an
// earlier version of this file used UtteranceEnd, same choice ui/wakeword-test's checkPause makes)
// — trying the simpler, lower-latency signal on purpose. The known tradeoff: speech_final can fire
// on a quick word-boundary pause or background noise, not just genuine end-of-thought, so it's
// more prone to cutting someone off mid-sentence than UtteranceEnd was.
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
const partialEl = document.getElementById("partial");
const turnsEl = document.getElementById("turns");
const logEl = document.getElementById("log");

function setStatus(text) {
  statusEl.textContent = text;
}

function log(msg) {
  console.log(msg);
  if (!logEl) return;
  logEl.textContent += msg + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}

function addTurn(role, text) {
  const div = document.createElement("div");
  div.className = `turn ${role}`;
  div.innerHTML = `<div class="label">${role}</div><div>${text}</div>`;
  turnsEl.appendChild(div);
  turnsEl.scrollTop = turnsEl.scrollHeight;
}

let apiBase = "";
let sessionToken = null;
let history = []; // [{role, content}, ...] — matches agent.js's plainChat

resetBtn.addEventListener("click", () => {
  history = [];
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
    setStatus(`error: ${e.message}`);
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

  live = true;
  toggleBtn.textContent = "Stop conversation";
  toggleBtn.classList.add("live");
  listenOneTurn();
}

function stopConversation() {
  live = false;
  turnGen++; // any in-flight turn's handlers are now stale — live:false already stops reconnect, this just makes it explicit
  toggleBtn.textContent = "Start conversation";
  toggleBtn.classList.remove("live");
  setStatus("stopped");
  partialEl.textContent = "";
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
// (including finishTurnLocal) closes over these local bindings, never the shared `sttSocket`/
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
  setStatus("listening…");
  partialEl.textContent = "";

  const wsBase = apiBase.replace(/^http/, "ws");
  const socket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}`);
  sttSocket = socket; // for stopConversation()'s external shutdown only — never read back in here

  let recorder = null;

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
    if (turnEnding) return; // our own finishTurnLocal already closed this socket on purpose — not a failure
    if (myGen !== turnGen) return; // a newer turn already superseded this one — this is just its own belated close event, nothing to do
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

    const alt = msg.channel?.alternatives?.[0]?.transcript;
    if (alt) {
      if (msg.is_final) {
        transcript = transcript ? `${transcript} ${alt}` : alt;
        partialEl.textContent = "";
      } else {
        partialEl.textContent = alt;
      }
    }

    // speech_final (only ever set on a Results message, and implies is_final) is Deepgram's
    // OWN endpointing-based "this thought is done" signal — reacting to it directly instead of
    // waiting for the separate UtteranceEnd message. Trying this deliberately for lower latency;
    // the known risk (see server.js's comment on this same endpointing param, and
    // ui/wakeword-test's checkPause, which avoids this exact thing) is that speech_final can fire
    // on a quick word-boundary pause or background noise, not just genuine end-of-thought — worth
    // watching for premature cutoffs if this turns out too trigger-happy in practice.
    if (msg.speech_final) {
      finishTurnLocal(performance.now());
    }
  });

  socket.addEventListener("error", () => console.error("[stt] socket error"));

  // Called on speech_final. If nothing was actually said (mic open but silent, or only noise),
  // just keep listening in the same turn rather than round-tripping an empty message. Nested here
  // (rather than a top-level function) specifically so it closes over THIS turn's local `socket`/
  // `recorder` — see the big comment above listenOneTurn for why that matters.
  // `turnEndAt`: performance.now() at the moment speech_final actually arrived — captured by
  // the caller right as the message comes in, not re-read in here after the `await`s below, so the
  // silence-wait measurement isn't polluted by this function's own (synchronous, but still real)
  // startup cost.
  async function finishTurnLocal(turnEndAt) {
    if (turnEnding) return;
    const text = transcript.trim();
    if (!text) return; // false alarm — stay in this same listening turn
    turnEnding = true;

    // The actual "notices when I stop talking" latency: estimated wall-clock time of the last word
    // (turnStartAt + Deepgram's own audio-relative last_word_end) vs. when speech_final actually
    // arrived. This is mostly server.js's configured endpointing=500 (Deepgram won't finalize
    // before ~500ms of silence) plus real network/processing overhead on top.
    const estimatedLastWordAt = turnStartAt + lastWordEndSec * 1000;
    const silenceWaitMs = Math.round(turnEndAt - estimatedLastWordAt);

    setStatus("thinking…");
    partialEl.textContent = "";

    // Wait for MediaRecorder's real 'stop' event, then close immediately — no extra fixed delay.
    // The final 'dataavailable' (which our handler sends over THIS turn's own socket, not the
    // global) fires BEFORE 'stop', so the send is already queued by the time this resolves;
    // WebSocket.close() is a graceful close, it doesn't drop already-queued outgoing data — there's
    // nothing left to wait on.
    await new Promise((resolve) => {
      if (!recorder || recorder.state === "inactive") { resolve(); return; }
      recorder.addEventListener("stop", resolve, { once: true });
      recorder.stop();
    });
    if (socket.readyState === WebSocket.OPEN) socket.close();
    const drainMs = Math.round(performance.now() - turnEndAt);

    addTurn("user", text);
    history.push({ role: "user", content: text });

    await runChatAndSpeak(text, { estimatedLastWordAt, silenceWaitMs, drainMs });

    if (live) listenOneTurn(); // next turn, automatically — no button
  }
}

// --- Chat + TTS, with a full latency breakdown from "last word actually spoken" onward ---
async function runChatAndSpeak(text, { estimatedLastWordAt, silenceWaitMs, drainMs }) {
  let reply, chatMs, serverMs;
  const t0 = performance.now();
  try {
    const res = await fetch(`${apiBase}/chat-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, message: text, history: history.slice(0, -1) }),
    });
    if (!res.ok) throw new Error(`/chat-test -> ${res.status}`);
    const data = await res.json();
    reply = data.reply;
    serverMs = data.ms; // model-only time reported by the server, excludes network round trip
    chatMs = Math.round(performance.now() - t0);
  } catch (e) {
    console.error(`[chat] failed: ${e}`);
    setStatus("chat failed");
    return;
  }

  history.push({ role: "assistant", content: reply });
  addTurn("assistant", reply);

  setStatus("speaking…");
  try {
    const { firstByteMs, totalMs, playStartedAt, streamed } = await speak(reply);
    const timeToFirstAudioMs = Math.round(playStartedAt - estimatedLastWordAt);

    log(
      `[latency] silence-wait: ${silenceWaitMs}ms · stt-drain: ${drainMs}ms · ` +
      `chat: ${chatMs}ms (model ${serverMs}ms) · voice-gen first-byte: ${firstByteMs}ms ` +
      `(full ${totalMs}ms${streamed ? "" : ", not streamed"}) · ` +
      `total (last word → speaking starts): ${timeToFirstAudioMs}ms`
    );
  } catch (e) {
    console.error(`[tts] failed: ${e} — reply not spoken, text shown only`);
  }

  setStatus(live ? "listening…" : "idle");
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
async function speak(text) {
  const t1 = performance.now();
  const canStream = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported?.("audio/mpeg");

  if (canStream) {
    try {
      return await speakStreamed(text, t1);
    } catch (e) {
      console.error(`[tts] streaming playback failed (${e}) — falling back to full-buffer`);
    }
  }
  return await speakBuffered(text, t1);
}

async function speakStreamed(text, t1) {
  const res = await fetch(`${apiBase}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: sessionToken, text }),
  });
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

  let firstByteMs = null;
  let playStartedAt = null;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstByteMs === null) firstByteMs = Math.round(performance.now() - t1);
    await waitIdle();
    sourceBuffer.appendBuffer(value);
    if (playStartedAt === null) {
      playStartedAt = performance.now(); // start playing on the very first chunk, don't wait for more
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
async function speakBuffered(text, t1) {
  const res = await fetch(`${apiBase}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: sessionToken, text }),
  });
  if (!res.ok) throw new Error(`/tts -> ${res.status}`);
  const blob = await res.blob();
  const totalMs = Math.round(performance.now() - t1);
  const url = URL.createObjectURL(blob);
  const playStartedAt = performance.now();
  await new Promise((resolve) => {
    const audio = new Audio(url);
    audio.onended = resolve;
    audio.onerror = resolve;
    audio.play().catch(resolve);
  });
  URL.revokeObjectURL(url);
  return { firstByteMs: totalMs, totalMs, playStartedAt, streamed: false };
}
