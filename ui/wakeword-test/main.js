// Mirrors ui/ios/App/App/WakeWordDetector.swift's pipeline exactly (same models, same shapes,
// same buffer sizes) so a scoring bug can be iterated on in the browser — reload the page,
// change a constant, refresh — instead of a full Xcode rebuild-and-reinstall cycle.
//
// Pipeline per 80ms (1280-sample) chunk @ 16kHz:
//   1. melspectrogram.onnx on the last 1760 raw samples (1280 new + 480 lookback) -> 8 new
//      32-bin mel rows, transformed by x/10+2.
//   2. embedding_model.onnx on the last 76 accumulated mel rows -> one 96-dim embedding.
//   3. hey_jarvis_v0.1.onnx on the last 16 accumulated embeddings -> one score in [0,1].

ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/";

const SAMPLE_RATE = 16000;
const CHUNK_SIZE = 1280;      // 80ms @ 16kHz
const MEL_LOOKBACK = 480;
const MEL_WINDOW = 76;
const EMBED_WINDOW = 16;
const MEL_BINS = 32;
const THRESHOLD = 0.5;
const MEL_BUFFER_CAP = 970;
const FEATURE_BUFFER_CAP = 120;

const logEl = document.getElementById("log");
const scoreEl = document.getElementById("score");
const barFillEl = document.getElementById("barFill");
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const apiBaseEl = document.getElementById("apiBase");
const statusEl = document.getElementById("status");

function setStatus(text) {
  statusEl.textContent = text;
}

function log(msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  logEl.textContent += line + "\n";
  logEl.scrollTop = logEl.scrollHeight;
  console.log(msg);
  // Also forwarded to server.js's /log (same mechanism ui/src/app.js's remoteLog() uses) so
  // every [stt]/[judge]/[speak]/[listen]/[bridge] line lands in the server's own terminal
  // output, not just this page's on-screen panel — readable directly (tail the server log)
  // instead of needing someone to paste the panel contents by hand. Fire-and-forget, never
  // throws; silently skipped before apiBase is set (module load, before start()).
  if (apiBase) {
    fetch(`${apiBase}/log`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: line }),
    }).catch(() => {});
  }
}

function stats(arr) {
  let min = Infinity, max = -Infinity, sum = 0;
  for (const v of arr) { if (v < min) min = v; if (v > max) max = v; sum += v; }
  return `min=${min.toFixed(3)} max=${max.toFixed(3)} mean=${(sum / arr.length).toFixed(3)}`;
}

// Serializes ALL voice interaction — top-level wake-word turns AND incoming bridge questions from
// whichever background tasks happen to be running — through one queue, so only one speak/listen
// cycle ever runs at a time no matter how many concurrent tasks might need an answer at once.
// Wake-word capture is only active while this queue is empty; draining it takes over the mic for
// its duration (including everything a turn recursively triggers, e.g. a follow-up window) and
// hands it back the moment every queued item is done.
//
// Deliberately declared THIS early (right after the core log()/setStatus() helpers, well before
// anything DOM/network/model-related that could throw) — confirmed directly this matters: an
// earlier version had this block much further down the file, after a bunch of other top-level
// code (DOM lookups, etc.). A synchronous throw anywhere between here and there during initial
// script load would leave voiceQueue/voiceBusy sitting in the temporal dead zone forever, since a
// `let`'s initializer only runs if execution actually reaches that line — and the FIRST thing to
// touch either of them is enqueueVoiceWork(), called the instant the wake word triggers. The
// failure mode is exactly as silent as it sounds: wake-word detection keeps scoring/triggering
// fine (that code runs earlier and doesn't touch this), but enqueueVoiceWork() throws a
// ReferenceError from inside the audio-processing callback — nowhere near a try/catch, invisible
// to every log() call in this file — so it just LOOKS like the trigger fired and then nothing
// happened, no "Yeah?", no error, no clue. Being declared first makes that class of failure
// structurally impossible: nothing can execute before this that would leave it uninitialized.
let voiceQueue = [];
let voiceBusy = false;

function enqueueVoiceWork(fn) {
  voiceQueue.push(fn);
  drainVoiceQueue();
}

async function drainVoiceQueue() {
  if (voiceBusy) return;
  voiceBusy = true;
  stopWakeWordCapture(); // only one mic owner at a time, same as BroBackgroundService.start()
  while (voiceQueue.length) {
    const fn = voiceQueue.shift();
    try {
      await fn();
    } catch (e) {
      log(`[voice] ERROR: ${e.stack || e}`);
    }
  }
  voiceBusy = false;
  setStatus("re-arming wake-word detector…");
  firstChunkLogged = false;
  await startWakeWordCapture();
}

let melspecSession, embeddingSession, wakewordSession;
let audioCtx, micStream, sourceNode, processorNode;

let rawBuffer = [];          // Int16-scaled floats
let melBuffer = [];          // rows of MEL_BINS floats
let featureBuffer = [];      // rows of 96 floats
let pending = [];
let chunksProcessed = 0;
let hasTriggered = false;
let firstChunkLogged = false;

async function loadModels() {
  log("loading ONNX models...");
  [melspecSession, embeddingSession, wakewordSession] = await Promise.all([
    ort.InferenceSession.create("models/melspectrogram.onnx"),
    ort.InferenceSession.create("models/embedding_model.onnx"),
    ort.InferenceSession.create("models/hey_jarvis_v0.1.onnx"),
  ]);
  log(`melspectrogram.onnx inputs=${melspecSession.inputNames} outputs=${melspecSession.outputNames}`);
  log(`embedding_model.onnx inputs=${embeddingSession.inputNames} outputs=${embeddingSession.outputNames}`);
  log(`hey_jarvis_v0.1.onnx inputs=${wakewordSession.inputNames} outputs=${wakewordSession.outputNames}`);
}

