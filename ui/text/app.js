// Bro — text-mode chat app. Wired to the real backend (server.js/agent.js) over the same
// /bridge WebSocket protocol the old voice app used (see bridge.js) — just no mic, no
// background native service, no wake word. Runs both as a plain web page (Google sign-in falls
// back to the dev-login button; attachments use plain <input type=file>) and inside the
// Capacitor native shell, where window.Capacitor.Plugins.* (Preferences, GoogleSignIn) are
// auto-injected at runtime — no bundler/ESM import needed for either.

const API_BASE = window.__BRO_API_BASE__ || "http://localhost:8787";
const WS_BASE = API_BASE.replace(/^http/, "ws");
// Must match GOOGLE_WEB_CLIENT_ID in the backend's .env — see auth.js.
const GOOGLE_WEB_CLIENT_ID = "227114605213-84rtlb4o2ho7t4dg22mei2k4pado6s07.apps.googleusercontent.com";
const AVATAR = "assets/bro-avatar.png";

const Cap = window.Capacitor;
const Preferences = Cap?.Plugins?.Preferences;
const GoogleSignIn = Cap?.Plugins?.GoogleSignIn;
// On-device card vault (both native platforms — see CardVaultPlugin.kt/CardVaultPlugin.swift):
// cards are generated, stored, AND decrypted entirely on the phone, gated by a real biometric
// prompt for every decrypt. Same runtime-injection pattern as the other two — undefined on plain
// web, where handlePickCard/handleSaveCard below fall back to "no saved cards yet."
const CardVault = Cap?.Plugins?.CardVault;
// The real proximity-gated, always-listening voice pipeline (BroBackgroundService — see
// project.md), both native platforms. When present, voice mode hands off to it entirely (no mic
// button — see applyMode/startNativeVoice below); on plain web, voice mode falls back to the
// press-to-talk /stt+/bridge+/tts engine further down this file.
const BroBackground = Cap?.Plugins?.BroBackground;
// One-time location fix (@capacitor/geolocation) so agent.js's formatNow knows the person's real
// timezone, not the server's — undefined on plain web (no native permission system to ask
// through), where the backend just keeps falling back to server-local time as it always has.
const Geolocation = Cap?.Plugins?.Geolocation;

function randomId() {
  return crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function formatTime(at) { return new Date(at || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ==== DOM refs =================================================================================
const loginScreen = document.getElementById("loginScreen");
const chatScreen = document.getElementById("chatScreen");
const googleBtn = document.getElementById("googleBtn");
const devLoginBtn = document.getElementById("devLoginBtn");
const headerStatus = document.getElementById("headerStatus");
const signOutBtn = document.getElementById("signOutBtn");
const resetAccountBtn = document.getElementById("resetAccountBtn");

const messageList = document.getElementById("messageList");
const composerInput = document.getElementById("composerInput");
const sendBtn = document.getElementById("sendBtn");
const reactionPicker = document.getElementById("reactionPicker");
const pickerBackdrop = document.getElementById("pickerBackdrop");
const emojiBtn = document.querySelector(".emoji-btn");
const emojiPanel = document.getElementById("emojiPanel");

const attachBtn = document.getElementById("attachBtn");
const attachSheet = document.getElementById("attachSheet");
const attachCamera = document.getElementById("attachCamera");
const attachLibrary = document.getElementById("attachLibrary");
const attachCancel = document.getElementById("attachCancel");
const cameraInput = document.getElementById("cameraInput");
const libraryInput = document.getElementById("libraryInput");
const attachFile = document.getElementById("attachFile");
const fileInput = document.getElementById("fileInput");

const walletOverlay = document.getElementById("walletOverlay");
const walletSheetBody = document.getElementById("sheetBody");

const threadsScreen = document.getElementById("threadsScreen");
const threadsRefreshBtn = document.getElementById("threadsRefreshBtn");
const threadsList = document.getElementById("threadsList");
const budgetCard = document.getElementById("budgetCard");
const budgetAmount = document.getElementById("budgetAmount");
const budgetFill = document.getElementById("budgetFill");
const budgetNote = document.getElementById("budgetNote");
const budgetEditBtn = document.getElementById("budgetEditBtn");
const budgetForm = document.getElementById("budgetForm");
const budgetInput = document.getElementById("budgetInput");
const budgetPill = document.getElementById("budgetPill");
const budgetPillText = document.getElementById("budgetPillText");
const budgetPillFill = document.getElementById("budgetPillFill");
const bottomTabs = document.getElementById("bottomTabs");
const tabChatBtn = document.getElementById("tabChatBtn");
const tabThreadsBtn = document.getElementById("tabThreadsBtn");
const tabMemoryBtn = document.getElementById("tabMemoryBtn");
const tabGoalsBtn = document.getElementById("tabGoalsBtn");

const goalsScreen = document.getElementById("goalsScreen");
const goalsList = document.getElementById("goalsList");
const goalsCount = document.getElementById("goalsCount");
const goalsBroLine = document.getElementById("goalsBroLine");
const goalInput = document.getElementById("goalInput");
const goalAddBtn = document.getElementById("goalAddBtn");

const memoryScreen = document.getElementById("memoryScreen");
const memoryRefreshBtn = document.getElementById("memoryRefreshBtn");
const memoryFilesList = document.getElementById("memoryFilesList");
const memoryUpBtn = document.getElementById("memoryUpBtn");
const memoryPathTitle = document.getElementById("memoryPathTitle");
const memoryFileScreen = document.getElementById("memoryFileScreen");
const memoryFileBackBtn = document.getElementById("memoryFileBackBtn");
const memoryFileTitle = document.getElementById("memoryFileTitle");
const memoryFileContent = document.getElementById("memoryFileContent");

const voiceScreen = document.getElementById("voiceScreen");
const modeToggleBtn = document.getElementById("modeToggleBtn");
const voiceModeToggleBtn = document.getElementById("voiceModeToggleBtn");
const voiceAvatarWrap = document.getElementById("voiceAvatarWrap");
const voiceCaption = document.getElementById("voiceCaption");
const voiceStatus = document.getElementById("voiceStatus");
const voiceMicBtn = document.getElementById("voiceMicBtn");
const proximityBadge = document.getElementById("proximityBadge");
const proximityState = document.getElementById("proximityState");
const proximityDb = document.getElementById("proximityDb");
const proximityL = document.getElementById("proximityL");
const proximityR = document.getElementById("proximityR");

// ==== Session / auth ===========================================================================
let currentSessionToken = null;
let currentUserId = null;

// Session tokens are signed, not encrypted (see auth.js) — the userId is plain base64url JSON in
// the token body, safe to read client-side without the server's secret. Used only to scope the
// local chat-log cache per account, never sent anywhere or trusted for auth.
function decodeUserId(token) {
  try {
    const body = String(token).split(".")[0];
    const padded = body.replace(/-/g, "+").replace(/_/g, "/").padEnd(body.length + ((4 - (body.length % 4)) % 4), "=");
    return JSON.parse(atob(padded)).userId || null;
  } catch {
    return null;
  }
}

async function getStoredToken() {
  if (Preferences) {
    const { value } = await Preferences.get({ key: "sessionToken" });
    return value || null;
  }
  return localStorage.getItem("bro_session_token");
}
async function setStoredToken(token) {
  if (Preferences) await Preferences.set({ key: "sessionToken", value: token });
  else localStorage.setItem("bro_session_token", token);
}

async function checkSession() {
  const token = await getStoredToken();
  if (token) enterApp(token);
  else loginScreen.classList.remove("hidden");
}

function enterApp(token) {
  currentSessionToken = token;
  currentUserId = decodeUserId(token);
  loadChatLog();
  loginScreen.classList.add("hidden");
  applyMode(mode, { persist: false });
  replayChatLog();
  connectBridge();
  syncTimezone();
  budgetRequest("get");
}

// Best-effort, fire-and-forget — permission denied, no native Geolocation plugin (plain web), or
// a failed fix all just mean this silently does nothing; the backend already falls back to
// server-local time for any account it's never heard a location from (see userSettings.js). Runs
// once per app launch rather than continuously — a real ongoing location watch would need its own
// justification (and its own, scarier permission prompt) this doesn't have; a person's timezone
// essentially never changes mid-session, and if they do fly somewhere, the next app launch fixes it.
async function syncTimezone() {
  if (!Geolocation) return;
  try {
    // Explicitly the coarseLocation alias only — its default (no `permissions` filter) requests
    // BOTH the location alias (needs ACCESS_COARSE_LOCATION *and* ACCESS_FINE_LOCATION) and
    // coarseLocation, and Capacitor throws synchronously if any permission string in ANY
    // requested alias isn't declared in AndroidManifest.xml. This app only declares
    // ACCESS_COARSE_LOCATION on purpose (coarse is all a timezone lookup needs) — confirmed
    // directly as a real bug, by request: the unfiltered call failed outright with "Missing the
    // following permissions in AndroidManifest.xml" before ever showing a prompt. Harmless on iOS,
    // which ignores the alias split.
    const perm = await Geolocation.requestPermissions({ permissions: ["coarseLocation"] });
    const granted = perm?.coarseLocation === "granted" || perm?.location === "granted";
    if (!granted) return;
    const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 15000 });
    await fetch(`${API_BASE}/account/location`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken, lat: pos.coords.latitude, lng: pos.coords.longitude }),
    });
  } catch (e) {
    logToServer(`[timezone] location fix failed: ${e?.message ?? e}`);
  }
}

