// Isolated model-latency test: press the mic button, talk, press it again to stop. That's it —
// no wake word, no communicator, no tasks/tools, no judge-listening directed/complete logic. Just
// STT -> plain chat completion (agent.js's plainChat, same MODEL_PROVIDER as the real agent) ->
// TTS, with each stage's latency shown so it's actually possible to see how fast the model itself
// is, isolated from everything else in the real pipeline that might be adding delay.

const apiBaseEl = document.getElementById("apiBase");
const micBtn = document.getElementById("micBtn");
const resetBtn = document.getElementById("resetBtn");
const statusEl = document.getElementById("status");
const turnsEl = document.getElementById("turns");
const logEl = document.getElementById("log");

function setStatus(text) {
  statusEl.textContent = text;
}

function log(msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`;
  logEl.textContent += line + "\n";
  logEl.scrollTop = logEl.scrollHeight;
  console.log(msg);
}

function addTurn(role, text, timingHtml) {
  const div = document.createElement("div");
  div.className = `turn ${role}`;
  div.innerHTML = `<div class="label">${role}</div><div>${text}</div>` + (timingHtml ? `<div class="timing">${timingHtml}</div>` : "");
  turnsEl.appendChild(div);
  turnsEl.scrollTop = turnsEl.scrollHeight;
}

let apiBase = "";
let sessionToken = null;
let history = []; // [{role, content}, ...] — plain OpenAI shape, matches agent.js's plainChat

async function getDevToken() {
  const res = await fetch(`${apiBase}/auth/dev`, { method: "POST" });
  if (!res.ok) throw new Error(`/auth/dev -> ${res.status} (is ALLOW_DEV_LOGIN=1 set on that server?)`);
  const { sessionToken: token } = await res.json();
  return token;
}

resetBtn.addEventListener("click", () => {
  history = [];
  turnsEl.innerHTML = "";
  log("[reset] conversation cleared");
});

// --- Recording: press to start, press again to stop. Reuses server.js's /stt (Deepgram proxy) — ---
// no UtteranceEnd/speech_final/judge logic at all, just accumulate is_final transcripts until the
// person presses stop themselves; they're in full control of the turn boundary here.
let recording = false;
let sttSocket = null;
let mediaRecorder = null;
let micStream = null;
let transcript = "";
let recordStartedAt = 0;

async function startRecording() {
  if (!apiBase) {
    apiBase = apiBaseEl.value.trim().replace(/\/$/, "");
    apiBaseEl.disabled = true;
    sessionToken = await getDevToken();
    log(`got dev session token from ${apiBase}`);
  }

  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    log(`[stt] mic permission denied: ${e}`);
    return;
  }

  transcript = "";
  recordStartedAt = performance.now();
  const wsBase = apiBase.replace(/^http/, "ws");
  sttSocket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}`);

  sttSocket.addEventListener("open", () => {
    log("[stt] socket open");
    mediaRecorder = new MediaRecorder(micStream, { mimeType: "audio/webm" });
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
      return;
    }
    const alt = msg.channel?.alternatives?.[0]?.transcript;
    if (!alt) return;
    if (msg.is_final) {
      transcript = transcript ? `${transcript} ${alt}` : alt;
      log(`[stt] final: "${alt}"`);
    } else {
      setStatus(`listening… "${alt}"`);
    }
  });

  sttSocket.addEventListener("error", () => log("[stt] socket error"));

  recording = true;
  micBtn.textContent = "⏹ Stop";
  micBtn.classList.add("recording");
  setStatus("listening…");
}

async function stopRecording() {
  recording = false;
  micBtn.textContent = "🎤 Hold to talk";
  micBtn.classList.remove("recording");
  const sttMs = Math.round(performance.now() - recordStartedAt);
  setStatus("finishing up…");

  // Wait for MediaRecorder's actual 'stop' event (fires AFTER its final 'dataavailable'), not
  // just call .stop() and move on — that final chunk (often the last word or two, right up to
  // the moment the button was pressed) is generated asynchronously. Closing the socket before it
  // sends means it's silently dropped: the send() inside the dataavailable handler no-ops once
  // the socket's already closed. This was the actual "didn't catch anything" bug — confirmed
  // directly, every recording was losing its tail end.
  await new Promise((resolve) => {
    if (!mediaRecorder || mediaRecorder.state === "inactive") { resolve(); return; }
    mediaRecorder.addEventListener("stop", resolve, { once: true });
    mediaRecorder.stop();
  });
  micStream?.getTracks().forEach((t) => t.stop());

  // NOW give Deepgram a moment to actually transcribe that last chunk and send its final message
  // back — the socket has to still be OPEN to receive it, so this has to happen before close(),
  // not after (closing first, like the old code did, meant this wait was pointless: nothing could
  // arrive on an already-closed socket).
  await new Promise((r) => setTimeout(r, 800));
  if (sttSocket?.readyState === WebSocket.OPEN) sttSocket.close();

  const text = transcript.trim();
  if (!text) {
    setStatus("didn't catch anything");
    log("[stt] empty transcript, nothing sent");
    return;
  }

  setStatus(`sending: "${text}"`);
  addTurn("user", text, `recorded ${sttMs}ms`);
  history.push({ role: "user", content: text });

  await runChatAndSpeak(text);
}

micBtn.addEventListener("click", () => {
  if (recording) stopRecording();
  else startRecording().catch((e) => log(`[mic] ERROR: ${e.stack || e}`));
});

// --- Chat + TTS, with per-stage timing ---
async function runChatAndSpeak(text) {
  setStatus("thinking…");
  const t0 = performance.now();
  let reply, chatMs, serverMs;
  try {
    const res = await fetch(`${apiBase}/chat-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, message: text, history: history.slice(0, -1) }),
    });
    if (!res.ok) throw new Error(`/chat-test -> ${res.status}`);
    const data = await res.json();
    reply = data.reply;
    serverMs = data.ms; // server-reported model inference time, no network round trip
    chatMs = Math.round(performance.now() - t0); // includes network round trip
  } catch (e) {
    log(`[chat] failed: ${e}`);
    setStatus("chat failed");
    return;
  }

  history.push({ role: "assistant", content: reply });

  setStatus("speaking…");
  const t1 = performance.now();
  let ttsMs = null, playMs = null;
  try {
    const res = await fetch(`${apiBase}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, text: reply }),
    });
    if (!res.ok) throw new Error(`/tts -> ${res.status}`);
    const blob = await res.blob();
    ttsMs = Math.round(performance.now() - t1);
    const url = URL.createObjectURL(blob);
    const t2 = performance.now();
    await new Promise((resolve) => {
      const audio = new Audio(url);
      audio.onended = resolve;
      audio.onerror = resolve;
      audio.play().catch(resolve);
    });
    playMs = Math.round(performance.now() - t2);
    URL.revokeObjectURL(url);
  } catch (e) {
    log(`[tts] failed: ${e} — reply not spoken, text shown only`);
  }

  const timing = [
    `model: ${serverMs}ms (server) / ${chatMs}ms (incl. network)`,
    ttsMs !== null ? `tts synth: ${ttsMs}ms` : `tts: failed`,
    playMs !== null ? `playback: ${playMs}ms` : null,
    `total (stop → done speaking): ${Math.round(performance.now() - t0)}ms`,
  ].filter(Boolean).join(" · ");

  addTurn("assistant", reply, timing);
  log(`[chat] ${timing}`);
  setStatus("idle — press mic to talk");
}