async function runMelspectrogram(samples /* Float32Array, len 1760 */) {
  const input = new ort.Tensor("float32", samples, [1, samples.length]);
  const outputs = await melspecSession.run({ [melspecSession.inputNames[0]]: input });
  const out = outputs[melspecSession.outputNames[0]];
  const flat = out.data; // Float32Array
  const rows = flat.length / MEL_BINS;
  const result = [];
  for (let r = 0; r < rows; r++) {
    const row = new Array(MEL_BINS);
    for (let c = 0; c < MEL_BINS; c++) row[c] = flat[r * MEL_BINS + c] / 10.0 + 2.0;
    result.push(row);
  }
  return result;
}

async function runEmbedding(melRows /* MEL_WINDOW x MEL_BINS */) {
  const flat = new Float32Array(MEL_WINDOW * MEL_BINS);
  let i = 0;
  for (const row of melRows) for (const v of row) flat[i++] = v;
  const input = new ort.Tensor("float32", flat, [1, MEL_WINDOW, MEL_BINS, 1]);
  const outputs = await embeddingSession.run({ [embeddingSession.inputNames[0]]: input });
  const out = outputs[embeddingSession.outputNames[0]];
  return Array.from(out.data); // 96-dim
}

async function runWakeword(featureRows /* EMBED_WINDOW x 96 */) {
  const embedDim = featureRows[0].length;
  const flat = new Float32Array(EMBED_WINDOW * embedDim);
  let i = 0;
  for (const row of featureRows) for (const v of row) flat[i++] = v;
  const input = new ort.Tensor("float32", flat, [1, EMBED_WINDOW, embedDim]);
  const outputs = await wakewordSession.run({ [wakewordSession.inputNames[0]]: input });
  const out = outputs[wakewordSession.outputNames[0]];
  return out.data[0];
}

async function processChunk(chunk /* Float32Array len CHUNK_SIZE, Int16-scaled */) {
  rawBuffer.push(...chunk);
  const maxRaw = CHUNK_SIZE + MEL_LOOKBACK + CHUNK_SIZE * 4;
  if (rawBuffer.length > maxRaw) rawBuffer.splice(0, rawBuffer.length - maxRaw);

  const needed = CHUNK_SIZE + MEL_LOOKBACK;
  let window = rawBuffer;
  if (window.length < needed) {
    window = new Array(needed - window.length).fill(0).concat(window);
  } else if (window.length > needed) {
    window = window.slice(window.length - needed);
  }

  const melRows = await runMelspectrogram(Float32Array.from(window));
  if (!firstChunkLogged) {
    log(`first melspec output: ${melRows.length} rows x ${melRows[0]?.length} cols, row0 ${stats(melRows[0] || [])}`);
  }
  melBuffer.push(...melRows);
  if (melBuffer.length > MEL_BUFFER_CAP) melBuffer.splice(0, melBuffer.length - MEL_BUFFER_CAP);
  if (melBuffer.length < MEL_WINDOW) return;

  const melSlice = melBuffer.slice(melBuffer.length - MEL_WINDOW);
  const embedding = await runEmbedding(melSlice);
  if (!firstChunkLogged) {
    log(`first embedding: ${embedding.length}-dim, ${stats(embedding)}`);
  }
  featureBuffer.push(embedding);
  if (featureBuffer.length > FEATURE_BUFFER_CAP) featureBuffer.splice(0, featureBuffer.length - FEATURE_BUFFER_CAP);

  chunksProcessed++;
  if (chunksProcessed <= 5 || featureBuffer.length < EMBED_WINDOW) return;

  const featureSlice = featureBuffer.slice(featureBuffer.length - EMBED_WINDOW);
  const score = await runWakeword(featureSlice);
  if (!firstChunkLogged) {
    log(`first wakeword score: ${score}`);
    firstChunkLogged = true;
  }

  scoreEl.textContent = score.toFixed(4);
  barFillEl.style.width = `${Math.min(100, score * 100)}%`;
  if (chunksProcessed % 12 === 0) log(`score=${score.toFixed(4)}`);

  if (score > THRESHOLD && !hasTriggered) {
    hasTriggered = true;
    log(`*** TRIGGERED *** score=${score.toFixed(4)}`);
    enqueueVoiceWork(onWakeTriggered);
  }
}

function feed(samples /* Float32Array, Int16-scaled */) {
  for (const s of samples) pending.push(s);
  while (pending.length >= CHUNK_SIZE) {
    const chunk = pending.splice(0, CHUNK_SIZE);
    processChunk(Float32Array.from(chunk));
  }
}

let apiBase = "";
let sessionToken = null;

async function getDevToken() {
  const res = await fetch(`${apiBase}/auth/dev`, { method: "POST" });
  if (!res.ok) throw new Error(`/auth/dev -> ${res.status} (is ALLOW_DEV_LOGIN=1 set on that server?)`);
  const { sessionToken: token } = await res.json();
  return token;
}

async function startWakeWordCapture() {
  rawBuffer = [];
  melBuffer = new Array(MEL_WINDOW).fill(null).map(() => new Array(MEL_BINS).fill(1.0)); // matches Swift's init
  featureBuffer = [];
  pending = [];
  chunksProcessed = 0;
  hasTriggered = false;

  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  // Requesting the context at 16kHz directly avoids writing a resampler — Chrome/Web Audio
  // resamples the mic's native rate into this context's rate automatically.
  audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SAMPLE_RATE });
  sourceNode = audioCtx.createMediaStreamSource(micStream);
  processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
  processorNode.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0); // Float32, [-1, 1]
    const scaled = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      scaled[i] = Math.max(-32768, Math.min(32767, Math.round(input[i] * 32768)));
    }
    feed(scaled);
  };
  sourceNode.connect(processorNode);
  processorNode.connect(audioCtx.destination); // required by some browsers to keep the node alive; silent (no gain change to output)

  log(`mic started — audioCtx.sampleRate=${audioCtx.sampleRate}`);
  setStatus("listening for “Hey Jarvis”");
}