// WKWebView/WebView console.log doesn't reliably surface anywhere easy to read without the phone
// physically plugged in and remote-debugged, so a real failure here posts straight to server.js's
// /log instead, landing in diag.log next to every other server-side line — same reasoning as the
// native BroBackgroundPlugin.log() on iOS. Fire-and-forget, never throws.
function logToServer(message) {
  fetch(`${API_BASE}/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  }).catch(() => {});
}

async function completeLogin(sessionToken) {
  await setStoredToken(sessionToken);
  enterApp(sessionToken);
}

// Drops the stored session, back to the login screen — for testing as a different account
// (Google sign-in with a different account, or the shared dev account again). The chat-log cache
// is scoped per-userId (see chatLogKey) so it's left on disk untouched here: signing back into
// THIS account later restores its own transcript, and a different account signing in on this
// device gets its own separate cache, never this one's messages. Server-side state (memory,
// reminders, onboarding stage, wallet) is untouched either way — this only resets what's local.
async function signOut() {
  try { ws?.close(); } catch {}
  ws = null;
  pendingOutbound = null; // never carry one account's in-flight message into the next account's session
  disarmSendWatchdog();
  awaitingReply = false;
  currentSessionToken = null;
  currentUserId = null;
  if (Preferences) await Preferences.remove({ key: "sessionToken" });
  else localStorage.removeItem("bro_session_token");
  chatLog = [];
  messageList.innerHTML = "";
  chatScreen.classList.add("hidden");
  threadsScreen.classList.add("hidden");
  goalsScreen.classList.add("hidden");
  memoryScreen.classList.add("hidden");
  memoryFileScreen.classList.add("hidden");
  bottomTabs.classList.add("hidden");
  voiceScreen.classList.add("hidden"); // in case sign-out happens while in voice mode
  loginScreen.classList.remove("hidden");
}

signOutBtn.addEventListener("click", () => {
  if (confirm("Sign out and switch accounts?")) signOut();
});

// Wipes THIS account's server-side state (memory, reminders, onboarding stage, conversation
// history — see server.js /account/reset) and the local transcript, then re-arms the client_idle
// ping so a fresh onboarding kickoff can fire right away — same session, no sign-out needed, for
// repeatedly re-testing first-contact flows.
async function resetAccount() {
  try {
    const res = await fetch(`${API_BASE}/account/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken }),
    });
    if (!res.ok) throw new Error(`reset failed (${res.status})`);
    chatLog = [];
    try { localStorage.removeItem(chatLogKey()); } catch {}
    messageList.innerHTML = "";
    sendClientIdle(); // nothing was pending a moment ago either, but this is what lets the fresh onboarding kickoff actually fire now that the stage file's gone
  } catch (e) {
    console.error("[account] reset failed", e);
    alert("Reset failed — check the server's running and reachable.");
  }
}

resetAccountBtn.addEventListener("click", () => {
  if (confirm("Reset this account's memory, reminders, and chat history? This can't be undone.")) resetAccount();
});

// Read-only "what's alive right now" list (server.js /threads/list) — name + status only, no
// actions. Refreshed on open / on the manual refresh button, not pushed live.
function renderThreads(threads) {
  threadsList.innerHTML = "";
  if (!threads.length) {
    threadsList.innerHTML = `<div class="threads-empty">Nothing running right now.</div>`;
    return;
  }
  for (const t of threads) {
    const row = document.createElement("div");
    row.className = "thread-row";

    const text = document.createElement("div");
    text.className = "thread-text";
    const desc = document.createElement("div");
    desc.className = "thread-name";
    desc.textContent = t.description || t.thread_id;
    text.appendChild(desc);

    // The row's own description is clamped to 2 lines (.thread-name) so a long brief gets cut
    // off with an ellipsis — tapping the row just shows the whole thing, same overlay-on-tap
    // pattern as a chat photo (openImgOverlay), not a full screen or a new route.
    row.addEventListener("click", () => openThreadDescOverlay(t.description || t.thread_id));

    const status = document.createElement("div");
    status.className = `thread-status ${t.status}`;
    status.textContent = t.status === "parked" ? "Parked" : "Running";

    row.appendChild(text);
    row.appendChild(status);
    threadsList.appendChild(row);
  }
}

// Daily budget card (server.js /budget/*) — today's estimated spend vs. the cap, as a bar that
// goes orange past 80% and red once it's used up (threads stopped, Bro quiet until tomorrow).
const money = (n) => `$${n < 1 && n > 0 ? n.toFixed(3).replace(/0$/, "") : n.toFixed(2)}`;
function renderBudget(b) {
  const frac = b.limitUsd > 0 ? Math.min(1, b.spentUsd / b.limitUsd) : 1;
  budgetAmount.textContent = `${money(b.spentUsd)} of ${money(b.limitUsd)}`;
  budgetFill.style.width = `${frac * 100}%`;
  budgetCard.classList.toggle("over", b.over);
  budgetCard.classList.toggle("low", !b.over && frac >= 0.8);
  budgetNote.textContent = b.over
    ? "Used up — threads stopped. Reopens tomorrow, or raise it."
    : `${money(Math.max(0, b.limitUsd - b.spentUsd))} left today`;
  budgetInput.value = b.limitUsd;
  budgetPillText.textContent = `${money(b.spentUsd)} / ${money(b.limitUsd)}`;
  budgetPillFill.style.width = `${frac * 100}%`;
  budgetPill.classList.toggle("over", b.over);
  budgetPill.classList.toggle("low", !b.over && frac >= 0.8);
}

async function budgetRequest(action, body = {}) {
  try {
    const res = await fetch(`${API_BASE}/budget/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken, ...body }),
    });
    if (!res.ok) throw new Error(`budget/${action} failed (${res.status})`);
    renderBudget(await res.json());
    return true;
  } catch (e) {
    console.error("[budget]", e);
    budgetNote.textContent = "Couldn't load the budget — check your connection.";
    return false;
  }
}

// Header pill → the Threads tab with the cap editor already open.
budgetPill.addEventListener("click", () => {
  applyTab("threads");
  budgetForm.classList.remove("hidden");
  budgetEditBtn.textContent = "Cancel";
});
// Spend moves on every model call, including threads working in the background — a light poll
// keeps the header pill honest without the server pushing anything.
setInterval(() => { if (currentSessionToken && !document.hidden) budgetRequest("get"); }, 30_000);

budgetEditBtn.addEventListener("click", () => {
  const opening = budgetForm.classList.contains("hidden");
  budgetForm.classList.toggle("hidden", !opening);
  budgetEditBtn.textContent = opening ? "Cancel" : "Edit";
  if (opening) budgetInput.focus();
});
budgetForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const limitUsd = Number(budgetInput.value);
  if (!Number.isFinite(limitUsd) || limitUsd < 0) return;
  if (await budgetRequest("set", { limitUsd })) {
    budgetForm.classList.add("hidden");
    budgetEditBtn.textContent = "Edit";
  }
});

async function refreshThreads() {
  budgetRequest("get");
  threadsList.innerHTML = `<div class="threads-empty">Loading...</div>`;
  try {
    const res = await fetch(`${API_BASE}/threads/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken }),
    });
    if (!res.ok) throw new Error(`threads/list failed (${res.status})`);
    const { threads } = await res.json();
    renderThreads(threads || []);
  } catch (e) {
    console.error("[threads] refresh failed", e);
    threadsList.innerHTML = `<div class="threads-empty">Couldn't load threads — check your connection.</div>`;
  }
}

// Bottom tab bar — Messages/Threads, independent of the text/voice mode toggle (applyMode,
// below): the tab bar itself only ever shows in text mode (voice is still its own full-screen
// takeover), but which of chatScreen/threadsScreen is underneath is tracked separately here.
let activeTab = "chat";
function applyTab(tab) {
  activeTab = tab;
  const isThreads = tab === "threads";
  const isMemory = tab === "memory";
  const isGoals = tab === "goals";
  chatScreen.classList.toggle("hidden", isThreads || isMemory || isGoals || mode === "voice");
  threadsScreen.classList.toggle("hidden", !isThreads || mode === "voice");
  goalsScreen.classList.toggle("hidden", !isGoals || mode === "voice");
  memoryScreen.classList.toggle("hidden", !isMemory || mode === "voice");
  if (!isMemory) memoryFileScreen.classList.add("hidden"); // leaving the tab always drops back to the file list, not a stale open file
  tabChatBtn.classList.toggle("active", !isThreads && !isMemory && !isGoals);
  tabThreadsBtn.classList.toggle("active", isThreads);
  tabGoalsBtn.classList.toggle("active", isGoals);
  tabMemoryBtn.classList.toggle("active", isMemory);
  if (mode === "voice") return;
  if (isThreads) refreshThreads();
  if (isMemory) refreshMemory();
  if (isGoals) refreshGoals();
}
tabChatBtn.addEventListener("click", () => applyTab("chat"));
tabThreadsBtn.addEventListener("click", () => applyTab("threads"));
tabMemoryBtn.addEventListener("click", () => applyTab("memory"));
tabGoalsBtn.addEventListener("click", () => applyTab("goals"));
threadsRefreshBtn.addEventListener("click", () => refreshThreads());
memoryRefreshBtn.addEventListener("click", () => refreshMemory());

// Goals tab — the person's goals list (server.js /goals/*), shared with Bro: the main agent reads
// it every turn and edits it with its own add_goal/update_goal/remove_goal tools (which push a
// "goals_changed" over the socket so an open tab refreshes live). Every route returns the whole
// list after the change, so each action just re-renders from that.
function renderGoals(goals) {
  goalsList.innerHTML = "";
  goalsCount.textContent = goals.length ? `${goals.length} goal${goals.length === 1 ? "" : "s"}` : "";
  goalsBroLine.textContent = goals.length
    ? "I'm on these. Add anything else you're going for."
    : "What are you going for? Add it here or just tell me.";
  for (const g of goals) {
    const row = document.createElement("div");
    row.className = "goal-row";

    const text = document.createElement("div");
    text.className = "goal-text";
    const name = document.createElement("div");
    name.className = "goal-name";
    name.textContent = g.text;
    text.appendChild(name);
    if (g.details) {
      const details = document.createElement("div");
      details.className = "goal-details";
      details.textContent = g.details;
      text.appendChild(details);
      // Details are clamped to 2 lines — tap to read the whole thing, same overlay as a thread row.
      text.addEventListener("click", () => openThreadDescOverlay(`${g.text}\n\n${g.details}`));
    }
    row.appendChild(text);

    if (g.by === "bro") {
      const by = document.createElement("div");
      by.className = "goal-by";
      by.textContent = "from Bro";
      row.appendChild(by);
    }

    const remove = document.createElement("button");
    remove.className = "goal-remove";
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove goal: ${g.text}`);
    remove.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
    remove.addEventListener("click", () => goalsRequest("remove", { id: g.id }));
    row.appendChild(remove);

    goalsList.appendChild(row);
  }
}

async function goalsRequest(action, body = {}) {
  try {
    const res = await fetch(`${API_BASE}/goals/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken, ...body }),
    });
    if (!res.ok) throw new Error(`goals/${action} failed (${res.status})`);
    const { goals } = await res.json();
    renderGoals(goals || []);
    return true;
  } catch (e) {
    console.error("[goals]", e);
    goalsBroLine.textContent = "Couldn't reach the server — check your connection.";
    return false;
  }
}

