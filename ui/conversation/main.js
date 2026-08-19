// Continuous voice conversation: press "Start conversation" once, then just talk. Each time you
// stop talking, Deepgram's own speech_final (server.js's /stt asks for endpointing=500 — see
// server.js's comment on that) tells us the turn MIGHT be over, we speculatively kick off
// /chat-test right then — but the mic stays open. If more speech shows up before that reply comes
// back, the reply is discarded (its /chat-test request is aborted outright) and the new words get
// folded onto the growing sentence instead, re-triggering the same speculative check on the next
// pause. Only once a reply comes back with nothing new said in the meantime does it actually get
// spoken and the turn close out. This is what makes reacting to speech_final (noisier, but lower
// latency, than the separate UtteranceEnd message — see below) safe to use directly: a false
// "they're done" doesn't cut anyone off, it just gets silently thrown away and re-tried. No
// push-to-talk, no wake word, no tasks/tools/communicator — just the two things asked for: notice
// when the person stops talking, and respond back.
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

function setStatus(text) {
  statusEl.textContent = text;
}

function log(msg) {
  // Timestamped (ms precision) — this is the debug trail for exactly when things happen
  // (audio.play() calls, fold-in discards, etc.), so precision matters more than tidiness here.
  const ts = new Date().toISOString().slice(11, 23);
  const line = `[${ts}] ${msg}`;
  console.log(line);
  if (!logEl) return;
  logEl.textContent += line + "\n";
  logEl.scrollTop = logEl.scrollHeight;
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
  setStatus("listening…");

  const wsBase = apiBase.replace(/^http/, "ws");
  const socket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}`);
  sttSocket = socket; // for stopConversation()'s external shutdown only — never read back in here

  let recorder = null;
  let checkpointGen = 0; // bumped on every speech_final within this one turn — see handleCheckpoint
  let chatAbortController = null; // aborts a still-in-flight /chat-test call superseded by more speech

  // --- Live user bubble: renders directly in the turns list as you talk, instead of only
  // appearing once the turn commits. `checkpointBoundaries` records transcript.length at every
  // speech_final (every handleCheckpoint attempt, superseded or not) — rendering just splits
  // `transcript` at those points and drops a pause marker between segments. This falls out
  // correctly with no extra bookkeeping: if a boundary turns out to be the LAST thing said (that
  // checkpoint actually commits), there's no text after it, so no trailing marker ever renders;
  // a marker only ever appears once speech is confirmed to have continued past that point — i.e.
  // exactly, and only, on a real fold-in.
  let checkpointBoundaries = [];
  let liveUserBubbleEl = null;
  function renderUserBubble(interimText) {
    if (!transcript && !interimText) return;
    if (!liveUserBubbleEl) {
      liveUserBubbleEl = document.createElement("div");
      liveUserBubbleEl.className = "turn user live";
      liveUserBubbleEl.innerHTML = `<div class="label">user</div><div class="text"></div>`;
      turnsEl.appendChild(liveUserBubbleEl);
    }
    const segs = [];
    let start = 0;
    for (const b of checkpointBoundaries) {
      if (b > start && b <= transcript.length) {
        segs.push(escapeHtml(transcript.slice(start, b).trim()));
        start = b;
      }
    }
    const tail = transcript.slice(start).trim();
    if (tail) segs.push(escapeHtml(tail));
    let html = segs.join(' <span class="pause-marker">⏸ pause, continued…</span> ');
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
        if (!turnEnding && chatAbortController) {
          chatAbortController.abort();
          checkpointGen++;
        }
        renderUserBubble(alt);
      }
    }

    // speech_final (only ever set on a Results message, and implies is_final) is Deepgram's OWN
    // endpointing-based "this thought MIGHT be done" signal — reacting to it directly instead of
    // waiting for the separate UtteranceEnd message, for lower latency. It's noisier than
    // UtteranceEnd (can fire on a quick word-boundary pause or background noise), which is exactly
    // why this doesn't commit to anything yet — see handleCheckpoint below.
    if (msg.speech_final) {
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
    const text = transcript.trim();
    if (!text) return; // nothing said yet — false alarm, stay in this same listening turn

    // Record this attempt's boundary for the live bubble's fold markers (see renderUserBubble) —
    // recorded unconditionally, before we even know whether this checkpoint will be superseded.
    // Harmless either way: if this turns out to be the LAST checkpoint (the one that commits),
    // there's no text after this boundary, so the render function naturally shows no marker there.
    checkpointBoundaries.push(text.length);
    renderUserBubble("");

    if (chatAbortController) chatAbortController.abort(); // supersede any earlier still-in-flight attempt
    const myCheckpoint = ++checkpointGen;
    const myController = new AbortController();
    chatAbortController = myController;

    // The actual "notices when I stop talking" latency: estimated wall-clock time of the last word
    // (turnStartAt + Deepgram's own audio-relative last_word_end) vs. when speech_final actually
    // arrived. This is mostly server.js's configured endpointing=500 (Deepgram won't finalize
    // before ~500ms of silence) plus real network/processing overhead on top. Only meaningful (and
    // only logged) for whichever checkpoint actually ends up committing below.
    const estimatedLastWordAt = turnStartAt + lastWordEndSec * 1000;
    const silenceWaitMs = Math.round(turnEndAt - estimatedLastWordAt);

    setStatus(checkpointGen > 1 ? "thinking… (still listening)" : "thinking…");

    let reply, chatMs, serverMs;
    const t0 = performance.now();
    try {
      const res = await fetch(`${apiBase}/chat-test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: sessionToken, message: text, history }),
        signal: myController.signal,
      });
      if (!res.ok) throw new Error(`/chat-test -> ${res.status}`);
      const data = await res.json();
      reply = data.reply;
      serverMs = data.ms; // model-only time reported by the server, excludes network round trip
      chatMs = Math.round(performance.now() - t0);
    } catch (e) {
      if (e.name === "AbortError") return; // superseded by more speech — a newer checkpoint has already taken over
      console.error(`[chat] failed: ${e}`);
      if (myCheckpoint === checkpointGen) setStatus("chat failed");
      return;
    }

    // Reply came back clean, but did the person keep talking WHILE we were waiting on it? If a
    // newer checkpoint has already started, this reply answers a sentence that's no longer
    // complete — discard it silently and let the newer attempt (already in flight, or about to be
    // triggered by the next speech_final) handle the real, fuller sentence instead.
    if (myCheckpoint !== checkpointGen) {
      log(`[chat] reply arrived but more was said in the meantime — discarded, folded into the growing sentence`);
      return;
    }
    // Rarer edge case: the STT socket itself died and reconnected (see the "close" handler above)
    // while this checkpoint's /chat-test call was still in flight — that reconnect starts an
    // entirely new turn with its own checkpointGen, so the check above wouldn't catch it. myGen
    // pins this checkpoint to the turn it actually belongs to.
    if (myGen !== turnGen) return;

    // Chat text is ready, but DON'T stop listening yet — TTS generation still takes real time
    // (this was the actual bug: committing right here meant the mic went dead for the whole TTS
    // window too, not just the chat call, so speech during TTS generation had no chance to fold
    // in). Speculatively generate the audio too, still listening throughout; `onReadyToPlay` below
    // is only called by speak() right before it would actually start playing — one last staleness
    // check, and only THEN do we actually stop the recorder/close the socket. If more speech comes
    // in even during TTS generation, `onReadyToPlay` returns false, speak() throws a cancellation
    // (not a real failure — no fallback, no log-as-error) and this checkpoint is discarded exactly
    // like a chat-stage supersede.
    let drainMs = null;
    let committed = false; // true once onReadyToPlay decided to commit — tells the catch block below whether it needs to recover by opening a fresh turn, or whether this turn's listening is still alive and needs no recovery at all
    let onReadyToPlayCalled = false, onReadyToPlayResult = null; // idempotency guard — speak()'s fallback (speakStreamed fails mid-stream AFTER already committing, falls back to speakBuffered) must not re-run the commit side effects a second time
    // DELIBERATELY not awaiting recorder.stop()/socket.close() before returning — that was the
    // actual bug (confirmed directly, by request): listening was being cut BEFORE audio.play() was
    // even called, by however long that teardown took, not AT the moment speaking starts. The
    // staleness check + turnEnding flip below are synchronous (return immediately, no real delay),
    // so speakStreamed calls audio.play() essentially the same instant this returns; the actual mic
    // teardown runs in the background afterward, never gating when playback begins.
    const onReadyToPlay = () => {
      if (onReadyToPlayCalled) return onReadyToPlayResult;
      onReadyToPlayCalled = true;
      if (myCheckpoint !== checkpointGen || myGen !== turnGen) return (onReadyToPlayResult = false); // superseded during TTS generation — don't play
      turnEnding = true; // synchronous — blocks any new checkpoint from starting, effective immediately
      renderUserBubble(""); // finalize the live bubble — no more updates coming for this turn
      liveUserBubbleEl?.classList.remove("live");
      history.push({ role: "user", content: text });
      history.push({ role: "assistant", content: reply });
      addTurn("assistant", reply);
      committed = true;
      (async () => { // background teardown — not awaited, never delays audio.play()
        await new Promise((resolve) => {
          if (!recorder || recorder.state === "inactive") { resolve(); return; }
          recorder.addEventListener("stop", resolve, { once: true });
          recorder.stop();
        });
        if (socket.readyState === WebSocket.OPEN) socket.close();
        drainMs = Math.round(performance.now() - turnEndAt);
      })();
      return (onReadyToPlayResult = true);
    };

    setStatus("generating voice…"); // NOT "speaking" yet — this is well before audio.play() is ever called; see onPlayStart below for the real signal
    // Debug signal for exactly when audio.play() is invoked, per request — this is the one moment
    // that actually matters for "did listening stop at the right time," so it gets its own explicit
    // marker distinct from every other status change.
    const onPlayStart = () => {
      setStatus("🔊 SPEAKING (audio.play() called)");
      log(`🔊 audio.play() called`);
    };
    try {
      const { firstByteMs, totalMs, playStartedAt, streamed } = await speak(reply, myController.signal, onReadyToPlay, onPlayStart);
      const timeToFirstAudioMs = Math.round(playStartedAt - estimatedLastWordAt);

      log(
        `[latency] silence-wait: ${silenceWaitMs}ms · stt-drain: ${drainMs}ms · ` +
        `chat: ${chatMs}ms (model ${serverMs}ms) · voice-gen first-byte: ${firstByteMs}ms ` +
        `(full ${totalMs}ms${streamed ? "" : ", not streamed"}) · ` +
        `total (last word → speaking starts): ${timeToFirstAudioMs}ms` +
        (checkpointGen > 1 ? ` · (${checkpointGen} speech_final checkpoints this turn)` : "")
      );
    } catch (e) {
      if (e.cancelled) {
        log(`[tts] reply generated but more was said before it started playing — discarded, folded into the growing sentence`);
        return;
      }
      if (e.name === "AbortError") return; // TTS network request itself was superseded — same as a chat-stage supersede, nothing to log
      console.error(`[tts] failed: ${e} — reply not spoken, text shown only`);
      // If we'd already committed (mic stopped/socket closed) before this failure, this turn's
      // listening is genuinely dead now — recover by opening a fresh one. If we hadn't committed
      // yet, the original socket/recorder are still alive and listening, so there's nothing to
      // recover — starting a new turn on top would just create a duplicate, live listenOneTurn().
      if (committed && live) listenOneTurn();
      return;
    }

    setStatus(live ? "listening…" : "idle");
    if (live) listenOneTurn(); // next turn, automatically — no button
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
  const res = await fetch(`${apiBase}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: sessionToken, text }),
    signal,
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
  const res = await fetch(`${apiBase}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: sessionToken, text }),
    signal,
  });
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