function stopWakeWordCapture() {
  processorNode?.disconnect();
  sourceNode?.disconnect();
  micStream?.getTracks().forEach((t) => t.stop());
  audioCtx?.close();
  processorNode = sourceNode = audioCtx = micStream = null;
}

async function start() {
  startBtn.disabled = true;
  apiBase = apiBaseEl.value.trim().replace(/\/$/, "");
  apiBaseEl.disabled = true;

  sessionToken = await getDevToken();
  log(`got dev session token from ${apiBase}`);

  await loadModels();
  connectBridge(); // one persistent connection for the whole session — see connectBridge() below
  firstChunkLogged = false;
  await startWakeWordCapture();
  stopBtn.disabled = false;
}

function stop() {
  stopWakeWordCapture();
  intentionalBridgeClose = true;
  bridgeSocket?.close();
  bridgeSocket = null;
  startBtn.disabled = false;
  stopBtn.disabled = true;
  setStatus("idle");
  log("stopped");
}

startBtn.addEventListener("click", () => start().catch((e) => log(`ERROR: ${e.stack || e}`)));
stopBtn.addEventListener("click", stop);

// ------------------------------------------------------------------------------------------
// Voice pipeline: wake word -> listen() -> server-side communicator decides reply/new_task ->
// speak the reply -> a 30s follow-up window (same window a pushed communicator_announce reuses,
// see handleBridgeMessage below) -> re-arms the wake-word detector once the queue drains.
// ------------------------------------------------------------------------------------------

// Full running history of the current "Hey Jarvis" session — every assistant utterance (speak())
// and every finalized user reply (listen() resolving), in order. Reset to [] at the start of a
// fresh wake-word trigger and again when the post-response follow-up window times out (see
// onWakeTriggered/onTaskFinished below) — a new chain starts with a clean slate. Sent fresh to
// /judge-listening on every call so it can judge "directed"/"complete" with real topical context
// instead of a single static string.
let conversationHistory = [];