function refreshGoals() {
  return goalsRequest("list");
}

async function submitGoal() {
  const text = goalInput.value.trim();
  if (!text) return;
  goalInput.value = "";
  if (!(await goalsRequest("add", { text }))) goalInput.value = text; // don't lose what they typed
}
goalAddBtn.addEventListener("click", submitGoal);
goalInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submitGoal(); });

// Memory tab — list every file under .memory/ (server.js /memory/list), tap one to read it
// (server.js /memory/read). Read-only, same refresh-on-open pattern as the threads tab.
// The server hands back a flat list of relative paths (files.js's listWorkspaceFilesRecursive) —
// this browses it like a real folder tree client-side rather than a 100-item flat wall. `memoryTree`
// stays the raw flat list from the last refresh; `memoryPath` is the folder currently open ("" =
// root); navigating into/out of a folder just re-renders from the same list, no re-fetch.
let memoryTree = [];
let memoryPath = "";

// Immediate children of `prefix` only (one level deep) — a subfolder collapses everything under
// it into one row rather than flattening the whole tree, same as any normal file browser.
function memoryEntriesAt(prefix) {
  const seen = new Map();
  const skip = prefix ? prefix.length + 1 : 0;
  for (const full of memoryTree) {
    if (prefix && !full.startsWith(prefix + "/")) continue;
    if (!prefix && full.includes("/")) {
      const dirName = full.slice(0, full.indexOf("/"));
      if (!seen.has(dirName)) seen.set(dirName, { name: dirName, isDir: true, fullPath: dirName });
      continue;
    }
    const rest = prefix ? full.slice(skip) : full;
    const slash = rest.indexOf("/");
    if (slash === -1) {
      seen.set(rest, { name: rest, isDir: false, fullPath: full });
    } else {
      const dirName = rest.slice(0, slash);
      const fullPath = `${prefix}/${dirName}`;
      if (!seen.has(dirName)) seen.set(dirName, { name: dirName, isDir: true, fullPath });
    }
  }
  return [...seen.values()].sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name)));
}

function renderMemoryFolder() {
  memoryPathTitle.textContent = memoryPath || "Memory";
  memoryUpBtn.classList.toggle("hidden", !memoryPath);
  memoryFilesList.innerHTML = "";
  const entries = memoryEntriesAt(memoryPath);
  if (!entries.length) {
    memoryFilesList.innerHTML = `<div class="threads-empty">Nothing here yet.</div>`;
    return;
  }
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "thread-row memory-file-row";
    const text = document.createElement("div");
    text.className = "thread-text";
    const name = document.createElement("div");
    name.className = "thread-name";
    name.textContent = entry.isDir ? `📁 ${entry.name}` : entry.name;
    text.appendChild(name);
    row.appendChild(text);
    row.addEventListener("click", () => {
      if (entry.isDir) { memoryPath = entry.fullPath; renderMemoryFolder(); }
      else openMemoryFile(entry.fullPath);
    });
    memoryFilesList.appendChild(row);
  }
}
memoryUpBtn.addEventListener("click", () => {
  memoryPath = memoryPath.includes("/") ? memoryPath.slice(0, memoryPath.lastIndexOf("/")) : "";
  renderMemoryFolder();
});

async function refreshMemory() {
  memoryPath = ""; // always back to root on open/refresh — same as the threads tab's own refresh
  memoryFilesList.innerHTML = `<div class="threads-empty">Loading...</div>`;
  try {
    const res = await fetch(`${API_BASE}/memory/list`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken }),
    });
    if (!res.ok) throw new Error(`memory/list failed (${res.status})`);
    const { files } = await res.json();
    memoryTree = files || [];
    renderMemoryFolder();
  } catch (e) {
    console.error("[memory] refresh failed", e);
    memoryFilesList.innerHTML = `<div class="threads-empty">Couldn't load memory — check your connection.</div>`;
  }
}

