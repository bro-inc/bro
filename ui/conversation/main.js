// Continuous voice conversation: press "Start conversation" once, then just talk. Each time you
// stop talking, Deepgram's UtteranceEnd (server.js's /stt already asks for endpointing=1000 +
// utterance_end_ms=1000 — see server.js's comment on that) tells us the turn is over, we send the
// accumulated transcript to /chat-test, speak the reply via /tts, then automatically start
// listening again for the next turn. No push-to-talk, no wake word, no tasks/tools/communicator —
// just the two things asked for: notice when the person stops talking, and respond back.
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

function setStatus(text) {
  statusEl.textContent = text;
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
function listenOneTurn() {
  transcript = "";
  turnEnding = false;
  setStatus("listening…");
  partialEl.textContent = "";

  const wsBase = apiBase.replace(/^http/, "ws");
  sttSocket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(sessionToken)}`);

  sttSocket.addEventListener("open", () => {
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
      console.error(`[stt] ${msg.error}`);
      return;
    }

    // UtteranceEnd is the actual "they stopped talking" signal (see server.js's comment — a
    // ~1s pause with no new audio). speech_final on a Results message is a similar but noisier
    // signal Deepgram fires on quick word-boundary pauses too, so it's deliberately not used
    // here, same choice server.js already made for the wake-word test harness.
    if (msg.type === "UtteranceEnd") {
      finishTurn();
      return;
    }

    const alt = msg.channel?.alternatives?.[0]?.transcript;
    if (!alt) return;
    if (msg.is_final) {
      transcript = transcript ? `${transcript} ${alt}` : alt;
      partialEl.textContent = "";
    } else {
      partialEl.textContent = alt;
    }
  });

  sttSocket.addEventListener("error", () => console.error("[stt] socket error"));
}

// Called on UtteranceEnd. If nothing was actually said (mic open but silent, or only noise),
// just keep listening in the same turn rather than round-tripping an empty message.
async function finishTurn() {
  if (turnEnding) return;
  const text = transcript.trim();
  if (!text) return; // false alarm — stay in this same listening turn
  turnEnding = true;

  setStatus("thinking…");
  partialEl.textContent = "";

  // Same drain sequence as ui/chat-test: wait for MediaRecorder's real 'stop' (its last chunk is
  // async), THEN give Deepgram ~800ms to finalize before closing the socket out from under it.
  await new Promise((resolve) => {
    if (!mediaRecorder || mediaRecorder.state === "inactive") { resolve(); return; }
    mediaRecorder.addEventListener("stop", resolve, { once: true });
    mediaRecorder.stop();
  });
  await new Promise((r) => setTimeout(r, 800));
  if (sttSocket?.readyState === WebSocket.OPEN) sttSocket.close();

  addTurn("user", text);
  history.push({ role: "user", content: text });

  await runChatAndSpeak(text);

  if (live) listenOneTurn(); // next turn, automatically — no button
}

// --- Chat + TTS ---
async function runChatAndSpeak(text) {
  let reply;
  try {
    const res = await fetch(`${apiBase}/chat-test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, message: text, history: history.slice(0, -1) }),
    });
    if (!res.ok) throw new Error(`/chat-test -> ${res.status}`);
    reply = (await res.json()).reply;
  } catch (e) {
    console.error(`[chat] failed: ${e}`);
    setStatus("chat failed");
    return;
  }

  history.push({ role: "assistant", content: reply });
  addTurn("assistant", reply);

  setStatus("speaking…");
  try {
    const res = await fetch(`${apiBase}/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: sessionToken, text: reply }),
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
    console.error(`[tts] failed: ${e} — reply not spoken, text shown only`);
  }

  setStatus(live ? "listening…" : "idle");
}
