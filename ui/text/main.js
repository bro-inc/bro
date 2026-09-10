// Text-mode chat client — talks to the SAME /bridge socket + mainAgentTurn path the voice app
// uses (server.js's bridgeWss.on("connection")). No STT/TTS: a typed line is one "user_message",
// the main agent's reply comes back as "main_reply", and proactive pushes (a thread finishing, a
// notify_user heads-up, a pending item surfacing) arrive as "main_reply" with no id. After every
// reply we send "client_idle" so the server is free to surface the next queued thing — same signal
// ui/conversation sends when it goes back to wake-word-armed idle.

const API_BASE = (new URLSearchParams(location.search).get("api") || location.origin).replace(/\/$/, "");
const WS_BASE = API_BASE.replace(/^http/, "ws");
const HISTORY_KEY = "bro-text-history:" + API_BASE;

const scrollEl = document.getElementById("scroll");
const inputEl = document.getElementById("input");
const sendEl = document.getElementById("send");
const formEl = document.getElementById("composer");
const dotEl = document.getElementById("dot");
const statusTextEl = document.getElementById("statusText");
const clearEl = document.getElementById("clear");

let ws = null;
let token = null;
let history = load(); // [{role:"user"|"assistant", content}]
const pendingIds = new Set();
let typingRow = null;

// ---- boot ------------------------------------------------------------------------------------

render();
boot();

async function boot() {
  setStatus("off", "authenticating…");
  try {
    const res = await fetch(`${API_BASE}/auth/dev`, { method: "POST" });
    if (!res.ok) {
      setStatus("err", `/auth/dev → ${res.status}`);
      systemLine(`Auth failed (${res.status}). The server needs ALLOW_DEV_LOGIN=1 in its .env.`);
      return;
    }
    token = (await res.json()).sessionToken;
    connect();
  } catch (e) {
    setStatus("err", "server unreachable");
    systemLine(`Can't reach ${API_BASE}. Is the server running?`);
  }
}

function connect() {
  setStatus("off", "connecting…");
  ws = new WebSocket(`${WS_BASE}/bridge?token=${encodeURIComponent(token)}`);
  ws.onopen = () => { setStatus("on", "online"); refreshSendEnabled(); };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    onBridge(msg);
  };
  ws.onclose = () => {
    setStatus("off", "reconnecting…");
    refreshSendEnabled();
    setTimeout(() => { if (token) connect(); }, 1500);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ---- incoming ------------------------------------------------------------------------------------

function onBridge(msg) {
  if (msg.type === "task_working") {
    systemLine("Bro started working on something in the background");
    return;
  }

  if (msg.type === "browser_view") {
    handleBrowserView(msg);
    return;
  }

  if (msg.type === "main_reply" || msg.type === "main_reply_error") {
    const reactive = msg.id && pendingIds.has(msg.id);
    if (reactive) pendingIds.delete(msg.id);
    clearTyping();

    if (msg.type === "main_reply_error") {
      addBubble("in", "⚠️ " + (msg.error || "something went wrong"), { error: true });
    } else {
      const reply = (msg.reply || "").trim();
      if (reply && reply !== "NOT_FOR_ME") {
        addBubble("in", reply);
        history.push({ role: "assistant", content: reply });
        save();
      }
    }
    // Tell the server we're idle again so it can surface the next pending item / heads-up.
    sendJSON({ type: "client_idle" });
    return;
  }
}

// ---- outgoing ------------------------------------------------------------------------------------

formEl.addEventListener("submit", (e) => { e.preventDefault(); sendMessage(); });

inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
});
inputEl.addEventListener("input", autoGrow);

function sendMessage() {
  const text = inputEl.value.trim();
  if (!text || ws?.readyState !== WebSocket.OPEN) return;

  const snapshot = history.slice(); // prior turns only — `text` goes as its own field
  history.push({ role: "user", content: text });
  save();
  addBubble("out", text);

  inputEl.value = "";
  autoGrow();

  const id = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now() + Math.random());
  pendingIds.add(id);
  showTyping();
  sendJSON({ type: "user_message", id, text, history: snapshot });
}

function sendJSON(obj) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

clearEl.addEventListener("click", () => {
  history = [];
  save();
  scrollEl.innerHTML = "";
  systemLine("Conversation cleared on this device (the server keeps its own memory of it).");
});

// ---- rendering ------------------------------------------------------------------------------------