async function openMemoryFile(path) {
  memoryFileTitle.textContent = path;
  memoryFileContent.textContent = "Loading...";
  memoryFileScreen.classList.remove("hidden");
  try {
    const res = await fetch(`${API_BASE}/memory/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken, path }),
    });
    if (!res.ok) throw new Error(`memory/read failed (${res.status})`);
    const { content, binary } = await res.json();
    memoryFileContent.textContent = binary ? "Can't preview this file type here." : (content || "(empty)");
  } catch (e) {
    console.error("[memory] read failed", e);
    memoryFileContent.textContent = "Couldn't load this file — check your connection.";
  }
}
memoryFileBackBtn.addEventListener("click", () => memoryFileScreen.classList.add("hidden"));

googleBtn.addEventListener("click", async () => {
  if (!GoogleSignIn) {
    alert("Google sign-in only works in the installed app — use the test account below for now.");
    return;
  }
  try {
    await GoogleSignIn.initialize({ clientId: GOOGLE_WEB_CLIENT_ID });
    const result = await GoogleSignIn.signIn();
    const idToken = result?.authentication?.idToken ?? result?.idToken;
    loginScreen.classList.add("hidden");
    const res = await fetch(`${API_BASE}/auth/google`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    });
    if (!res.ok) throw new Error(`auth failed (${res.status})`);
    const body = await res.json();
    await completeLogin(body.sessionToken);
  } catch (e) {
    console.error("[auth] google sign-in failed", e);
    loginScreen.classList.remove("hidden"); // back to the login screen, not stuck on the spinner
    alert("Sign-in failed — try again.");
  }
});

devLoginBtn.addEventListener("click", async () => {
  try {
    const res = await fetch(`${API_BASE}/auth/dev`, { method: "POST" });
    if (!res.ok) throw new Error(`dev login unavailable (${res.status})`);
    const body = await res.json();
    await completeLogin(body.sessionToken);
  } catch (e) {
    console.error("[auth] dev login failed", e);
    alert("Dev login isn't enabled on this server (needs ALLOW_DEV_LOGIN=1).");
  }
});

// ==== Local screenshot/photo cache (IndexedDB) — survives reload/server restart/TTL ===========
const IMG_DB = "bro-img-cache";
const IMG_STORE = "shots";
function imgDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IMG_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IMG_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function imgPut(key, blob) {
  const db = await imgDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IMG_STORE, "readwrite");
    tx.objectStore(IMG_STORE).put(blob, key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}
async function imgGet(key) {
  const db = await imgDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IMG_STORE, "readonly");
    const req = tx.objectStore(IMG_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

// ==== Chat log persistence (localStorage) — the transcript survives reload/relaunch ============
// Keyed per-userId (see chatLogKey) so switching accounts on one device never shows one person's
// messages to another — the old single global key meant signOut() had to nuke the transcript on
// every sign-out just to avoid that leak, which also threw away your OWN history when signing
// back into the same account. Scoping by user fixes both at once.
const CHAT_LOG_LEGACY_KEY = "bro_chat_log"; // pre-scoping key, kept only as a signed-out fallback
const CHAT_LOG_MAX = 300;
let chatLog = [];

function chatLogKey() {
  return currentUserId ? `bro_chat_log_${currentUserId}` : CHAT_LOG_LEGACY_KEY;
}

function loadChatLog() {
  try { chatLog = JSON.parse(localStorage.getItem(chatLogKey()) || "[]"); } catch { chatLog = []; }
}

function saveChatLog() {
  if (chatLog.length > CHAT_LOG_MAX) chatLog = chatLog.slice(-CHAT_LOG_MAX);
  try { localStorage.setItem(chatLogKey(), JSON.stringify(chatLog)); } catch {}
}

async function replayChatLog() {
  for (const entry of chatLog) {
    if (entry.kind === "text") addTextRow(entry, { replay: true });
    else if (entry.kind === "img") await addImgRow(entry, { replay: true });
    else if (entry.kind === "card") buildBrowserCard(entry.taskId, entry.state, entry.liveUrl);
  }
}

function scrollToBottom() {
  requestAnimationFrame(() => { messageList.scrollTop = messageList.scrollHeight; });
}

// ==== Text bubble rows ==========================================================================
function addTextRow(entry, { replay = false } = {}) {
  const { id, from, text, at, isError } = entry;
  const row = document.createElement("div");
  row.className = "msg-row" + (from === "me" ? " mine" : "");
  row.dataset.id = id;

  if (from === "bot") {
    const av = document.createElement("img");
    av.src = AVATAR; av.className = "avatar"; av.alt = "";
    row.appendChild(av);
  }

  const col = document.createElement("div");
  col.className = "msg-col";

  const bubble = document.createElement("div");
  bubble.className = "bubble" + (isError ? " err" : "");
  bubble.textContent = text;
  paintReactionBadges(bubble, entry);
  attachLongPress(bubble, id);
  col.appendChild(bubble);

  const meta = document.createElement("div");
  meta.className = "meta-row";
  meta.innerHTML = from === "me" ? `<span>${formatTime(at)}</span><span class="checkmark">✓</span>` : `<span>${formatTime(at)}</span>`;
  col.appendChild(meta);

  row.appendChild(col);
  messageList.appendChild(row);
  scrollToBottom();

  if (!replay) {
    chatLog.push({ id, kind: "text", from, text, at, isError: !!isError });
    saveChatLog();
  }
}

function paintReactionBadges(bubbleOrWrap, entry) {
  if (entry.reaction) {
    const b = document.createElement("div");
    b.className = "reaction-badge";
    b.textContent = entry.reaction;
    bubbleOrWrap.appendChild(b);
  }
  if (entry.agentReaction) {
    const b = document.createElement("div");
    b.className = "agent-reaction-badge";
    b.textContent = entry.agentReaction;
    bubbleOrWrap.appendChild(b);
  }
}

// ==== Image rows (screenshots the agent sends, and photos the user attaches) ==================
// entry: { id, from, at, url? (fresh "/shot/<id>"), k? (replay — IndexedDB key only), localBlob? (just-picked file, shown instantly before the upload round trip resolves) }
async function addImgRow(entry, { replay = false } = {}) {
  const { id, from, at } = entry;
  const row = document.createElement("div");
  row.className = "msg-row" + (from === "me" ? " mine" : "");
  row.dataset.id = id;

  if (from === "bot") {
    const av = document.createElement("img");
    av.src = AVATAR; av.className = "avatar"; av.alt = "";
    row.appendChild(av);
  }

  const col = document.createElement("div");
  col.className = "msg-col";
  const wrap = document.createElement("div");
  wrap.className = "chat-img-wrap";
  const img = document.createElement("img");
  img.className = "chat-img";
  const gone = (why) => img.replaceWith(Object.assign(document.createElement("div"), { className: "chat-img-gone", textContent: why }));
  img.addEventListener("click", () => { if (img.src) openImgOverlay(img.src); });
  wrap.appendChild(img);
  paintReactionBadges(wrap, entry);
  attachLongPress(wrap, id);
  col.appendChild(wrap);

  const meta = document.createElement("div");
  meta.className = "meta-row";
  meta.innerHTML = from === "me" ? `<span>${formatTime(at)}</span><span class="checkmark">✓</span>` : `<span>${formatTime(at)}</span>`;
  col.appendChild(meta);

  row.appendChild(col);
  messageList.appendChild(row);
  scrollToBottom();

  const cacheKey = entry.k || `local:${id}`;

  if (entry.localBlob) {
    img.src = URL.createObjectURL(entry.localBlob);
    imgPut(cacheKey, entry.localBlob).catch(() => {});
    if (!replay) { chatLog.push({ id, kind: "img", from, k: cacheKey, at }); saveChatLog(); }
    return;
  }
  if (entry.k) {
    const blob = await imgGet(entry.k);
    if (blob) img.src = URL.createObjectURL(blob);
    else gone("photo unavailable");
    return;
  }
  if (entry.url) {
    try {
      const r = await fetch(`${API_BASE}${entry.url}?token=${encodeURIComponent(currentSessionToken || "")}`);
      if (!r.ok) throw new Error(String(r.status));
      const blob = await r.blob();
      img.src = URL.createObjectURL(blob);
      imgPut(cacheKey, blob).catch(() => {});
    } catch {
      gone("photo expired");
    }
    if (!replay) { chatLog.push({ id, kind: "img", from, k: cacheKey, at }); saveChatLog(); }
  }
}

function openImgOverlay(src) {
  const ov = document.createElement("div");
  ov.className = "img-overlay";
  const big = document.createElement("img");
  big.src = src;
  ov.appendChild(big);
  ov.addEventListener("click", () => ov.remove());
  document.body.appendChild(ov);
}

function openThreadDescOverlay(text) {
  const ov = document.createElement("div");
  ov.className = "thread-desc-overlay";
  const card = document.createElement("div");
  card.className = "thread-desc-card";
  card.textContent = text;
  ov.appendChild(card);
  ov.addEventListener("click", () => ov.remove());
  document.body.appendChild(ov);
}

// ==== Typing indicator (real — shown while awaiting a reply, and between multi-bubble chunks) ==
let typingRow = null;
function showTyping() {
  if (typingRow) return;
  typingRow = document.createElement("div");
  typingRow.className = "msg-row";
  const av = document.createElement("img");
  av.src = AVATAR; av.className = "avatar"; av.alt = "";
  typingRow.appendChild(av);
  const col = document.createElement("div");
  col.className = "msg-col";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.innerHTML = '<span class="typing-dots"><span></span><span></span><span></span></span>';
  col.appendChild(bubble);
  typingRow.appendChild(col);
  messageList.appendChild(typingRow);
  scrollToBottom();
}
function hideTyping() {
  if (typingRow) { typingRow.remove(); typingRow = null; }
}

// ==== Sending + receiving =======================================================================
let awaitingReply = false;

// A user_message sent while the bridge is mid-reconnect (ws null/CONNECTING/CLOSED — the exact
// window right after a server redeploy drops the socket) used to just vanish: `ws?.send(...)`
// either throws (CONNECTING) or silently no-ops (CLOSED), the server never sees it, no reply ever
// comes back, and awaitingReply/the typing indicator were stuck true forever — worse, sendMessage
// early-returns while awaitingReply is true, so the person couldn't send anything else either,
// confirmed directly as a real, reproducible bug by request (typed "hi" mid-redeploy, stuck on
// "..." with no way to retype). pendingOutbound holds the one message that couldn't go out yet;
// connectBridge's own "open" handler flushes it the instant the socket's back — same
// queue-and-flush-on-reconnect shape bridge.js's notifyOrQueue already uses for server->client
// pushes, just the client->server direction of the same problem.
let pendingOutbound = null;
// Backstop for the genuinely-lost case (the reconnect itself never happens in time, or the server
// silently drops it) — without this, a failed send still hangs on "..." forever with no way out.
let sendWatchdog = null;
const SEND_WATCHDOG_MS = 20000;

function armSendWatchdog() {
  clearTimeout(sendWatchdog);
  sendWatchdog = setTimeout(() => {
    pendingOutbound = null;
    hideTyping();
    awaitingReply = false;
    voicePendingId = null;
    addTextRow({ id: randomId(), kind: "text", from: "bot", text: "that didn't seem to send — try again?", at: Date.now(), isError: true });
  }, SEND_WATCHDOG_MS);
}
function disarmSendWatchdog() {
  clearTimeout(sendWatchdog);
  sendWatchdog = null;
}

// Sends now if the bridge is actually open, otherwise queues the one outbound message for
// connectBridge's "open" handler to flush — either way arms the watchdog, since "queued" is just
// as capable of getting stuck as "sent into a socket that silently drops it."
function sendOrQueue(payload) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  else pendingOutbound = payload;
  armSendWatchdog();
}

function buildHistory() {
  return chatLog
    .filter((e) => e.kind === "text" || e.kind === "img")
    .map((e) => ({ role: e.from === "me" ? "user" : "assistant", content: e.kind === "img" ? "(sent a photo)" : e.text }));
}

function sendMessage() {
  const text = composerInput.value.trim();
  if (!text || awaitingReply) return;
  composerInput.value = "";
  sendUserMessage(text);
}

function sendUserMessage(text) {
  const id = randomId();
  addTextRow({ id, kind: "text", from: "me", text, at: Date.now() });
  awaitingReply = true;
  showTyping();
  sendOrQueue({ type: "user_message", id, text, history: buildHistory(), directednessCheckNeeded: false });
}

// Splits a reply on blank lines into separate bubbles and reveals them one at a time with a
// typing pause in between — real double/triple-texting, not one big paragraph. See agent.js's
// system prompt for the matching instruction to the model.
async function revealReply(text, shots) {
  disarmSendWatchdog();
  hideTyping();
  const chunks = (text || "").split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
  if (!chunks.length) { awaitingReply = false; sendClientIdle(); return; }
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) {
      showTyping();
      await sleep(350 + Math.random() * 500);
      hideTyping();
    }
    renderAgentChunk(chunks[i], shots);
    await sleep(120);
  }
  awaitingReply = false;
  sendClientIdle();
}

// If this chunk carries [handle] tokens matching a `shots` map (a thread attached screenshots —
// see agent.js), split on just those tokens and render text/image/text/image in order.
function renderAgentChunk(text, shots) {
  const keys = shots ? Object.keys(shots) : [];
  if (!keys.length) { addTextRow({ id: randomId(), kind: "text", from: "bot", text, at: Date.now() }); return; }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("\\[(" + keys.map(esc).join("|") + ")\\]", "g");
  if (!re.test(text)) { addTextRow({ id: randomId(), kind: "text", from: "bot", text, at: Date.now() }); return; }
  re.lastIndex = 0;
  const parts = text.split(re);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const chunk = parts[i].trim();
      if (chunk) addTextRow({ id: randomId(), kind: "text", from: "bot", text: chunk, at: Date.now() });
    } else {
      const url = shots[parts[i]];
      if (url) addImgRow({ id: randomId(), kind: "img", from: "bot", url, at: Date.now() });
    }
  }
}

sendBtn.addEventListener("click", sendMessage);
composerInput.addEventListener("keydown", (e) => { if (e.key === "Enter") sendMessage(); });

// ==== Live browser-view card — a real video feed of a thread's browser, embedded live =========
const browserCards = new Map(); // taskId -> { card, frame, badge, stopBtn, liveUrl }

function buildBrowserCard(taskId, state, liveUrl) {
  const old = browserCards.get(taskId);
  if (old) {
    if (old.card.classList.contains("zoomed")) toggleBrowserZoom(old.card);
    old.card.remove();
    browserCards.delete(taskId);
  }
  const closed = state === "closed";
  const card = document.createElement("div");
  card.className = "browser-card" + (state === "paused" ? " paused" : closed ? " closed" : "");
  const head = document.createElement("div");
  head.className = "bc-head";
  head.innerHTML = '<span class="bc-title">🌐 browser</span><span class="bc-badge"></span><button class="bc-stop" type="button">Stop</button>';
  card.appendChild(head);
  let frame = null;
  if (!closed && liveUrl) {
    const wrap = document.createElement("div");
    wrap.className = "bc-frame-wrap";
    frame = document.createElement("iframe");
    frame.className = "bc-frame";
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.setAttribute("referrerpolicy", "no-referrer");
    frame.src = liveUrl;
    wrap.appendChild(frame);
    const shield = document.createElement("button");
    shield.className = "bc-zoom-shield";
    shield.type = "button";
    shield.setAttribute("aria-label", "Enlarge browser view");
    shield.addEventListener("click", () => toggleBrowserZoom(card));
    wrap.appendChild(shield);
    card.appendChild(wrap);
  }
  const stopBtn = head.querySelector(".bc-stop");
  if (closed) stopBtn.remove();
  else stopBtn.addEventListener("click", () => {
    stopBtn.disabled = true;
    stopBtn.textContent = "stopping…";
    ws?.send(JSON.stringify({ type: "stop_thread", taskId }));
  });
  const entry = { card, frame, badge: head.querySelector(".bc-badge"), stopBtn, liveUrl: liveUrl || null };
  browserCards.set(taskId, entry);
  messageList.appendChild(card);
  setBrowserBadge(entry, closed ? "closed" : state === "paused" ? "paused" : "running");
  scrollToBottom();
  return entry;
}

// Tap the stream to see it bigger, tap again (or the dark backdrop) to put it back — same feel as
// a chat photo (openImgOverlay), but done in place: the card goes fixed and fills the screen (see
// .browser-card.zoomed), because moving the iframe into an overlay would reload the live stream.
// A same-height placeholder holds the card's spot in the chat so nothing below jumps.
function toggleBrowserZoom(card) {
  if (card.classList.contains("zoomed")) {
    card.classList.remove("zoomed");
    card._zoomPlaceholder?.remove();
    card._zoomBackdrop?.remove();
    card._zoomPlaceholder = card._zoomBackdrop = null;
    return;
  }
  const placeholder = document.createElement("div");
  placeholder.style.height = `${card.offsetHeight}px`;
  placeholder.style.margin = "10px 0";
  card.before(placeholder);
  const backdrop = document.createElement("div");
  backdrop.className = "bc-zoom-backdrop";
  backdrop.addEventListener("click", () => toggleBrowserZoom(card));
  document.body.appendChild(backdrop);
  card._zoomPlaceholder = placeholder;
  card._zoomBackdrop = backdrop;
  card.classList.add("zoomed");
}

// The live view is a persistent CDP stream inside the iframe, not something our socket re-pushes
// on every update (see handleBrowserView) — so if the app was backgrounded/killed and the stream
// died with it, reconnecting the bridge socket alone doesn't bring the picture back. Called every
// time connectBridge's "open" fires, which covers exactly the case we care about: the app is back
// in front of the person right now, so any still-open card should show the current page, not
// whatever was on screen when the connection dropped.
function refreshBrowserCards() {
  for (const entry of browserCards.values()) {
    if (entry.frame && entry.liveUrl && !entry.card.classList.contains("closed")) entry.frame.src = entry.liveUrl;
  }
}

function persistCard(taskId, state, liveUrl) {
  const existing = chatLog.find((m) => m.kind === "card" && m.taskId === taskId);
  if (existing) { existing.state = state; if (liveUrl) existing.liveUrl = liveUrl; }
  else chatLog.push({ kind: "card", taskId, state, liveUrl: liveUrl || null, at: Date.now() });
  saveChatLog();
}

function handleBrowserView({ taskId, state, liveUrl }) {
  if (!taskId) return;
  if (state === "open") { buildBrowserCard(taskId, "running", liveUrl); persistCard(taskId, "running", liveUrl); return; }
  const entry = browserCards.get(taskId);
  if (!entry) return;
  if (state === "closed") {
    if (entry.card.classList.contains("zoomed")) toggleBrowserZoom(entry.card);
    entry.card.classList.add("closed");
    entry.card.classList.remove("paused");
    if (entry.frame) entry.frame.src = "about:blank";
    if (entry.stopBtn) entry.stopBtn.remove();
  } else if (state === "paused") entry.card.classList.add("paused");
  else if (state === "running") entry.card.classList.remove("paused");
  setBrowserBadge(entry, state);
  persistCard(taskId, state, entry.liveUrl);
}

function setBrowserBadge(entry, state) {
  const label = state === "closed" ? "✓ closed" : state === "paused" ? "⏸ paused" : "live";
  const dot = state === "running" ? '<span class="bc-dot"></span>' : "";
  entry.badge.innerHTML = dot + label;
}

// ==== Agent reacting to a message (react_to_message tool — see agent.js) =======================
function applyAgentReaction(targetId, emoji) {
  if (!targetId || !emoji) return;
  const entry = chatLog.find((m) => m.id === targetId);
  if (entry) { entry.agentReaction = emoji; saveChatLog(); }
  const holder = document.querySelector(`.msg-row[data-id="${CSS.escape(targetId)}"] .bubble, .msg-row[data-id="${CSS.escape(targetId)}"] .chat-img-wrap`);
  if (!holder) return;
  holder.querySelectorAll(".agent-reaction-badge").forEach((n) => n.remove());
  const b = document.createElement("div");
  b.className = "agent-reaction-badge";
  b.textContent = emoji;
  holder.appendChild(b);
}

// ==== Bridge WebSocket ==========================================================================
let ws = null;
let reconnectTimer = null;

function setHeaderStatus(text) { if (headerStatus) headerStatus.textContent = text; }

// Tells the server this client has nothing in flight right now — the one thing that lets a
// queued proactive item (a thread's tell_user/ask_user) actually push instead of just sitting
// there (see agent.js's clientIdle/maybeSurfaceNow). This UI has no wake-word/speaking state the
// way voice mode does, so "idle" here is simply "no request currently awaiting a reply" — sent on
// connect, and again the moment each round-trip (text or voice) finishes with nothing new typed.
function sendClientIdle() {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "client_idle" }));
}

function connectBridge() {
  if (!currentSessionToken) return;
  clearTimeout(reconnectTimer);
  ws = new WebSocket(`${WS_BASE}/bridge?token=${encodeURIComponent(currentSessionToken)}`);
  ws.addEventListener("open", () => {
    setHeaderStatus("Online");
    sendClientIdle();
    refreshBrowserCards();
    if (pendingOutbound) {
      const payload = pendingOutbound;
      pendingOutbound = null;
      ws.send(JSON.stringify(payload));
    }
  });
  ws.addEventListener("close", () => {
    setHeaderStatus("Reconnecting…");
    reconnectTimer = setTimeout(connectBridge, 2000);
  });
  ws.addEventListener("error", () => ws.close());
  ws.addEventListener("message", (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleBridgeMessage(msg).catch((e) => console.error("[bridge] handling message failed", e));
  });
}

function walletReply(id, payload) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, payload }));
}

const WALLET_HANDLERS = {
  wallet_collect_identity: handleCollectIdentity,
  wallet_pick_card: handlePickCard,
  wallet_collect_card: handleCollectCard,
  wallet_save_card: handleSaveCard,
};

async function handleBridgeMessage(msg) {
  if (msg.type === "main_reply") {
    // A proactive push (maybeSurfaceNow's unprompted reports/questions) carries no `id` — it
    // isn't answering any user_message. Requiring msg.id here silently dropped every one of
    // those: the server generated and sent the reply, the socket delivered it, and this handler
    // matched nothing, so it just vanished client-side with no error anywhere.
    if (msg.id && msg.id === voicePendingId) { voicePendingId = null; await handleVoiceReply(msg); return; }
    await revealReply(msg.reply, msg.shots);
    budgetRequest("get");
    return;
  }
  if (msg.type === "main_reply_error" && msg.id) {
    if (msg.id === voicePendingId) { voicePendingId = null; await handleVoiceReplyError(msg); return; }
    disarmSendWatchdog();
    hideTyping();
    awaitingReply = false;
    sendClientIdle();
    addTextRow({ id: randomId(), kind: "text", from: "bot", text: "hm, something glitched on my end — say that again?", at: Date.now(), isError: true });
    return;
  }
  if (msg.type === "browser_view") { handleBrowserView(msg); return; }
  if (msg.type === "react") { applyAgentReaction(msg.targetId, msg.emoji); return; }
  if (msg.type === "goals_changed") { if (activeTab === "goals" && mode !== "voice") refreshGoals(); return; }
  if (msg.id && WALLET_HANDLERS[msg.type]) {
    const payload = await WALLET_HANDLERS[msg.type](msg.payload || {});
    walletReply(msg.id, payload);
    return;
  }
}

// ==== Attachments — camera/gallery via plain <input type=file> ================================
// No native Camera plugin dependency: a file input with capture="environment" opens the real
// camera app on both iOS/Android (inside the Capacitor WebView, same as in mobile Safari/Chrome),
// and a plain file input opens the real photo library — same end result as @capacitor/camera's
// own web fallback, with no extra native plugin to add/sync/test.
attachBtn.addEventListener("click", () => attachSheet.classList.remove("hidden"));
attachCancel.addEventListener("click", () => attachSheet.classList.add("hidden"));
attachCamera.addEventListener("click", () => { attachSheet.classList.add("hidden"); cameraInput.click(); });
attachLibrary.addEventListener("click", () => { attachSheet.classList.add("hidden"); libraryInput.click(); });
cameraInput.addEventListener("change", () => handleFileChosen(cameraInput));
libraryInput.addEventListener("change", () => handleFileChosen(libraryInput));
attachFile.addEventListener("click", () => { attachSheet.classList.add("hidden"); fileInput.click(); });
fileInput.addEventListener("change", () => handleDocChosen(fileInput));

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function handleFileChosen(input) {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;

  // Shown instantly from the local file — no round trip needed to see your own photo.
  const id = randomId();
  addImgRow({ id, kind: "img", from: "me", localBlob: file, at: Date.now() });

  const mime = file.type || "image/jpeg";
  try {
    const base64 = await fileToBase64(file);
    // Uploaded for durable storage/replay (the same /shot/<id> screenshots use — see media.js),
    // but the model itself sees the real picture inline this turn, as a data: URI image content
    // part (agent.js's mainAgentTurn) — not just a "(sent a photo)" text stand-in.
    const res = await fetch(`${API_BASE}/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken, base64, mime }),
    });
    if (!res.ok) throw new Error(String(res.status));

    const caption = composerInput.value.trim();
    composerInput.value = "";
    awaitingReply = true;
    showTyping();
    ws?.send(JSON.stringify({
      type: "user_message",
      id: randomId(),
      text: caption || "(sent a photo)",
      history: buildHistory(),
      directednessCheckNeeded: false,
      imageDataUrl: `data:${mime};base64,${base64}`,
    }));
  } catch (e) {
    console.error("[upload] failed", e);
  }
}