// Fish Audio (s2.1-pro-free, fixed voice — see server.js's /tts) for natural-sounding speech. No
// browser-SpeechSynthesis fallback — only this voice ever plays; a failed call just logs and
// resolves silently rather than speaking in the robotic voice.
async function speak(text) {
  log(`[speak] "${text}"`);
  setStatus(`speaking: "${text}"`);
  conversationHistory.push({ role: "assistant", text });

  try {
    const res = await fetch(`${apiBase}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, text }),
    });
    if (!res.ok) throw new Error(`/tts -> ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    await new Promise((resolve) => {
      const audio = new Audio(url);
      audio.onended = resolve;
      audio.onerror = resolve;
      audio.play().catch(resolve);
    });
    URL.revokeObjectURL(url);
  } catch (e) {
    log(`[speak] Fish Audio TTS failed (${e}) — nothing spoken`);
  }
}

// Calls server.js's /judge-listening (small/fast Qwen model via DeepInfra, see communicator.js's
// judgeModel/judgeModelName — picked specifically for low TTFT since this gates how snappy the
// whole hands-free loop feels) to decide whether `segment` is actually directed at the assistant
// (using the full conversation so far as context) and, if so, whether it's a complete thought yet
// — see project.md. Fails open (directed+complete: true) on any error/timeout so a flaky call
// can't strand the app listening forever.
// `forceDirected`: true only for the listen() session immediately triggered by the wake word (see
// onWakeTriggered) — the wake word itself is already proof this is meant for the assistant, so
// there's nothing to guess there; asking the judge model anyway just risks it getting that one
// wrong (confirmed directly: it once judged "What's up?" right after "Hey Jarvis" as undirected).
// Passed through to server.js so the guarantee is enforced there too, not just hoped for via a
// prompt hint — see communicator.js's runCommunicatorTurn.
// `forceComplete`: true only for the one retry checkPause() fires 2s after an incomplete verdict
// with nothing new said since — tells the server this thought is done whether or not it looks
// finished, so it must give a real mode/reply now instead of asking for more.
async function judgeListening(segment, forceDirected = false, forceComplete = false) {
  // 30s timeout — confirmed directly this call could otherwise hang forever with zero error and
  // zero log output (a stalled upstream connection on the server side, no timeout anywhere in the
  // chain): `judging` (checkPause, below) only clears once this promise settles one way or the
  // other, so a hang here silently ate every later pause in the same listen() session until an
  // unrelated 30s idle timeout eventually gave up. MUST comfortably exceed communicator.js's own
  // worst case, not just its per-call 6s judgeModel timeout — that loop can run up to 4 of those
  // sequentially for one real, legitimate turn (check a task, kill the wrong one, decide next
  // step), so ~24s is a genuine, healthy worst case, not a hang. Confirmed directly getting this
  // wrong (a prior 12s value, shorter than the server's own legitimate worst case) was actively
  // harmful: it aborted perfectly healthy slow turns, discarding whatever was said while the call
  // was still in flight (folded into the next segment instead of getting its own judge call) AND
  // wasting the real answer that showed up seconds later on a connection nobody was listening on.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(`${apiBase}/judge-listening`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, conversation: conversationHistory, segment, forceDirected, forceComplete }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`-> ${res.status}`);
    return await res.json();
  } catch (e) {
    log(`[judge] call failed (${e}) — defaulting to directed+complete+execute`);
    // execute (not reply) — a real request handed to the full execution agent is a safe default
    // on failure (it can still just reply conversationally itself if no action turns out to be
    // needed); reply:null with mode "reply" would mean speaking nothing at all.
    return { directed: true, complete: true, mode: "execute", reply: null, reason: "judge call failed" };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Continuous listen: opens /stt (browser MediaRecorder path — same one ui/src/app.js's
// startListening() uses, Deepgram auto-detects the audio/mp4 container) and keeps it open across
// MULTIPLE pauses, not just the first one. Every ~1s pause (Deepgram's UtteranceEnd — the only
// pause signal used now, see server.js) triggers one /judge-listening call on everything heard
// since the segment was last reset. Resolves with { text, mode, reply }:
//   - directed && complete: resolves immediately with { text: segment, mode, reply } — mode/reply
//     come from the SAME judge call (see server.js's /judge-listening), already deciding "reply
//     directly" vs "hand off to execution" with no second round trip. Also records `text` in
//     conversationHistory as this turn's reply.
//   - directed && !complete: segment is NOT reset — the next utterance folds onto it and gets
//     judged again as one growing thought, instead of being treated as a fresh, separate one.
//   - !directed: segment is discarded (background chatter/talking to someone else) and listening
//     continues clean.
//   - timeout/error/no mic: resolves { text: "", mode: null, reply: null }.
//
// Gives up only after 30s pass with nothing judged "directed" — a not-directed pause does NOT
// reset that timer, so idle side-conversation can't keep this listening forever, but it also
// doesn't end the session outright the way a raw pause used to.
function listen({ afterWakeWord = false } = {}) {
  return new Promise(async (resolve) => {
    setStatus("listening…");
    let listenStream;
    try {
      listenStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    } catch (e) {
      log(`[stt] mic permission denied: ${e}`);
      resolve({ text: "", mode: null, reply: null });
      return;
    }

    const wsBase = apiBase.replace(/^http/, "ws");
    // encoding=linear16&sample_rate=16000 — raw 16-bit PCM streamed continuously via a
    // ScriptProcessorNode (same technique startWakeWordCapture() already uses below), matching
    // BroBackgroundService.kt's own native path instead of the browser's default chunked
    // WebM/Opus MediaRecorder path this used to use. Confirmed directly the chunked-container
    // path was running multiple seconds behind real time: Deepgram's own audio-relative
    // UtteranceEnd timestamp showed speech ending at ~1.1s into the stream while the actual event
    // didn't arrive here until ~4s of wall-clock time had passed. Raw PCM has no container/encoder
    // buffering to lag behind on.
    const sttSocket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}&encoding=linear16&sample_rate=16000`);
    let segmentTranscript = ""; // resets after each judged (and discarded) not-directed pause
    let audioCtx, sourceNode, processorNode;
    let done = false;
    let idleTimer = null;
    let judging = false; // guards against overlapping judge calls if UtteranceEnd fires again mid-call

    // Resolves with { text, mode, reply } — text is "" for a timeout/error/no-catch (mode/reply
    // then meaningless, callers just check text). mode/reply come straight from the judge call
    // that decided directed && complete — see checkPause() below; server.js's /judge-listening
    // now decides both "was that directed at me" AND "reply directly, or hand off to execution"
    // in the SAME call, so callers never need a second round trip just to find out which.
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(idleTimer);
      clearTimeout(forceCompleteTimer);
      processorNode?.disconnect();
      sourceNode?.disconnect();
      audioCtx?.close();
      listenStream.getTracks().forEach((t) => t.stop());
      if (sttSocket.readyState === WebSocket.OPEN) sttSocket.close();
      log(`[listen] resolved: ${JSON.stringify(result)}`);
      resolve(result);
    };

    // (Re)starts the 30s "nothing directed at me" countdown — called once up front, and again
    // after every pause judged not-directed (so idle chatter keeps pushing the deadline out for
    // itself, but never actually resets progress toward anything real).
    const armIdleTimeout = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        log("[listen] 30s with nothing directed at me — giving up");
        finish({ text: "", mode: null, reply: null });
      }, 30000);
    };
    armIdleTimeout();

    // {"type":"UtteranceEnd"} is the ONLY pause signal used now (server.js requests it via
    // utterance_end_ms, endpointing is explicitly turned off there) — computed from the gap
    // between TRANSCRIBED WORDS' own timestamps rather than audio energy, so background noise
    // doesn't defeat it the way raw-audio VAD (speech_final) did. speech_final used to be handled
    // here too, as a chance at firing faster than UtteranceEnd's floor — dropped after confirming
    // directly in real usage it was firing repeatedly on background noise/breathing alone,
    // sometimes multiple times within a couple seconds with nothing new actually said, each one
    // triggering a wasted re-judge.
    // Dedup: skip re-judging a segment that hasn't actually changed since the last call. Even
    // UtteranceEnd alone can still fire more than once for the same content in some cases — only
    // `lastJudgedText` (not `done`/`judging`) gates this — a forceComplete call is allowed through
    // even if the text hasn't changed, since that's specifically "nothing NEW happened, finalize
    // anyway."
    let lastJudgedText = "";
    // Set the moment a judgment comes back complete:false — if nothing clears it (a real new
    // checkPause on CHANGED text) within 2s, fires one forced-complete call so an incomplete
    // thought that's genuinely done (they just trailed off into silence, not into another
    // sentence) doesn't sit open forever waiting for words that aren't coming.
    let forceCompleteTimer = null;
    const clearForceCompleteTimer = () => { clearTimeout(forceCompleteTimer); forceCompleteTimer = null; };

    const checkPause = async ({ forceComplete = false } = {}) => {
      if (done) return;
      if (!forceComplete && (judging || !segmentTranscript || segmentTranscript === lastJudgedText)) return;
      clearForceCompleteTimer();
      judging = true;
      lastJudgedText = segmentTranscript;
      setStatus("checking if that was for me…");
      const judgment = await judgeListening(segmentTranscript, afterWakeWord, forceComplete);
      judging = false;
      if (done) return; // finished (e.g. idle timeout) while that call was in flight
      log(`[judge] directed=${judgment.directed} complete=${judgment.complete}${forceComplete ? " (forced)" : ""} — ${judgment.reason}`);
      if (!judgment.directed) {
        segmentTranscript = ""; // discard — not meant for the assistant
        lastJudgedText = "";
        armIdleTimeout();
        setStatus("still listening…");
        return;
      }
      armIdleTimeout(); // directed, even if not complete yet — this counts as real engagement
      if (judgment.complete) {
        const finalText = segmentTranscript.trim();
        conversationHistory.push({ role: "user", text: finalText });
        finish({ text: finalText, mode: judgment.mode, reply: judgment.reply });
      } else {
        // Leave segmentTranscript as-is (NOT reset) — the next utterance folds onto it and gets
        // judged as one continuing thought instead of a fresh, separate one. Arm the 2s
        // force-complete fallback — cleared above the instant anything real happens again
        // (a genuine new checkPause) before it fires.
        setStatus("still listening (thought not finished yet)…");
        forceCompleteTimer = setTimeout(() => {
          log("[judge] 2s of silence after an incomplete verdict — forcing complete now");
          checkPause({ forceComplete: true });
        }, 2000);
      }
    };

    sttSocket.addEventListener("open", () => {
      log("[stt] socket open");
      // Requesting the context at 16kHz directly avoids writing a resampler — same trick
      // startWakeWordCapture() below uses; Chrome/Web Audio resamples the mic's native rate into
      // this context's rate automatically.
      audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      sourceNode = audioCtx.createMediaStreamSource(listenStream);
      processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
      processorNode.onaudioprocess = (e) => {
        if (sttSocket.readyState !== WebSocket.OPEN) return;
        const input = e.inputBuffer.getChannelData(0); // Float32, [-1, 1]
        const pcm16 = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pcm16[i] = s < 0 ? s * 32768 : s * 32767;
        }
        sttSocket.send(pcm16.buffer);
      };
      sourceNode.connect(processorNode);
      processorNode.connect(audioCtx.destination); // required by some browsers to keep the node alive; silent (no gain change to output)
    });

    sttSocket.addEventListener("message", async (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === "error") {
        log(`[stt] error: ${msg.error}`);
        finish({ text: "", mode: null, reply: null });
        return;
      }
      if (msg.type === "UtteranceEnd") {
        log("[stt] UtteranceEnd (Deepgram: gap between transcribed words)");
        await checkPause();
        return;
      }
      const transcript = msg.channel?.alternatives?.[0]?.transcript;
      if (transcript === undefined) return;
      if (transcript) log(`[stt] ${msg.is_final ? "final" : "interim"}: "${transcript}"`);
      if (msg.is_final && transcript) {
        segmentTranscript = segmentTranscript ? `${segmentTranscript} ${transcript}` : transcript;
        clearForceCompleteTimer(); // real new words arrived — whatever was "incomplete" is actively still being said, not abandoned
      }
    });

    sttSocket.addEventListener("error", () => { log("[stt] socket error"); finish({ text: "", mode: null, reply: null }); });
    sttSocket.addEventListener("close", () => finish({ text: "", mode: null, reply: null }));
  });
}

let bridgeSocket = null;
let intentionalBridgeClose = false;

function sendBridge(obj) {
  if (bridgeSocket && bridgeSocket.readyState === WebSocket.OPEN) bridgeSocket.send(JSON.stringify(obj));
}

// One persistent connection for the WHOLE session, not one per task — task spawning now happens
// entirely server-side (see server.js's /judge-listening -> runCommunicatorTurn), so this socket's
// only remaining job is ask_questions/confirm_action and wallet_* prompts (see the sheet handlers
// below) arriving from whichever background tasks are currently running, plus unlock_phone, which
// this harness still doesn't render (a physical-phone-only gate that doesn't apply on web).
// Reconnects on an unexpected drop so a flaky connection doesn't permanently strand a running
// task's questions.
function connectBridge() {
  intentionalBridgeClose = false;
  const wsBase = apiBase.replace(/^http/, "ws");
  bridgeSocket = new WebSocket(`${wsBase}/bridge?token=${encodeURIComponent(sessionToken)}`);
  bridgeSocket.addEventListener("open", () => log("[bridge] connected"));
  bridgeSocket.addEventListener("message", (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    // Routed through the same voice queue as wake-word turns — a background task's question
    // can't be spoken/listened-for while another speak/listen cycle is already using the mic.
    enqueueVoiceWork(() => handleBridgeMessage(msg));
  });
  bridgeSocket.addEventListener("close", () => {
    if (intentionalBridgeClose) return;
    log("[bridge] closed unexpectedly — reconnecting in 2s");
    setTimeout(connectBridge, 2000);
  });
  bridgeSocket.addEventListener("error", () => log("[bridge] socket error"));
}

// ------------------------------------------------------------------------------------------
// Wallet sheet — functional port of ui/src/app.js's openSheet/closeSheet + wallet_* handlers.
// Same payload contracts over the bridge socket as the real app (bridge.js doesn't know or care
// which UI answered it), deliberately simpler styling (no card-brand gradient/live preview) —
// this exists so load_login/load_saved_card can be exercised end to end on web, without needing
// a phone or a second app instance. On the phone, a wallet_* message speaks a short "open the
// app" prompt and waits for the person to switch apps (see BroBackgroundService's
// handleWalletMessage) — there's no separate app to open here, so it just speaks a short prompt
// and opens the sheet right in this same page.
// ------------------------------------------------------------------------------------------

// Optional-chained/guarded throughout: a missing #overlay/#sheetBody (stale cached index.html,
// wrong page) should degrade to "wallet sheets don't render," never a top-level throw — a
// synchronous crash this early in the script once silently broke the ENTIRE voice queue further
// down the file (see enqueueVoiceWork's comment), so nothing here gets to assume its DOM exists.
const overlay = document.getElementById("overlay");
const sheetBody = document.getElementById("sheetBody");
let sheetCancelHandler = null;

function openSheet(html, { onCancel = null } = {}) {
  if (!sheetBody || !overlay) { log("[wallet] #overlay/#sheetBody missing from the page — can't render a sheet. Hard-reload?"); return; }
  sheetBody.innerHTML = html;
  sheetCancelHandler = onCancel;
  overlay.classList.remove("hidden");
}

function closeSheet() {
  if (!overlay || !sheetBody) return;
  overlay.classList.add("hidden");
  sheetBody.innerHTML = "";
  sheetCancelHandler = null;
}

overlay?.addEventListener("click", (e) => {
  if (e.target !== overlay) return; // only the backdrop itself, not the sheet content
  if (sheetCancelHandler) sheetCancelHandler();
});

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// describeIdentity (wallet.js) prefixes the label with an emoji display fallback ("🔴 Google —
// you@x.com") — strip it since there's no logo/icon rendering here to pair it with.
function stripEmojiPrefix(label) {
  return label.replace(/^\S+\s/, "");
}

const FIELD_LABEL = { email: "Email", phone: "Phone number", username: "Username", password: "Password", name: "Full name" };

// --- wallet_confirm_default_login: "use this again?" ---------------------------------------
function handleConfirmDefaultLogin({ site, identityLabel }) {
  return new Promise((resolve) => {
    const finish = (value) => { closeSheet(); resolve({ value }); };
    openSheet(
      `<div class="sheet-header"><div class="title">Login to ${escapeHtml(site)}</div></div>
       <div class="sheet-row" id="rowUse"><div class="label">Use ${escapeHtml(stripEmojiPrefix(identityLabel))}</div></div>
       <div class="sheet-row" id="rowOther"><div class="label">No, choose another</div></div>`,
      { onCancel: () => finish(false) },
    );
    document.getElementById("rowUse").onclick = () => finish(true);
    document.getElementById("rowOther").onclick = () => finish(false);
  });
}

// --- wallet_pick_login: pick an identity or add a new one -----------------------------------
function handlePickLogin({ site, candidates, addRows }) {
  return new Promise((resolve) => {
    const finish = (payload) => { closeSheet(); resolve(payload); };
    // usedAt truthy ("used at this site before") sorts above identities only known from
    // elsewhere in the wallet — see bridge.js's comment on pickLogin.
    const sorted = [...candidates].sort((a, b) => (b.usedAt ? 1 : 0) - (a.usedAt ? 1 : 0));
    const rows = sorted
      .map((c) => `<div class="sheet-row" data-pick="${escapeHtml(c.key)}">
        <div class="label">${escapeHtml(stripEmojiPrefix(c.label))}${c.usedAt ? " ★" : ""}</div></div>`)
      .join("");
    const addHtml = addRows
      .map((a) => `<div class="add-row" data-add="${escapeHtml(a.providerType)}"><div class="label">+ ${escapeHtml(a.label)}</div></div>`)
      .join("");
    openSheet(
      `<div class="sheet-header"><div class="title">Login to ${escapeHtml(site)}</div><div class="cancel" id="sheetCancel">Cancel</div></div>
       ${rows ? `<div class="section-label">Sign in with</div>${rows}` : ""}
       ${addHtml}`,
      { onCancel: () => finish({ cancelled: true }) },
    );
    document.getElementById("sheetCancel").onclick = () => finish({ cancelled: true });
    sheetBody.querySelectorAll("[data-pick]").forEach((el) => (el.onclick = () => finish({ pick: el.dataset.pick })));
    sheetBody.querySelectorAll("[data-add]").forEach((el) => (el.onclick = () => finish({ addNew: el.dataset.add })));
  });
}

// --- wallet_collect_identity: add-new form ---------------------------------------------------
// `previousValues`/`error` are only set on a retry, after report_credential_result(kind: "login",
// success: false, reason) — agent.js reopens this exact form pre-filled instead of the picker.
function handleCollectIdentity({ type, label, identityFields, secretFields, previousValues, error }) {
  return new Promise((resolve) => {
    const fields = [...identityFields, ...secretFields];
    const fieldsHtml = fields
      .map((f) => {
        const inputType = f === "password" ? "password" : f === "phone" ? "tel" : "text";
        const prefill = previousValues?.[f] ? ` value="${escapeHtml(previousValues[f])}"` : "";
        return `<div class="field-label">${FIELD_LABEL[f] || escapeHtml(f)}</div>
          <input class="field-input" data-field="${escapeHtml(f)}" type="${inputType}" placeholder="Enter ${(FIELD_LABEL[f] || f).toLowerCase()}" autocomplete="off"${prefill}>`;
      })
      .join("");
    openSheet(`<div class="sheet-header"><div class="title">Sign in to ${escapeHtml(label)}</div></div>
      ${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ""}
      ${fieldsHtml}
      <button class="sheet-btn-primary" id="submitIdentity">Sign in</button>`);
    const inputs = [...sheetBody.querySelectorAll("[data-field]")];
    const submitBtn = document.getElementById("submitIdentity");
    const validate = () => { submitBtn.disabled = inputs.some((i) => !i.value.trim()); };
    inputs.forEach((i) => i.addEventListener("input", validate));
    validate(); // prefilled fields (a retry) can already be valid on open
    submitBtn.onclick = () => {
      if (submitBtn.disabled) return;
      const values = {};
      inputs.forEach((i) => (values[i.dataset.field] = i.value.trim()));
      closeSheet();
      resolve({ values });
    };
  });
}

// --- card helpers (mirrors wallet.js's luhnCheck/detectBrand) --------------------------------
function luhnCheck(number) {
  const digits = String(number).replace(/\D/g, "");
  if (digits.length < 12 || digits.length > 19) return false;
  let sum = 0, dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}
function getCardBrand(number) {
  const n = String(number).replace(/\D/g, "");
  if (/^4/.test(n)) return "visa";
  if (/^5[1-5]/.test(n) || /^2(22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)/.test(n)) return "mastercard";
  if (/^3[47]/.test(n)) return "amex";
  if (/^6(011|5)/.test(n)) return "discover";
  return "unknown";
}
function formatCardNumber(digits, brand) {
  return brand === "amex"
    ? [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)].filter(Boolean).join(" ")
    : digits.replace(/(.{4})/g, "$1 ").trim();
}

// --- wallet_pick_card: pick a saved card or add a new one ------------------------------------
function handlePickCard({ cards }) {
  return new Promise((resolve) => {
    const finish = (payload) => { closeSheet(); resolve(payload); };
    const rows = cards
      .map((c) => `<div class="card-row" data-pick="${escapeHtml(c.label)}">
        <div class="details">
          <div class="masked">${(c.brand || "card").toUpperCase()} •••• ${escapeHtml(c.last4)}</div>
          <div class="expires">Expires ${escapeHtml(String(c.expiryMonth).padStart(2, "0"))}/${escapeHtml(String(c.expiryYear).slice(-2))}</div>
        </div></div>`)
      .join("");
    openSheet(
      `<div class="sheet-header"><div class="title">My Cards</div><div class="cancel" id="sheetCancel">Cancel</div></div>
       ${rows}
       <div class="add-row" id="rowAddCard"><div class="label">+ Add card</div></div>`,
      { onCancel: () => finish({ cancelled: true }) },
    );
    document.getElementById("sheetCancel").onclick = () => finish({ cancelled: true });
    document.getElementById("rowAddCard").onclick = () => finish({ addNew: true });
    sheetBody.querySelectorAll("[data-pick]").forEach((el) => (el.onclick = () => finish({ pick: el.dataset.pick })));
  });
}

// --- wallet_collect_card: add-new card form ---------------------------------------------------
// `previousCard`/`error` are only set on a retry, after report_credential_result(kind: "card",
// success: false, reason) — CVV is deliberately never pre-filled even on retry.
function handleCollectCard({ previousCard, error } = {}) {
  return new Promise((resolve) => {
    const p = previousCard || {};
    const expiryPrefill = p.expiryMonth && p.expiryYear ? `${String(p.expiryMonth).padStart(2, "0")}/${String(p.expiryYear).slice(-2)}` : "";
    openSheet(`
      <div class="sheet-header"><div class="back" id="backToCards">&larr; Back</div><div class="title">Add Card</div></div>
      ${error ? `<div class="form-error">Your card failed. Check if you entered everything correctly.</div>` : ""}
      <div class="field-label">Card number</div>
      <input class="field-input" id="cardNumber" type="text" inputmode="numeric" placeholder="1234 5678 9012 3456" maxlength="23"
        value="${escapeHtml(formatCardNumber(String(p.cardNumber || ""), getCardBrand(p.cardNumber || "")))}">
      <div class="field-row">
        <div class="field-group"><div class="field-label">Expiry</div>
          <input class="field-input" id="cardExpiry" type="text" inputmode="numeric" placeholder="MM/YY" maxlength="5" value="${escapeHtml(expiryPrefill)}"></div>
        <div class="field-group"><div class="field-label">CVV</div>
          <input class="field-input" id="cardCvv" type="text" inputmode="numeric" placeholder="123" maxlength="4"></div>
      </div>
      <div class="field-row">
        <div class="field-group"><div class="field-label">Name on card</div>
          <input class="field-input" id="cardName" type="text" placeholder="Full name" value="${escapeHtml(p.name || "")}"></div>
        <div class="field-group"><div class="field-label">Zip</div>
          <input class="field-input" id="cardZip" type="text" inputmode="numeric" placeholder="12345" maxlength="10" value="${escapeHtml(p.zip || "")}"></div>
      </div>
      <button class="sheet-btn-primary" id="submitCard" disabled>Add card</button>`);

    const numberInput = document.getElementById("cardNumber");
    const expiryInput = document.getElementById("cardExpiry");
    const cvvInput = document.getElementById("cardCvv");
    const nameInput = document.getElementById("cardName");
    const zipInput = document.getElementById("cardZip");
    const submitBtn = document.getElementById("submitCard");

    function validate() {
      const digits = numberInput.value.replace(/\D/g, "");
      const brand = getCardBrand(digits);
      const numOk = (brand === "amex" ? digits.length === 15 : digits.length === 16) && luhnCheck(digits);
      const expOk = /^\d{2}\/\d{2}$/.test(expiryInput.value);
      const cvvOk = cvvInput.value.length === (brand === "amex" ? 4 : 3);
      const nameOk = nameInput.value.trim().length > 1;
      const zipOk = /^\d{5}(-\d{4})?$/.test(zipInput.value.trim());
      submitBtn.disabled = !(numOk && expOk && cvvOk && nameOk && zipOk);
    }
    numberInput.addEventListener("input", () => {
      const digits = numberInput.value.replace(/\D/g, "").slice(0, 16);
      numberInput.value = formatCardNumber(digits, getCardBrand(digits));
      validate();
    });
    expiryInput.addEventListener("input", () => {
      let digits = expiryInput.value.replace(/\D/g, "").slice(0, 4);
      if (digits.length >= 3) digits = digits.slice(0, 2) + "/" + digits.slice(2);
      expiryInput.value = digits;
      validate();
    });
    cvvInput.addEventListener("input", () => { cvvInput.value = cvvInput.value.replace(/\D/g, "").slice(0, 4); validate(); });
    nameInput.addEventListener("input", validate);
    zipInput.addEventListener("input", () => { zipInput.value = zipInput.value.replace(/[^\d-]/g, ""); validate(); });

    submitBtn.onclick = () => {
      if (submitBtn.disabled) return;
      const digits = numberInput.value.replace(/\D/g, "");
      const [month, year] = expiryInput.value.split("/");
      const brand = getCardBrand(digits);
      const label = `${brand}-${digits.slice(-4)}-${Math.random().toString(16).slice(2, 6)}`;
      const card = { cardNumber: digits, expiryMonth: month, expiryYear: year, cvv: cvvInput.value, name: nameInput.value.trim(), zip: zipInput.value.trim() };
      closeSheet();
      resolve({ label, card });
    };
    document.getElementById("backToCards").onclick = () => { closeSheet(); resolve({ cancelled: true }); };
    validate();
  });
}

async function handleBridgeMessage(msg) {
  if (!msg.id) {
    // Pushed by server.js the instant a minion pauses/finishes/errors (see tasks.js's taskEvents
    // and communicator.js's runAnnounceTurn) — NOT in response to anything this client asked for,
    // so it arrives with no id. Speaking it then opening the same 30s follow-up window as every
    // other communicator reply is the whole point: a finished task gets announced (and the
    // person gets a chance to say "yeah, checkout" or nothing) right away instead of only ever
    // surfacing the next time they happen to say the wake word again.
    if (msg.type === "communicator_announce") {
      await speak(msg.text);
      await listenForFollowUp();
      return;
    }
    return; // anything else with no id isn't meant for this harness — ignore
  }

  log(`[bridge] message: type=${msg.type} id=${msg.id}`);
  const payload = msg.payload || {};

  if (msg.type === "ask_questions") {
    const questions = payload.questions || [];
    // spokenText is the communicator's own reword of these questions (see bridge.js's
    // askQuestions/agent.js's resolveAskUser) — speak that so the minion's raw wording never
    // reaches the person directly. Falls back to the raw join if a reword ever failed.
    const spoken = payload.spokenText || questions.join(". ") || "I have a question for you.";
    await speak(spoken);
    // This is answering a question an ALREADY-RUNNING task asked — not a new top-level request,
    // so mode/reply from listen() are irrelevant here even if present. Just the text.
    const { text: transcript } = await listen();
    const answers = questions.length ? questions.map(() => transcript) : [transcript];
    sendBridge({ id: msg.id, payload: { answers } });
    return;
  }

  if (msg.type === "confirm_action") {
    const spoken = payload.spokenText || `${payload.summary || ""}. Say yes or no.`;
    await speak(spoken);
    const { text } = await listen();
    const transcript = text.toLowerCase();
    const yes = /\b(yes|yeah|yep|sure|confirm|go ahead|do it|okay)\b/.test(transcript);
    const no = /\b(no|nope|cancel|don't|stop)\b/.test(transcript);
    sendBridge({ id: msg.id, payload: { value: yes && !no } });
    return;
  }

  // wallet_* — same "speak a short prompt, then let them actually pick/add/select" behavior as
  // the phone (BroBackgroundService's handleWalletMessage speaks "open the app" and waits for a
  // switch; there's no separate app here, so this speaks a short prompt and opens the sheet right
  // in this page instead) — see the handlers above.
  if (msg.type === "wallet_confirm_default_login") {
    await speak(`Pick your login for ${payload.site}.`);
    sendBridge({ id: msg.id, payload: await handleConfirmDefaultLogin(payload) });
    return;
  }
  if (msg.type === "wallet_pick_login") {
    await speak("Pick your login.");
    sendBridge({ id: msg.id, payload: await handlePickLogin(payload) });
    return;
  }
  if (msg.type === "wallet_collect_identity") {
    await speak(`Enter your ${payload.label} details.`);
    sendBridge({ id: msg.id, payload: await handleCollectIdentity(payload) });
    return;
  }
  if (msg.type === "wallet_pick_card") {
    await speak("Pick one of your cards.");
    sendBridge({ id: msg.id, payload: await handlePickCard(payload) });
    return;
  }
  if (msg.type === "wallet_collect_card") {
    await speak("Add a card.");
    sendBridge({ id: msg.id, payload: await handleCollectCard(payload) });
    return;
  }

  // unlock_phone is the one wallet-adjacent gate still unhandled — a physical-phone-only
  // passphrase prompt (phone.js) that doesn't apply on web at all, not something worth porting.
  await speak("I need you in the real app for that one.");
  log(`[bridge] no handler for "${msg.type}" in this harness — leaving it unanswered`);
}

// Handles whatever a top-level listen() (onWakeTriggered's initial capture, or a follow-up
// window below) resolved with. Spawning a new task (server.js's mode "new_task") now happens
// entirely server-side, inside the SAME /judge-listening call that decided directed && complete
// — the moment it returns, that task is already running concurrently in the background. This
// function never waits on it: it just speaks whatever `reply` came back (the whole answer for a
// plain "reply" turn, a short acknowledgment like "sure, one sec" for "new_task") and keeps the
// conversation going, exactly the same either way.
async function handleUserRequest({ text, reply }) {
  if (!text) {
    await speak("Didn't catch that.");
    conversationHistory = [];
    return;
  }
  // Defensive fallback ONLY — communicator.js should always send a real reply now (its own
  // "never called respond" fallback sends a generic ack, not null), but if `reply` is ever
  // missing anyway, falling back to `text` would speak the person's own words back at them,
  // which reads as a bizarre echo, not a real answer. "On it." is never wrong to say.
  await speak(reply || "On it.");
  await listenForFollowUp();
}

// One more fresh 30s listen() window for a follow-up, without needing the wake word again.
// Nothing directed in that window -> conversationHistory is cleared; the enclosing
// enqueueVoiceWork task then finishes and drainVoiceQueue resumes wake-word capture.
async function listenForFollowUp() {
  const result = await listen();
  if (!result.text) {
    conversationHistory = [];
    return;
  }
  await handleUserRequest(result);
}

async function onWakeTriggered() {
  conversationHistory = []; // a fresh "Hey Jarvis" chain starts with a clean slate
  await speak("Yeah?");
  // afterWakeWord: true — they just said the wake word specifically to talk to it, so whatever
  // they say next is directed at it by definition. Only this FIRST listen() of the chain gets
  // this treatment; listenForFollowUp()'s calls (after Bro has already replied once) go back to
  // real judgment, since at that point they could genuinely be talking to someone else instead.
  const result = await listen({ afterWakeWord: true });
  await handleUserRequest(result);
}