function render() {
  scrollEl.innerHTML = "";
  for (const m of history) addBubble(m.role === "user" ? "out" : "in", m.content, { quiet: true });
  scrollToEnd(true);
}

function addBubble(side, text, { error = false, quiet = false } = {}) {
  const row = document.createElement("div");
  row.className = "row " + side;
  const bubble = document.createElement("div");
  bubble.className = "bubble" + (error ? " err" : "");
  bubble.textContent = text;
  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = now();
  bubble.appendChild(meta);
  row.appendChild(bubble);
  scrollEl.appendChild(row);
  if (!quiet) scrollToEnd();
}

// --- live browser-view cards -------------------------------------------------------------------
// server pushes { type: "browser_view", taskId, state, liveUrl? }. "open" drops a card with an
// embedded live stream of that thread's browser; "paused"/"running"/"closed" update the badge on
// the card already there. Ephemeral — never saved to history; they're gone on reload (the stream
// URL dies with the session anyway).
const browserCards = new Map(); // taskId -> { card, frame, badge }

function handleBrowserView(msg) {
  const { taskId, state, liveUrl } = msg;
  let entry = browserCards.get(taskId);

  if (state === "open") {
    if (entry) { entry.card.remove(); browserCards.delete(taskId); } // stale card for a reused id — replace
    const card = document.createElement("div");
    card.className = "browser-card";
    const head = document.createElement("div");
    head.className = "bc-head";
    head.innerHTML = '<span class="bc-title">🌐 browser</span><span class="bc-time"></span><span class="bc-badge"></span><button class="bc-stop" type="button">Stop</button>';
    const frame = document.createElement("iframe");
    frame.className = "bc-frame";
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.setAttribute("loading", "lazy");
    frame.src = liveUrl || "about:blank";
    card.appendChild(head);
    card.appendChild(frame);
    head.querySelector(".bc-time").textContent = now();
    const stopBtn = head.querySelector(".bc-stop");
    stopBtn.addEventListener("click", () => {
      stopBtn.disabled = true;
      stopBtn.textContent = "stopping…";
      sendJSON({ type: "stop_thread", taskId });
    });
    scrollEl.appendChild(card);
    entry = { card, frame, badge: head.querySelector(".bc-badge"), stopBtn };
    browserCards.set(taskId, entry);
    setBrowserBadge(entry, "running");
    scrollToEnd();
    return;
  }

  if (!entry) return; // paused/running/closed for a card we never saw open — ignore

  if (state === "closed") {
    entry.card.classList.add("closed");
    entry.card.classList.remove("paused");
    entry.frame.src = "about:blank";
    if (entry.stopBtn) entry.stopBtn.remove();
  } else if (state === "paused") {
    entry.card.classList.add("paused");
  } else if (state === "running") {
    entry.card.classList.remove("paused");
  }
  setBrowserBadge(entry, state);
}

function setBrowserBadge(entry, state) {
  const label = state === "closed" ? "✓ closed" : state === "paused" ? "⏸ paused" : "live";
  const dot = state === "running" ? '<span class="live-dot"></span>' : "";
  entry.badge.innerHTML = dot + label;
}

function systemLine(text) {
  const el = document.createElement("div");
  el.className = "system";
  el.textContent = text;
  scrollEl.appendChild(el);
  scrollToEnd();
}

function showTyping() {
  clearTyping();
  typingRow = document.createElement("div");
  typingRow.className = "row in typing";
  typingRow.innerHTML = '<div class="bubble">Bro is typing<span class="dots"><span>.</span><span>.</span><span>.</span></span></div>';
  scrollEl.appendChild(typingRow);
  scrollToEnd();
}

function clearTyping() {
  if (typingRow) { typingRow.remove(); typingRow = null; }
}

function scrollToEnd(instant = false) {
  requestAnimationFrame(() => {
    scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: instant ? "auto" : "smooth" });
  });
}

function autoGrow() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + "px";
  refreshSendEnabled();
}

function refreshSendEnabled() {
  sendEl.disabled = !inputEl.value.trim() || ws?.readyState !== WebSocket.OPEN;
}

function setStatus(kind, text) {
  dotEl.className = "dot" + (kind === "on" ? " on" : kind === "err" ? " err" : "");
  statusTextEl.textContent = text;
}

function now() {
  const d = new Date();
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// ---- local persistence (display continuity only; server has its own memory) --------------------

function load() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.slice(-200) : [];
  } catch { return []; }
}
function save() {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-200))); } catch {}
}