// Any file (not just a photo): saved into the person's workspace, then the agent is told its name.
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
async function handleDocChosen(input) {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (file.size > MAX_UPLOAD_BYTES) { console.error("[upload-file] over 20 MB"); return; }
  try {
    const res = await fetch(`${API_BASE}/upload-file`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: currentSessionToken, name: file.name, base64: await fileToBase64(file) }),
    });
    if (!res.ok) throw new Error(String(res.status));
    const { name } = await res.json();

    const caption = composerInput.value.trim();
    composerInput.value = "";
    sendUserMessage(`${caption ? `${caption}\n` : ""}(uploaded a file: ${name} — it's in my files)`);
  } catch (e) {
    console.error("[upload-file] failed", e);
  }
}

// ==== Reactions — hold a bubble to react (iMessage-style) ======================================
let activeMsgId = null;
let pressTimer = null;

function attachLongPress(el, msgId) {
  let firedOpen = false;
  const start = () => {
    firedOpen = false;
    pressTimer = setTimeout(() => {
      firedOpen = true;
      el.classList.add("pressed");
      el.closest(".msg-row").classList.add("active-msg");
      if (navigator.vibrate) navigator.vibrate(12);
      openPicker(el, msgId);
    }, 420);
  };
  const cancel = () => {
    clearTimeout(pressTimer);
    if (!firedOpen) el.classList.remove("pressed");
  };
  el.addEventListener("pointerdown", start);
  el.addEventListener("pointerup", cancel);
  el.addEventListener("pointerleave", cancel);
  el.addEventListener("pointercancel", cancel);
}

