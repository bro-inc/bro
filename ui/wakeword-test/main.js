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
}

function stats(arr) {
  let min = Infinity, max = -Infinity, sum = 0;
  for (const v of arr) { if (v < min) min = v; if (v > max) max = v; sum += v; }
  return `min=${min.toFixed(3)} max=${max.toFixed(3)} mean=${(sum / arr.length).toFixed(3)}`;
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
    onWakeTriggered();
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
  firstChunkLogged = false;
  await startWakeWordCapture();
  stopBtn.disabled = false;
}

function stop() {
  stopWakeWordCapture();
  closeBridge();
  startBtn.disabled = false;
  stopBtn.disabled = true;
  setStatus("idle");
  log("stopped");
}

startBtn.addEventListener("click", () => start().catch((e) => log(`ERROR: ${e.stack || e}`)));
stopBtn.addEventListener("click", stop);

// ------------------------------------------------------------------------------------------
// Voice pipeline — mirrors BroBackgroundService.swift's startFromWake() -> speakThenListen()
// -> /bridge start_task -> ask_questions/confirm_action loop -> task_done, then re-arms the
// wake-word detector exactly like BroBackgroundService.stop() does.
// ------------------------------------------------------------------------------------------

function speak(text) {
  return new Promise((resolve) => {
    log(`[speak] "${text}"`);
    setStatus(`speaking: "${text}"`);
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.onend = resolve;
    utterance.onerror = resolve;
    window.speechSynthesis.speak(utterance);
  });
}

// One-shot listen: opens /stt (browser MediaRecorder path — same one ui/src/app.js's
// startListening() uses, Deepgram auto-detects the audio/mp4 container), collects a final
// transcript, and resolves once Deepgram reports speech_final (a detected pause) or a 15s
// safety-net timeout fires — same role as BroBackgroundService's DispatchQueue timeout.
function listen() {
  return new Promise(async (resolve) => {
    setStatus("listening for your answer…");
    let listenStream;
    try {
      listenStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      log(`[stt] mic permission denied: ${e}`);
      resolve("");
      return;
    }

    const wsBase = apiBase.replace(/^http/, "ws");
    const sttSocket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}`);
    let finalTranscript = "";
    let mediaRecorder;
    let done = false;

    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(safetyTimer);
      if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
      listenStream.getTracks().forEach((t) => t.stop());
      if (sttSocket.readyState === WebSocket.OPEN) sttSocket.close();
      log(`[stt] final transcript: "${finalTranscript}"`);
      resolve(finalTranscript.trim());
    };

    const safetyTimer = setTimeout(finish, 15000);

    sttSocket.addEventListener("open", () => {
      log("[stt] socket open");
      mediaRecorder = new MediaRecorder(listenStream, { mimeType: "audio/webm" });
      mediaRecorder.addEventListener("dataavailable", (e) => {
        if (e.data.size > 0 && sttSocket.readyState === WebSocket.OPEN) sttSocket.send(e.data);
      });
      mediaRecorder.start(250);
    });

    sttSocket.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === "error") {
        log(`[stt] error: ${msg.error}`);
        finish();
        return;
      }
      const transcript = msg.channel?.alternatives?.[0]?.transcript;
      if (transcript === undefined) return;
      if (transcript) log(`[stt] ${msg.is_final ? "final" : "interim"}: "${transcript}"`);
      if (msg.is_final && transcript) {
        finalTranscript = finalTranscript ? `${finalTranscript} ${transcript}` : transcript;
      }
      if (msg.speech_final) finish();
    });

    sttSocket.addEventListener("error", () => { log("[stt] socket error"); finish(); });
    sttSocket.addEventListener("close", () => finish());
  });
}

let bridgeSocket = null;

function closeBridge() {
  if (bridgeSocket) { bridgeSocket.close(); bridgeSocket = null; }
}

function sendBridge(obj) {
  if (bridgeSocket && bridgeSocket.readyState === WebSocket.OPEN) bridgeSocket.send(JSON.stringify(obj));
}

function connectBridgeAndSendTask(prompt) {
  const wsBase = apiBase.replace(/^http/, "ws");
  bridgeSocket = new WebSocket(`${wsBase}/bridge?token=${encodeURIComponent(sessionToken)}`);
  bridgeSocket.addEventListener("open", () => {
    log("[bridge] connected");
    sendBridge({ type: "start_task", prompt });
    setStatus(`task running: "${prompt}"`);
  });
  bridgeSocket.addEventListener("message", async (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    await handleBridgeMessage(msg);
  });
  bridgeSocket.addEventListener("close", () => log("[bridge] closed"));
  bridgeSocket.addEventListener("error", () => log("[bridge] socket error"));
}

async function handleBridgeMessage(msg) {
  if (!msg.id) {
    if (msg.type === "task_done") {
      log(`[bridge] task_done: ${JSON.stringify(msg.result)}`);
      await onTaskFinished();
    } else if (msg.type === "task_error") {
      log(`[bridge] task_error: ${msg.error}`);
      await onTaskFinished();
    }
    return;
  }

  log(`[bridge] message: type=${msg.type} id=${msg.id}`);
  const payload = msg.payload || {};

  if (msg.type === "ask_questions") {
    const questions = payload.questions || [];
    const spoken = questions.join(". ") || "I have a question for you.";
    await speak(spoken);
    const transcript = await listen();
    const answers = questions.length ? questions.map(() => transcript) : [transcript];
    sendBridge({ id: msg.id, payload: { answers } });
    return;
  }

  if (msg.type === "confirm_action") {
    await speak(`${payload.summary || ""}. Say yes or no.`);
    const transcript = (await listen()).toLowerCase();
    const yes = /\b(yes|yeah|yep|sure|confirm|go ahead|do it|okay)\b/.test(transcript);
    const no = /\b(no|nope|cancel|don't|stop)\b/.test(transcript);
    sendBridge({ id: msg.id, payload: { value: yes && !no } });
    return;
  }

  // wallet_*/unlock_phone need real UI this harness doesn't have — log and leave unanswered
  // rather than pretending to handle it, same as this harness has no wallet sheets to render.
  await speak("I need you in the real app for that one.");
  log(`[bridge] no handler for "${msg.type}" in this harness — leaving it unanswered`);
}

async function onTaskFinished() {
  closeBridge();
  setStatus("re-arming wake-word detector…");
  firstChunkLogged = false;
  await startWakeWordCapture();
}

async function onWakeTriggered() {
  stopWakeWordCapture(); // only one mic owner at a time, same as BroBackgroundService.start()
  await speak("Yeah?");
  const prompt = await listen();
  if (!prompt) {
    await speak("Didn't catch that.");
    await startWakeWordCapture();
    return;
  }
  connectBridgeAndSendTask(prompt);
}