function openPicker(el, msgId) {
  activeMsgId = msgId;
  const rect = el.getBoundingClientRect();
  reactionPicker.style.left = `${rect.left + rect.width / 2}px`;
  reactionPicker.style.top = `${rect.top}px`;
  reactionPicker.classList.remove("hidden");
  pickerBackdrop.classList.remove("hidden");
}

function closePicker() {
  reactionPicker.classList.add("hidden");
  pickerBackdrop.classList.add("hidden");
  document.querySelectorAll(".pressed").forEach((el) => el.classList.remove("pressed"));
  document.querySelectorAll(".msg-row.active-msg").forEach((r) => r.classList.remove("active-msg"));
  activeMsgId = null;
}

function patchReactionBadge(id, entry) {
  const holder = document.querySelector(`.msg-row[data-id="${CSS.escape(id)}"] .bubble, .msg-row[data-id="${CSS.escape(id)}"] .chat-img-wrap`);
  if (!holder) return;
  holder.querySelectorAll(".reaction-badge").forEach((n) => n.remove());
  if (entry.reaction) {
    const b = document.createElement("div");
    b.className = "reaction-badge";
    b.textContent = entry.reaction;
    holder.appendChild(b);
  }
}

reactionPicker.addEventListener("click", (e) => {
  const opt = e.target.closest(".reaction-opt");
  if (!opt || !activeMsgId) return;
  const emoji = opt.dataset.emoji;
  const entry = chatLog.find((m) => m.id === activeMsgId);
  if (entry) {
    entry.reaction = entry.reaction === emoji ? null : emoji;
    saveChatLog();
    patchReactionBadge(activeMsgId, entry);
  }
  closePicker();
});

pickerBackdrop.addEventListener("click", closePicker);

// ==== Emoji keyboard sheet ======================================================================
const EMOJI_SET = [
  "😀","😃","😄","😁","😆","😅","😂","🤣","😊","😇","🙂","🙃","😉","😌","😍","🥰",
  "😘","😗","😙","😚","😋","😛","😝","😜","🤪","🤨","🧐","🤓","😎","🥳","😏","😒",
  "😞","😔","😟","😕","🙁","☹️","😣","😖","😫","😩","🥺","😢","😭","😤","😠","😡",
  "🤯","😳","🥵","🥶","😱","😨","😰","🥱","😴","🤤","😪","🤔","🤭","🤫","🤥","😶",
  "😐","🙄","😯","😮","😲","🤢","🤮","🤧","😷","🤒","🥴","🤠","😈","👍","👎","👏",
  "🙌","🙏","💪","🔥","💯","❤️","🎉","✨",
];

function populateEmojiPanel() {
  emojiPanel.innerHTML = "";
  for (const emoji of EMOJI_SET) {
    const btn = document.createElement("button");
    btn.className = "emoji-opt";
    btn.type = "button";
    btn.textContent = emoji;
    emojiPanel.appendChild(btn);
  }
}

function insertAtCursor(input, text) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.value = input.value.slice(0, start) + text + input.value.slice(end);
  const caret = start + text.length;
  input.setSelectionRange(caret, caret);
}

function toggleEmojiPanel(forceOpen) {
  const willOpen = forceOpen ?? emojiPanel.classList.contains("hidden");
  emojiPanel.classList.toggle("hidden", !willOpen);
  emojiBtn.classList.toggle("active", willOpen);
  if (willOpen) closePicker();
}

populateEmojiPanel();
emojiBtn.addEventListener("click", () => toggleEmojiPanel());
emojiPanel.addEventListener("click", (e) => {
  const opt = e.target.closest(".emoji-opt");
  if (!opt) return;
  insertAtCursor(composerInput, opt.textContent);
});

// ==== Wallet bottom sheet =======================================================================
// Real logic, ported from app/public/app.js (the original prototype) — field validation, card
// brand detection, live card preview — just re-homed onto this app's own sheet element/classes.
let walletCancelHandler = null;

function openWalletSheet(html, { onCancel = null } = {}) {
  walletSheetBody.innerHTML = html;
  walletCancelHandler = onCancel;
  walletOverlay.classList.remove("hidden");
}
function closeWalletSheet() {
  walletOverlay.classList.add("hidden");
  walletSheetBody.innerHTML = "";
  walletCancelHandler = null;
}
walletOverlay.addEventListener("click", (e) => {
  if (e.target !== walletOverlay) return;
  if (walletCancelHandler) walletCancelHandler();
});

const FIELD_LABEL = { email: "Email", phone: "Phone number", username: "Username", password: "Password", name: "Full name" };

// --- wallet_collect_identity ---
function handleCollectIdentity({ label, identityFields, secretFields, previousValues }) {
  return new Promise((resolve) => {
    function finish(payload) { closeWalletSheet(); resolve(payload); }

    const fields = [...(identityFields || []), ...(secretFields || [])];
    const fieldsHtml = fields
      .map((f) => {
        const inputType = f === "password" ? "password" : f === "phone" ? "tel" : "text";
        const prefill = previousValues?.[f] ? ` value="${escapeHtml(previousValues[f])}"` : "";
        return `
        <div class="field-label">${FIELD_LABEL[f] || escapeHtml(f)}</div>
        <input class="field-input" data-field="${escapeHtml(f)}" type="${inputType}" placeholder="Enter ${(FIELD_LABEL[f] || f).toLowerCase()}" autocomplete="off"${prefill}>
      `;
      })
      .join("");

    // Same tap-out-to-cancel shape as handlePickCard — a Cancel label in the header (onCancel
    // fires it too, for a tap on the dark backdrop outside the sheet) resolving { cancelled: true }
    // instead of just leaving the sheet with no way out short of a login the person doesn't have.
    openWalletSheet(`
      <div class="sheet-header">
        <div class="title">Sign in to ${escapeHtml(label || "")}</div>
        <div class="cancel" id="sheetCancel">Cancel</div>
      </div>
      <div class="form-wrap">
        ${fieldsHtml}
        <button class="sheet-btn-primary" id="submitIdentity">Sign in</button>
      </div>
    `, { onCancel: () => finish({ cancelled: true }) });

    document.getElementById("sheetCancel").onclick = () => finish({ cancelled: true });

    const inputs = [...walletSheetBody.querySelectorAll("[data-field]")];
    const submitBtn = document.getElementById("submitIdentity");
    function validate() { submitBtn.disabled = inputs.some((i) => !i.value.trim()); }
    inputs.forEach((i) => i.addEventListener("input", validate));
    validate();

    submitBtn.onclick = () => {
      if (submitBtn.disabled) return;
      const values = {};
      inputs.forEach((i) => (values[i.dataset.field] = i.value.trim()));
      finish({ values });
    };
  });
}

// --- wallet_pick_card ---
// When CardVault is present (both native platforms — see CardVaultPlugin.kt/.swift), this device
// is the only source of truth for what's saved: the list comes from CardVault.listCards()
// (metadata only, no decrypt), and picking a row triggers CardVault.useCard(label), which fires a
// real biometric prompt and only on success returns the actual decrypted card — one tap, one
// native round trip. Without it (plain web — no vault built there), falls back to "add card" only.
async function handlePickCard() {
  const cards = CardVault ? (await CardVault.listCards()).cards : [];
  return new Promise((resolve) => {
    function finish(payload) { closeWalletSheet(); resolve(payload); }

    const rows = cards
      .map((c) => {
        const brand = c.brand || "unknown";
        const skin = BRAND_SKIN[brand] || "slate";
        const label = BRAND_LABEL[brand] || brand.toUpperCase();
        return `
        <div class="card-row" data-pick="${escapeHtml(c.label)}">
          <div class="card-thumb ${skin}"><div class="network" data-long="${label.length > 5}">${label}</div></div>
          <div class="details">
            <div class="masked">&bull;&bull;&bull;&bull; ${escapeHtml(c.last4)}</div>
            <div class="expires">Expires ${escapeHtml(String(c.expiryMonth).padStart(2, "0"))}/${escapeHtml(String(c.expiryYear).slice(-2))}</div>
          </div>
        </div>`;
      })
      .join("");
    const emptyNote = !cards.length
      ? `<p style="font-size:13px;color:#8f8aa8;padding:0 6px 14px;">${CardVault ? "No saved cards on this device yet." : "Card storage isn't available on this device yet."}</p>`
      : "";

    openWalletSheet(`
      <div class="sheet-header">
        <div class="provider-icon">💳</div>
        <div class="title">My Cards</div>
        <div class="cancel" id="sheetCancel">Cancel</div>
      </div>
      ${rows}${emptyNote}
      <div class="add-row" id="rowAddCard">
        <div class="icon">+</div>
        <div class="label">Add card</div>
      </div>
    `, { onCancel: () => finish({ cancelled: true }) });

    document.getElementById("sheetCancel").onclick = () => finish({ cancelled: true });
    document.getElementById("rowAddCard").onclick = () => finish({ addNew: true });

    // One tap = one biometric prompt + decrypt — `busy` guards a fast double-tap from firing two
    // concurrent prompts.
    let busy = false;
    walletSheetBody.querySelectorAll("[data-pick]").forEach((el) => {
      el.onclick = async () => {
        if (busy) return;
        busy = true;
        try { finish(await CardVault.useCard({ label: el.dataset.pick })); }
        catch { finish({ cancelled: true }); }
        finally { busy = false; }
      };
    });
  });
}

// --- wallet_collect_card --- (brand detection + live preview + Luhn/expiry/CVV/zip validation)
function getCardBrand(number) {
  const n = String(number).replace(/\D/g, "");
  if (/^4/.test(n)) return "visa";
  if (/^5[1-5]/.test(n) || /^2(22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)/.test(n)) return "mastercard";
  if (/^3[47]/.test(n)) return "amex";
  if (/^6(011|5)/.test(n)) return "discover";
  return "unknown";
}
const BRAND_SKIN = { visa: "visa-purple", mastercard: "pastel", amex: "gold", discover: "sunset", unknown: "slate" };
const BRAND_LABEL = { visa: "VISA", mastercard: "MASTERCARD", amex: "AMEX", discover: "DISCOVER", unknown: "CARD" };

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
function formatCardNumber(digits, brand) {
  if (brand === "amex") return [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)].filter(Boolean).join(" ");
  return digits.replace(/(.{4})/g, "$1 ").trim();
}

function handleCollectCard() {
  return new Promise((resolve) => {
    openWalletSheet(`
      <div class="sheet-header">
        <div class="back" id="backToCards"><svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
        <div class="title">Add Card</div>
      </div>
      <div class="card-preview visa-purple" id="preview">
        <div class="chip"></div>
        <div class="pan" id="previewPan">&bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull;</div>
        <div class="bottom-row">
          <div class="holder" id="previewHolder">YOUR NAME<span class="exp" id="previewExp">MM/YY</span></div>
          <div class="network" id="previewNetwork"></div>
        </div>
      </div>
      <div class="form-wrap">
        <div class="field-label">Card number</div>
        <input class="field-input" id="cardNumber" type="text" inputmode="numeric" placeholder="1234 5678 9012 3456" maxlength="23">
        <div class="field-row">
          <div class="field-group">
            <div class="field-label">Expiry</div>
            <input class="field-input" id="cardExpiry" type="text" inputmode="numeric" placeholder="MM/YY" maxlength="5">
          </div>
          <div class="field-group">
            <div class="field-label">CVV</div>
            <input class="field-input" id="cardCvv" type="text" inputmode="numeric" placeholder="123" maxlength="4">
          </div>
        </div>
        <div class="field-row">
          <div class="field-group">
            <div class="field-label">Name on card</div>
            <input class="field-input" id="cardName" type="text" placeholder="Full name">
          </div>
          <div class="field-group">
            <div class="field-label">Zip</div>
            <input class="field-input" id="cardZip" type="text" inputmode="numeric" placeholder="12345" maxlength="10">
          </div>
        </div>
        <button class="sheet-btn-primary" id="submitCard" disabled>Add card</button>
      </div>
    `);

    const numberInput = document.getElementById("cardNumber");
    const expiryInput = document.getElementById("cardExpiry");
    const cvvInput = document.getElementById("cardCvv");
    const nameInput = document.getElementById("cardName");
    const zipInput = document.getElementById("cardZip");
    const submitBtn = document.getElementById("submitCard");
    const preview = document.getElementById("preview");
    const previewPan = document.getElementById("previewPan");
    const previewHolder = document.getElementById("previewHolder");
    const previewExp = document.getElementById("previewExp");
    const previewNetwork = document.getElementById("previewNetwork");

    function updatePreview() {
      const digits = numberInput.value.replace(/\D/g, "");
      const brand = digits ? getCardBrand(digits) : "";
      preview.className = "card-preview " + (brand ? BRAND_SKIN[brand] : "visa-purple");
      const label = brand ? BRAND_LABEL[brand] : "";
      previewNetwork.textContent = label;
      previewNetwork.setAttribute("data-long", label.length > 5);
      previewPan.innerHTML = digits.length
        ? formatCardNumber(digits.padEnd(16, " "), brand).replace(/ /g, "&bull;")
        : "&bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull;";
      previewHolder.childNodes[0].textContent = (nameInput.value || "YOUR NAME").toUpperCase() + " ";
      previewExp.textContent = expiryInput.value || "MM/YY";
    }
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
      updatePreview(); validate();
    });
    expiryInput.addEventListener("input", () => {
      let digits = expiryInput.value.replace(/\D/g, "").slice(0, 4);
      if (digits.length >= 3) digits = digits.slice(0, 2) + "/" + digits.slice(2);
      expiryInput.value = digits;
      updatePreview(); validate();
    });
    cvvInput.addEventListener("input", () => { cvvInput.value = cvvInput.value.replace(/\D/g, "").slice(0, 4); validate(); });
    nameInput.addEventListener("input", () => { updatePreview(); validate(); });
    zipInput.addEventListener("input", () => { zipInput.value = zipInput.value.replace(/[^\d-]/g, ""); validate(); });

    submitBtn.onclick = () => {
      if (submitBtn.disabled) return;
      const digits = numberInput.value.replace(/\D/g, "");
      const [month, year] = expiryInput.value.split("/");
      const brand = getCardBrand(digits);
      const label = `${brand}-${digits.slice(-4)}-${Math.random().toString(16).slice(2, 6)}`;
      const card = { cardNumber: digits, expiryMonth: month, expiryYear: year, cvv: cvvInput.value, name: nameInput.value.trim(), zip: zipInput.value.trim() };
      closeWalletSheet();
      resolve({ label, card });
    };
    document.getElementById("backToCards").onclick = () => { closeWalletSheet(); resolve({ cancelled: true }); };

    updatePreview();
    validate();
  });
}

// --- wallet_save_card --- persists a just-verified card on-device via CardVault.addCard (real
// public-key encrypt, no biometric needed for a write — same as CardVaultPlugin.kt/.swift's own
// reasoning). Where CardVault isn't available (plain web), this stays a best-effort no-op —
// bridge.js already treats a timeout here the same as success, so that's honest, not a shortcut.
async function handleSaveCard({ label, card }) {
  if (!CardVault) return {};
  await CardVault.addCard({
    label,
    brand: getCardBrand(card.cardNumber),
    last4: String(card.cardNumber).slice(-4),
    expiryMonth: Number(card.expiryMonth),
    expiryYear: Number(card.expiryYear),
    cardNumber: card.cardNumber,
    cvv: card.cvv,
    name: card.name,
    zip: card.zip,
  });
  return {};
}

// ==== Mode: text <-> voice ======================================================================
// Two screens sharing one session/bridge/chatLog — switching never loses anything (a voice turn
// mirrors into chatLog exactly like a typed one; see handleVoiceReply). No hands-off/wake-word
// here on purpose — every turn is an explicit tap of voiceMicBtn, so there's no ambient mic and
// no "is this even directed at me" judgment call needed (directednessCheckNeeded stays false,
// same as text mode).
let mode = localStorage.getItem("bro_mode") === "voice" ? "voice" : "text";

function applyMode(next, { persist = true } = {}) {
  mode = next;
  if (persist) { try { localStorage.setItem("bro_mode", mode); } catch {} }
  const isVoice = mode === "voice";
  // The bottom tab bar (Messages/Threads) only exists in text mode — voice is still its own
  // full-screen takeover, same as before. Re-apply whichever tab was active so switching back
  // from voice lands on the right one instead of always resetting to chat.
  bottomTabs.classList.toggle("hidden", isVoice);
  applyTab(activeTab);
  voiceScreen.classList.toggle("hidden", !isVoice);
  voiceScreen.classList.toggle("native", !!BroBackground);
  proximityBadge.classList.toggle("hidden", !BroBackground);
  if (isVoice) {
    if (BroBackground) startNativeVoice();
  } else {
    if (BroBackground) stopNativeVoice();
    else stopVoiceTurn();
  }
}

modeToggleBtn.addEventListener("click", () => applyMode("voice"));
voiceModeToggleBtn.addEventListener("click", () => applyMode("text"));

// ---- Native voice engine (Android): hands the whole turn-taking loop to BroBackgroundService —
// real proximity-gated always-listening mic, native TTS playback, same /bridge protocol but over
// the service's own socket, not this page's `ws`. This page just renders what it forwards
// (transcript/userText/agentText/proximity/bridgeMessage — see BroBackgroundPlugin.kt) and mirrors
// every turn into the ordinary chat history so text mode stays in sync. Listeners are registered
// once, globally — harmless no-ops whenever the service isn't running.
let voiceSpeakingTimer = null;

async function startNativeVoice() {
  resetVoiceIdle();
  try {
    await BroBackground.start({ token: currentSessionToken, apiBase: API_BASE });
    await BroBackground.setHandsOff({ on: true }); // mic live, ambient
    await BroBackground.setTextMode({ on: false }); // speak replies, don't just bubble them
  } catch (e) {
    console.error("[voice] native start failed", e);
    voiceStatus.textContent = "couldn't start the mic — try again";
  }
}

function stopNativeVoice() {
  clearTimeout(voiceSpeakingTimer);
  BroBackground?.stop().catch(() => {});
  resetVoiceIdle();
}

if (BroBackground) {
  BroBackground.addListener("transcript", ({ active, text }) => {
    if (mode !== "voice") return;
    if (active) {
      clearTimeout(voiceSpeakingTimer);
      setVoiceState("listening");
      voiceStatus.textContent = "Listening…";
      voiceCaption.textContent = text || "";
    } else {
      setVoiceState("thinking");
      voiceStatus.textContent = "Thinking…";
    }
  });

  // Mirrors into the shared chat history the instant the service actually dispatches a checkpoint
  // — same moment sendVoiceMessage does it on the web fallback path, just triggered by the
  // service's own turn-taking instead of this page's.
  BroBackground.addListener("userText", ({ text }) => {
    if (!text) return;
    addTextRow({ id: randomId(), kind: "text", from: "me", text, at: Date.now() });
  });

  BroBackground.addListener("agentText", ({ text, shots }) => {
    if (!text) return;
    const chunks = text.split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
    chunks.forEach((c) => renderAgentChunk(c, shots));
    if (mode !== "voice") return;
    setVoiceState("speaking");
    voiceStatus.textContent = "Speaking…";
    voiceCaption.textContent = chunks.join(" ");
    // No explicit "done speaking" event comes back from the native TTS player — approximate it
    // off word count (native playback runs at a fairly steady pace) so the ring animation doesn't
    // just freeze on "speaking" once native playback actually finishes.
    clearTimeout(voiceSpeakingTimer);
    const words = chunks.join(" ").split(/\s+/).filter(Boolean).length;
    voiceSpeakingTimer = setTimeout(() => { if (mode === "voice") resetVoiceIdle(); }, Math.max(1200, words * 340));
  });

  BroBackground.addListener("proximity", ({ near, ildDb, dbL, dbR }) => {
    proximityBadge.classList.toggle("proximity-near", near);
    proximityBadge.classList.toggle("proximity-far", !near);
    proximityState.textContent = near ? "NEAR" : "FAR";
    proximityDb.textContent = `${ildDb >= 0 ? "+" : ""}${ildDb.toFixed(1)}dB`;
    if (typeof dbL === "number") proximityL.textContent = `${dbL.toFixed(1)}dB`;
    if (typeof dbR === "number") proximityR.textContent = `${dbR.toFixed(1)}dB`;
    if (mode === "voice" && (voiceAvatarWrap.dataset.state || "idle") === "idle") {
      voiceStatus.textContent = near ? "…" : "hold me a little closer";
    }
  });

  BroBackground.addListener("browserView", (msg) => handleBrowserView(msg || {}));

  // Forwarded live only while the app is open (wallet_*, unlock_phone) — same handlers/sheet UI
  // as the direct-socket path, just replying over the service's own connection instead of `ws`.
  BroBackground.addListener("bridgeMessage", async (msg) => {
    if (!msg?.id || !WALLET_HANDLERS[msg.type]) return;
    const payload = await WALLET_HANDLERS[msg.type](msg.payload || {});
    BroBackground.reply({ id: msg.id, payload }).catch(() => {});
  });
}

// ---- Voice engine: press-to-talk STT (/stt, Deepgram) -> /bridge user_message -> spoken TTS
// (/tts, Fish Audio) reply. Adapted from ui/conversation/main.js's turn-taking, stripped down to
// one explicit tap-triggered turn at a time — no speculative-commit/supersede machinery needed
// since nothing here is ambient.
let voiceMicStream = null;
let voiceSttSocket = null;
let voiceRecorder = null;
let voiceListening = false;
let voiceTranscript = "";
let voiceTurnGen = 0; // bumped on teardown so a stale socket's own handlers no-op
let voiceFinishListening = null; // this turn's own commit function, exposed so the mic button's manual-stop tap can call it
let voicePendingId = null; // id of the user_message currently awaiting a reply, so handleBridgeMessage knows to route it here instead of to the text-mode path
let voiceCurrentAudio = null; // the Audio currently playing a spoken reply, so a mic tap can interrupt it

function setVoiceState(state) { // idle | listening | thinking | speaking
  voiceAvatarWrap.dataset.state = state;
  voiceMicBtn.dataset.state = state;
}

function resetVoiceIdle() {
  setVoiceState("idle");
  voiceStatus.textContent = voiceScreen.classList.contains("native") ? "…" : "Tap to talk";
  voiceCaption.textContent = "";
  sendClientIdle();
}

async function startVoiceTurn() {
  if (voiceListening) return;
  if (!voiceMicStream) {
    try {
      voiceMicStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      voiceStatus.textContent = "mic permission needed";
      return;
    }
  }
  voiceListening = true;
  voiceTranscript = "";
  voiceCaption.textContent = "";
  setVoiceState("listening");
  voiceStatus.textContent = "Listening…";
  const myGen = ++voiceTurnGen;

  const socket = new WebSocket(`${WS_BASE}/stt?token=${encodeURIComponent(currentSessionToken)}`);
  voiceSttSocket = socket;
  let recorder = null;
  let committed = false;
  let silenceTimer = null;

  function finishListening(send) {
    if (committed || myGen !== voiceTurnGen) return;
    committed = true;
    clearTimeout(silenceTimer);
    voiceListening = false;
    voiceFinishListening = null;
    if (recorder?.state === "recording") recorder.stop();
    if (socket.readyState === WebSocket.OPEN) socket.close();
    const text = voiceTranscript.trim();
    if (send && text) sendVoiceMessage(text);
    else resetVoiceIdle();
  }
  voiceFinishListening = finishListening;

  function armSilence() {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => finishListening(true), 1600); // no new speech for 1.6s — treat as done talking
  }

  socket.addEventListener("open", () => {
    try {
      if (!MediaRecorder.isTypeSupported("audio/webm")) {
        console.warn("[voice] audio/webm not supported by this browser's MediaRecorder");
      }
      recorder = new MediaRecorder(voiceMicStream, { mimeType: "audio/webm" });
    } catch (e) {
      console.error("[voice] MediaRecorder error", e);
      finishListening(false);
      return;
    }
    voiceRecorder = recorder;
    recorder.addEventListener("dataavailable", (e) => {
      if (e.data.size > 0 && socket.readyState === WebSocket.OPEN) socket.send(e.data);
    });
    recorder.start(250);
    armSilence();
  });

  socket.addEventListener("message", (event) => {
    if (myGen !== voiceTurnGen || committed) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    const alt = msg.channel?.alternatives?.[0]?.transcript;
    if (alt) {
      armSilence(); // real speech — the person is still talking, keep the window open
      if (msg.is_final) {
        voiceTranscript = voiceTranscript ? `${voiceTranscript} ${alt}` : alt;
        voiceCaption.textContent = voiceTranscript;
      } else {
        voiceCaption.textContent = (voiceTranscript ? `${voiceTranscript} ` : "") + alt; // interim words filling in live, word by word
      }
    }
    if (msg.speech_final && voiceTranscript.trim()) finishListening(true);
  });

  socket.addEventListener("close", () => {
    if (committed || myGen !== voiceTurnGen) return;
    finishListening(!!voiceTranscript.trim());
  });
  socket.addEventListener("error", () => console.error("[voice] stt socket error"));
}

function stopVoiceTurn() {
  voiceTurnGen++; // invalidates any in-flight stt handlers/timers
  voiceListening = false;
  voiceFinishListening = null;
  if (voiceRecorder?.state === "recording") voiceRecorder.stop();
  if (voiceSttSocket?.readyState === WebSocket.OPEN) voiceSttSocket.close();
  voiceMicStream?.getTracks().forEach((t) => t.stop());
  voiceMicStream = null;
  voiceCurrentAudio?.pause();
  voiceCurrentAudio = null;
  resetVoiceIdle();
}

function sendVoiceMessage(text) {
  const id = randomId();
  voicePendingId = id;
  addTextRow({ id, kind: "text", from: "me", text, at: Date.now() }); // mirrors into the shared chat history
  setVoiceState("thinking");
  voiceStatus.textContent = "Thinking…";
  voiceCaption.textContent = "";
  sendOrQueue({ type: "user_message", id, text, history: buildHistory(), directednessCheckNeeded: false, mode: "voice" });
}

async function handleVoiceReply(msg) {
  disarmSendWatchdog();
  const chunks = (msg.reply || "").split(/\n\s*\n+/).map((s) => s.trim()).filter(Boolean);
  chunks.forEach((c) => renderAgentChunk(c, msg.shots));
  const spoken = chunks.join(" ");
  if (!spoken) { resetVoiceIdle(); return; }
  setVoiceState("speaking");
  voiceStatus.textContent = "Speaking…";
  voiceCaption.textContent = spoken;
  try { await speakVoiceText(spoken); } catch (e) { console.error("[voice] tts failed", e); }
  resetVoiceIdle();
}

async function handleVoiceReplyError(msg) {
  disarmSendWatchdog();
  const text = "hm, something glitched on my end — say that again?";
  addTextRow({ id: randomId(), kind: "text", from: "bot", text, at: Date.now(), isError: true });
  setVoiceState("speaking");
  voiceStatus.textContent = "Speaking…";
  voiceCaption.textContent = text;
  try { await speakVoiceText(text); } catch (e) { console.error("[voice] tts failed", e); }
  resetVoiceIdle();
}

voiceMicBtn.addEventListener("click", () => {
  const state = voiceAvatarWrap.dataset.state || "idle";
  if (state === "idle") startVoiceTurn();
  else if (state === "listening") voiceFinishListening?.(true);
  else if (state === "speaking") {
    voiceCurrentAudio?.pause();
    voiceCurrentAudio = null;
    resetVoiceIdle();
  }
  // "thinking" — a reply is already in flight, nothing to do until it lands
});

// ---- Speak a reply out loud (/tts, Fish Audio) — same streamed-MediaSource/buffered-fallback
// approach as ui/conversation/main.js's speak(), just without its checkpoint-cancellation signal
// (there's only ever one voice turn in flight here).
async function speakVoiceText(text) {
  const canStream = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported?.("audio/mpeg");
  if (canStream) {
    try { return await speakVoiceStreamed(text); }
    catch (e) { console.error("[voice] streamed tts failed, falling back to buffered", e); }
  }
  return await speakVoiceBuffered(text);
}

async function speakVoiceStreamed(text) {
  const res = await fetch(`${API_BASE}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: currentSessionToken, text }),
  });
  if (!res.ok) throw new Error(`/tts -> ${res.status}`);

  const mediaSource = new MediaSource();
  const audio = new Audio();
  audio.src = URL.createObjectURL(mediaSource);
  voiceCurrentAudio = audio;
  const playbackEnded = new Promise((resolve) => { audio.onended = resolve; audio.onerror = resolve; });

  await new Promise((resolve) => mediaSource.addEventListener("sourceopen", resolve, { once: true }));
  const sourceBuffer = mediaSource.addSourceBuffer("audio/mpeg");
  const waitIdle = () => (sourceBuffer.updating
    ? new Promise((r) => sourceBuffer.addEventListener("updateend", r, { once: true }))
    : Promise.resolve());
  async function appendSafe(value) {
    for (let attempt = 0; attempt < 10; attempt++) {
      await waitIdle();
      try { sourceBuffer.appendBuffer(value); return; }
      catch (e) { if (e.name !== "InvalidStateError" || attempt === 9) throw e; }
    }
  }

  let started = false;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    await appendSafe(value);
    if (!started) { started = true; audio.play().catch(() => {}); }
  }
  await waitIdle();
  if (mediaSource.readyState === "open") mediaSource.endOfStream();
  await playbackEnded;
  voiceCurrentAudio = null;
}

async function speakVoiceBuffered(text) {
  const res = await fetch(`${API_BASE}/tts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: currentSessionToken, text }),
  });
  if (!res.ok) throw new Error(`/tts -> ${res.status}`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  voiceCurrentAudio = audio;
  await new Promise((resolve) => { audio.onended = resolve; audio.onerror = resolve; audio.play().catch(resolve); });
  URL.revokeObjectURL(url);
  voiceCurrentAudio = null;
}

// ==== Boot ======================================================================================
checkSession();
