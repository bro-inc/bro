import { GoogleSignIn } from "@capawesome/capacitor-google-sign-in";
import { Preferences } from "@capacitor/preferences";
import { registerPlugin } from "@capacitor/core";

// Local native plugin (Android only for now — see ui/android/app/src/main/java/com/akshat/bro/
// BroBackgroundPlugin.kt) — not an npm package, so no dependency to add; registerPlugin() just
// creates a JS proxy that calls into whatever's registered under this name on the native side.
// Calls simply reject on platforms without an implementation yet (iOS). See startTask()/
// onTaskDone()/onTaskError() below for the handoff, and BroBackgroundService.kt for why it
// exists: it's the one thing that can keep speaking + listening alive while the app isn't in the
// foreground.
const BroBackground = registerPlugin("BroBackground");

// Native on-device wake-word detection (iOS only for now — see ui/ios/App/App/WakeWordDetector.swift).
// Currently listens for "hey jarvis" as a stand-in for "hey bro" (that needs a real trained
// model — see project.md). On trigger, WakeWordPlugin.swift hands off entirely natively to
// BroBackgroundService.startFromWake() — speaks, listens, and starts the task over the bridge
// socket itself, with no JS involved, so it works with the screen off/app backgrounded, not just
// foregrounded. The 'wake' event below (see the addListener call further down) is only a
// best-effort UI hook for whenever the app happens to be open when it fires. No Android
// implementation yet, so WakeWord.start() below just silently does nothing there.
const WakeWord = registerPlugin("WakeWord");

// TODO(you): the Web client ID from Google Cloud Console — required on ALL platforms per the
// plugin's own docs, even for the native iOS/Android flows (it's used as the "server client
// ID" so the resulting idToken is verifiable). Nothing here works until this is real. This MUST
// be the exact same value as GOOGLE_WEB_CLIENT_ID in the backend's .env — that's how a token
// this app gets is verified as legitimately meant for that backend. (Info.plist's GIDClientID
// is a different, already-configured value — the iOS-specific client used for the URL-scheme
// redirect, not this one. Both live under the same Google Cloud project.)
const GOOGLE_WEB_CLIENT_ID = "227114605213-84rtlb4o2ho7t4dg22mei2k4pado6s07.apps.googleusercontent.com";

// Set by config.js (generated fresh by scripts/generate-config.js on every `npm run build`) to
// this Mac's current LAN IP — never hand-edited. "localhost" would resolve to the PHONE itself,
// not this Mac, so a real device build needs a real network address; the Simulator specifically
// shares the Mac's own network stack, so localhost happens to still work there as a fallback if
// config.js is somehow missing (e.g. app.js got loaded without it during local iteration).
const API_BASE = window.__BRO_API_BASE__ || "http://localhost:8787";

// Set once in enterApp() below, after sign-in — startListening() needs it to open its own
// authenticated /stt connection (separate socket from the main /bridge one; see startListening).
let currentSessionToken = null;

// TEMP DEBUG: WKWebView console.log never reaches the OS unified log (Capacitor doesn't bridge
// it), so `xcrun simctl log stream` can't see it — this forwards to server.js's /log so it shows
// up in the terminal running `npm run server` instead. Fire-and-forget, never throws. Remove once
// simulator testing is done.
function remoteLog(message) {
  console.log(message);
  fetch(`${API_BASE}/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message }),
  }).catch(() => {});
}

const loginScreen = document.getElementById("login-screen");
const mainScreen = document.getElementById("main-screen");
const enrollScreen = document.getElementById("enroll-screen");
const button = document.getElementById("google-btn");
const devLoginButton = document.getElementById("dev-login-btn");
const finePrint = document.querySelector(".fine-print");

async function init() {
  try {
    await GoogleSignIn.initialize({ clientId: GOOGLE_WEB_CLIENT_ID });
  } catch (e) {
    // Fails loudly and visibly rather than silently — a misconfigured client ID should never
    // look like "the button just doesn't work."
    setError(`Google Sign-In failed to initialize: ${e.message ?? e}`);
  }
}

function setError(message) {
  finePrint.textContent = message;
  finePrint.classList.add("error");
}

function setBusy(busy) {
  button.disabled = busy;
  button.querySelector("span").textContent = busy ? "Signing in…" : "Continue with Google";
}

async function handleSignIn() {
  setBusy(true);
  try {
    const result = await GoogleSignIn.signIn();
    // result: { idToken, userId, email, displayName, givenName, familyName, imageUrl,
    // accessToken, serverAuthCode }. Real Google OAuth never hands you the account's actual
    // password — this is an ID token/session, not a credential you can later replay by typing
    // it into a form. That's separate from (and unrelated to) wallet.js's own
    // PROVIDERS.google_oauth shape, which is about a THIRD-PARTY site's own "Continue with
    // Google" button (e.g. signing into DoorDash) — this sign-in is just what identifies YOU to
    // Bro itself, and only ever needs the idToken, verified server-side (auth.js).
    await authenticateWithBackend(result.idToken);
  } catch (e) {
    setBusy(false);
    if (e.message?.includes("SIGN_IN_CANCELED")) return; // user backed out, not an error
    setError(`Sign-in failed: ${e.message ?? e}`);
  }
}

// Exchanges the Google idToken for a Bro session token (auth.js's POST /auth/google) and
// enters the app. Nothing about Google's token is stored on the device past this call — only
// the resulting Bro session token is, via Preferences (survives app restarts, unlike an
// in-memory variable).
async function authenticateWithBackend(idToken) {
  const res = await fetch(`${API_BASE}/auth/google`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || "Sign-in failed.");
  await Preferences.set({ key: "sessionToken", value: body.sessionToken });
  enterApp(body.sessionToken);
}

async function enterApp(sessionToken) {
  currentSessionToken = sessionToken;
  loginScreen.classList.add("hidden");
  connectBridge(sessionToken);
  checkPendingBackgroundRequest();

  // First-run voice enrollment: shown once per account, whenever there's no saved voiceprint
  // yet (not just on a literal first login — covers a reinstall too, since it's re-checked
  // every time rather than gated on a local "have I ever signed in before" flag). Fails open
  // (straight to main-screen) on any error — a broken status check shouldn't be able to trap a
  // returning user behind onboarding.
  let enrolled = true;
  try {
    const res = await fetch(`${API_BASE}/voiceprint/status?token=${encodeURIComponent(sessionToken)}`);
    if (res.ok) enrolled = (await res.json()).enrolled;
  } catch {
    // network hiccup — fail open, see above
  }

  if (enrolled) {
    enterMainScreen(sessionToken);
  } else {
    enrollSkipBtn.textContent = "Skip for now";
    enrollScreen.classList.remove("hidden");
  }
}

// Wake-word arming lives here rather than inline in enterApp — it needs to fire exactly once, at
// the moment main-screen actually becomes visible, whether that's immediately (already enrolled)
// or after finishOnboarding() below (freshly enrolled/skipped) — not while the enrollment screen
// might still be up, which would make a "hey bro" trigger land somewhere the user can't see it.
function enterMainScreen(sessionToken) {
  mainScreen.classList.remove("hidden");
  // Arms hands-free activation for the whole session — no native impl on Android yet, so this
  // just silently no-ops there (see the WakeWord registerPlugin comment above). token/apiBase are
  // captured natively for reuse on every future trigger, not just this call — see
  // WakeWordPlugin.swift.
  WakeWord.start({ token: sessionToken, apiBase: API_BASE })
    .then(() => remoteLog('[wakeword] detector armed'))
    .catch((e) => remoteLog(`[wakeword] unavailable: ${e}`));
}

// Called once enrollment finishes (or is skipped) — the one path from enroll-screen into the
// real app, same destination either way.
function finishOnboarding() {
  enrollScreen.classList.add("hidden");
  enterMainScreen(currentSessionToken);
}

// Cold start: a session token surviving from a previous launch skips the login screen
// entirely — Google Sign-In only has to happen once per device, not every time the app opens.
async function checkExistingSession() {
  const { value } = await Preferences.get({ key: "sessionToken" });
  if (value) enterApp(value);
}

// Dev-only no-login path — POSTs to /auth/dev (server.js), which only responds when the
// backend has ALLOW_DEV_LOGIN=1 set; a 404 here just means it's off, same shape of failure as
// any other disabled route, so it's shown as a normal sign-in error rather than special-cased.
async function handleDevSignIn() {
  devLoginButton.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/auth/dev`, { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || "Dev login is not enabled on this backend.");
    await Preferences.set({ key: "sessionToken", value: body.sessionToken });
    enterApp(body.sessionToken);
  } catch (e) {
    setError(`Dev sign-in failed: ${e.message ?? e}`);
  } finally {
    devLoginButton.disabled = false;
  }
}

button.addEventListener("click", handleSignIn);
devLoginButton.addEventListener("click", handleDevSignIn);
init();
checkExistingSession();

// =============================================================================================
// Main app — ported from app/public/app.js. Everything below is identical to that file except
// connectBridge(), which now takes the session token from the sign-in flow above and opens an
// AUTHENTICATED connection (?token=...) instead of the unauthenticated one app/public used —
// server.js verifies that token and scopes this connection to one specific userId before it
// ever reaches bridge.js (see server.js's upgrade handler / auth.js's verifySessionToken).
// =============================================================================================

const suggestionChip = document.getElementById('suggestionChip');
const suggestionText = document.getElementById('suggestionText');
const chipWaveIcon = document.getElementById('chipWaveIcon');
const chipLiveDot = document.getElementById('chipLiveDot');
const transcriptCursor = document.getElementById('transcriptCursor');
const inputRow = document.getElementById('inputRow');
const askInput = document.getElementById('askInput');
const micBtn = document.getElementById('micBtn');
const micWaveIcon = document.getElementById('micWaveIcon');
const micEnterIcon = document.getElementById('micEnterIcon');
const speechBubble = document.getElementById('speechBubble');
const speechBubbleText = document.getElementById('speechBubbleText');
const robot = document.getElementById('robot');
const confirmRow = document.getElementById('confirmRow');
const confirmNo = document.getElementById('confirmNo');
const confirmYes = document.getElementById('confirmYes');
const overlay = document.getElementById('overlay');
const sheetBody = document.getElementById('sheetBody');

// Robot is a static logo now — no mouth/idle animation. Kept as a named placeholder (rather
// than inlining text output at each call site) so real TTS playback can be wired in later
// without touching every caller.
function speak(text) {
  console.log(`[bro] ${text}`);
}

// --- Speech bubble (agent questions / confirmations) ---------------------------------------
// The agent's question is typed out word by word above the robot's head, rather than dropped
// in all at once — see askQuestion() below for how it's sequenced with the answer UI.
let bubbleTypeToken = 0;

function typeBubble(text) {
  // Every bit of text the assistant ever shows the user (question / confirmation / final result)
  // passes through here — single choke point, so this is the one place that needs instrumenting
  // to get it into Xcode's console. Turns out Capacitor already bridges plain console.log to
  // Xcode's console on its own (confirmed directly — the [stt] debug lines from remoteLog() show
  // up there with a "⚡️ [log] -" prefix), despite this file's own stale comment elsewhere
  // claiming otherwise. So no native plugin round trip needed here — plain console.log does it.
  console.log(`[Bro says] ${text}`);

  const token = ++bubbleTypeToken;
  speechBubble.classList.remove('hidden');
  speechBubbleText.textContent = '';
  const words = text.split(' ');
  return new Promise((resolve) => {
    let i = 0;
    (function next() {
      if (token !== bubbleTypeToken) return; // superseded by a newer question
      speechBubbleText.textContent += (i === 0 ? '' : ' ') + words[i];
      i += 1;
      if (i < words.length) {
        setTimeout(next, 90);
      } else {
        resolve();
      }
    })();
  });
}

function hideBubble() {
  bubbleTypeToken += 1; // cancel any in-flight typing
  speechBubble.classList.add('hidden');
}

// --- Question / answer -------------------------------------------------------------------
// The question types out above the robot's head; the regular text/speech bar stays up the
// whole time and the user answers by typing or talking into it, same as any other input. Voice
// and text are the entire answer surface — no separate tap-to-pick UI (see ask_user's tool
// description in agent.js: always free text now, no options rendering).
let pendingResolve = null;

async function askQuestion(question) {
  await typeBubble(question);
  return new Promise((resolve) => {
    pendingResolve = (answer) => {
      hideBubble();
      pendingResolve = null;
      updateInputAvailability();
      resolve(answer);
    };
    updateInputAvailability(); // a question is always answerable even if a task is "running"
  });
}

function resolveQuestion(answer) {
  if (pendingResolve) {
    const resolve = pendingResolve;
    resolve(answer);
  }
}

// --- Mic / live transcript -----------------------------------------------------------------
// Three states, reflected on #micBtn:
//   idle       — default mic icon, static.
//   listening  — mic armed (tapped on), waiting for voice; bars animate.
//   speaking   — voice actually detected; button pulsates on top of the bars, and the chip
//                above switches into live-transcript mode, filling in word by word.
// Real mic capture, streamed to server.js's /stt endpoint (a thin proxy to Deepgram nova-3 —
// see server.js). interim_results drives the word-by-word live render below; speech_final is
// Deepgram's own endpointing signal (a real pause was detected) and is what finalizes the
// utterance, replacing the old timer-based demo.
let listening = false;
let speaking = false;
let mediaStream = null;
let mediaRecorder = null;
let sttSocket = null;
// Accumulated across the whole listening session (module-level, not local to startListening())
// so the mic button's stop-click handler can read the latest transcript when the user decides
// to end it — dictation no longer auto-finalizes on Deepgram's speech_final (a real pause is
// not the same as "done talking"), only on an explicit second tap. finalTranscript holds
// confirmed is_final segments joined together; latestInterim holds whatever's still in flight
// so a stop mid-sentence doesn't drop the words spoken since the last is_final.
let finalTranscript = '';
let latestInterim = '';

function setSpeaking(on) {
  speaking = on;
  micBtn.classList.toggle('speaking', on);
}

function enterLiveTranscriptMode() {
  suggestionChip.classList.remove('hidden');
  suggestionChip.classList.add('live');
  chipWaveIcon.classList.add('hidden');
  chipLiveDot.classList.remove('hidden');
  transcriptCursor.classList.remove('hidden');
  suggestionText.textContent = '';
}

function exitLiveTranscriptMode() {
  suggestionChip.classList.add('hidden');
  suggestionChip.classList.remove('live');
  chipWaveIcon.classList.remove('hidden');
  chipLiveDot.classList.add('hidden');
  transcriptCursor.classList.add('hidden');
  suggestionText.textContent = '';
}

async function startListening() {
  listening = true;
  micBtn.classList.add('listening');

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    console.error('[stt] mic permission denied or unavailable', e);
    stopListening();
    return;
  }
  if (!listening) { // stopListening() ran while the permission prompt was up
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
    return;
  }

  const wsBase = API_BASE.replace(/^http/, 'ws');
  sttSocket = new WebSocket(`${wsBase}/stt?token=${encodeURIComponent(currentSessionToken)}`);

  finalTranscript = '';
  latestInterim = '';

  sttSocket.addEventListener('open', () => {
    remoteLog('[stt] socket open');
    if (!listening) return;
    // audio/mp4 (AAC) — the format Safari/WKWebView's MediaRecorder actually supports; webm/opus
    // (Chrome's default) isn't available here. Deepgram auto-detects the container from the
    // stream, so no encoding/sample_rate query params are needed on the server side.
    mediaRecorder = new MediaRecorder(mediaStream, { mimeType: 'audio/mp4' });
    mediaRecorder.addEventListener('dataavailable', (e) => {
      // sttSocket can already be null here: MediaRecorder.stop() fires one final dataavailable
      // event asynchronously, after teardownListening() has already run and nulled it out — hit
      // directly (uncaught TypeError, "null is not an object (evaluating 'sttSocket.readyState')").
      // Same null-check teardownListening() itself already uses below, just missing here.
      remoteLog(`[stt] chunk size=${e.data.size}`);
      if (e.data.size > 0 && sttSocket && sttSocket.readyState === WebSocket.OPEN) sttSocket.send(e.data);
    });
    mediaRecorder.start(250);
  });

  sttSocket.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg.type === 'error') {
      // Unlike the socket-level 'error'/'close' handlers below, this fires on a JSON error
      // message over an otherwise-healthy, still-OPEN connection (e.g. DEEPGRAM_API_KEY unset —
      // see server.js) — nothing else here would ever stop listening on its own, so without this
      // the mic stayed "on" indefinitely with zero chance of ever producing a transcript.
      remoteLog(`[stt] error: ${msg.error}`);
      stopListening();
      return;
    }

    const transcript = msg.channel?.alternatives?.[0]?.transcript;
    if (transcript === undefined) return;
    if (transcript) remoteLog(`[stt] ${msg.is_final ? 'final' : 'interim'}: "${transcript}"${msg.speech_final ? ' (speech_final)' : ''}`);

    if (!speaking && (transcript || finalTranscript)) {
      setSpeaking(true);
      enterLiveTranscriptMode();
    }

    if (msg.is_final) {
      if (transcript) finalTranscript = finalTranscript ? `${finalTranscript} ${transcript}` : transcript;
      latestInterim = '';
      suggestionText.textContent = finalTranscript;
    } else if (transcript) {
      // Not committed to finalTranscript yet — Deepgram may still revise this segment on the
      // next partial. Tracked separately so a stop-click mid-utterance can still grab it (see
      // finishListening()) instead of only ever finalizing on is_final.
      latestInterim = transcript;
      suggestionText.textContent = finalTranscript ? `${finalTranscript} ${transcript}` : transcript;
    }

    // speech_final (a detected pause) no longer ends the session — dictation now keeps
    // listening across pauses and only stops when the mic button is tapped again (see
    // finishListening(), wired to the mic button's click handler below).
  });

  sttSocket.addEventListener('error', () => { remoteLog('[stt] socket error'); if (listening) stopListening(); });
  sttSocket.addEventListener('close', (e) => { remoteLog(`[stt] socket close (code=${e.code})`); if (listening) stopListening(); });
}

function teardownListening() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
  mediaRecorder = null;
  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
  mediaStream = null;
  if (sttSocket && sttSocket.readyState === WebSocket.OPEN) sttSocket.close();
  sttSocket = null;
}

// Called only when the user taps the mic button again to stop (see the click handler below) —
// dictation no longer self-finalizes on a detected pause. Joins whatever was confirmed
// (finalTranscript) with whatever was still mid-flight (latestInterim) so nothing spoken since
// the last is_final gets dropped just because the user stopped before it firmed up.
function finishListening() {
  const transcript = finalTranscript ? (latestInterim ? `${finalTranscript} ${latestInterim}` : finalTranscript) : latestInterim;

  listening = false;
  setSpeaking(false);
  micBtn.classList.remove('listening');
  exitLiveTranscriptMode();
  teardownListening();
  finalTranscript = '';
  latestInterim = '';

  if (transcript) {
    askInput.value = transcript;
    updateMicIconMode();
    autoGrowInput();
    askInput.focus();
  }
}

// Involuntary stop only (mic permission denied, socket error/close) — discards whatever was
// transcribed so far rather than dumping a partial/garbled fragment into the input. The
// deliberate "tap mic again" stop is finishListening() below, not this.
function stopListening() {
  listening = false;
  setSpeaking(false);
  micBtn.classList.remove('listening');
  exitLiveTranscriptMode();
  teardownListening();
  finalTranscript = '';
  latestInterim = '';
}

// --- Mic button ↔ enter/send button ---------------------------------------------------------
function updateMicIconMode() {
  const hasText = askInput.value.trim().length > 0;
  micWaveIcon.classList.toggle('hidden', hasText);
  micEnterIcon.classList.toggle('hidden', !hasText);
}

// askInput is a <textarea> (multiline, for long dictated/typed asks) — its height tracks
// content via scrollHeight, reset to 'auto' first so shrinking (e.g. after clearing) isn't
// stuck at the tallest height it ever reached. Needed after every programmatic value change,
// since only real user typing fires the 'input' event on its own.
function autoGrowInput() {
  askInput.style.height = 'auto';
  askInput.style.height = `${askInput.scrollHeight}px`;
}

function submitAsk() {
  const value = askInput.value.trim();
  if (!value) return;
  if (pendingResolve) {
    resolveQuestion(value);
  } else if (!taskRunning) {
    startTask(value);
  }
  askInput.value = '';
  updateMicIconMode();
  autoGrowInput();
}

micBtn.addEventListener('click', () => {
  if (micBtn.disabled) return;
  const hasText = askInput.value.trim().length > 0;
  if (hasText) {
    submitAsk();
    return;
  }
  if (listening) {
    finishListening();
  } else {
    startListening();
  }
});

askInput.addEventListener('input', () => {
  updateMicIconMode();
  autoGrowInput();
});

askInput.addEventListener('keydown', (e) => {
  // Shift+Enter (or any IME composition) inserts a real newline instead — standard multiline
  // chat-input convention, now that askInput is a <textarea>.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submitAsk();
  }
});

// Tapping the robot is just a shortcut to focus the input — the real trigger for anything is
// typing/speaking a task and hitting send, same as the input bar always was.
robot.addEventListener('click', () => {
  if (!inputRow.classList.contains('hidden') && !askInput.disabled) askInput.focus();
});

// --- Task lifecycle ---------------------------------------------------------------------
// One task at a time (see project notes on concurrency) — the input bar is disabled for
// *starting a new task* while one is running, but stays enabled to answer that task's own
// ask_user questions (see updateInputAvailability — it checks pendingResolve, not just
// taskRunning).
let taskRunning = false;

function updateInputAvailability() {
  const block = taskRunning && !pendingResolve;
  askInput.disabled = block;
  micBtn.disabled = block;
  askInput.placeholder = block ? 'Bro is working…' : 'Ask Bro anything...';
}

function startTask(prompt) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    speak("Not connected to Bro's backend yet.");
    return;
  }
  taskRunning = true;
  updateInputAvailability();
  socket.send(JSON.stringify({ type: 'start_task', prompt }));

  // Hand the connection off to BroBackgroundService for the task's duration (see the listeners
  // above) — it's the one that can keep speaking/listening with the screen off. suspendReconnect
  // stops this socket's own close handler from racing the handoff and reconnecting on top of it.
  suspendReconnect = true;
  socket.close();
  BroBackground.start({ token: currentSessionToken, apiBase: API_BASE })
    .then(() => remoteLog('[bro-background] running — bridge handed off for hands-free task'))
    .catch((e) => {
      // No native impl on this platform (iOS, for now) — fall back to the direct-socket path so
      // the app still works, just without the hands-free background loop.
      remoteLog(`[bro-background] unavailable, staying on direct socket: ${e}`);
      suspendReconnect = false;
      connectBridge(currentSessionToken);
    });
}

async function showTransient(text) {
  if (!text) return;
  await typeBubble(text);
  setTimeout(hideBubble, 2600);
}

function resumeDirectSocket() {
  // No-op if BroBackground was never actually running (e.g. the iOS fallback in startTask()
  // already left the direct socket connected) — stop() is harmless either way.
  BroBackground.stop().catch(() => {});
  suspendReconnect = false;
  if (!socket || socket.readyState === WebSocket.CLOSED) connectBridge(currentSessionToken);
}

function onTaskDone(result) {
  taskRunning = false;
  updateInputAvailability();
  resumeDirectSocket();
  showTransient(result);
}

function onTaskError(error) {
  taskRunning = false;
  updateInputAvailability();
  resumeDirectSocket();
  showTransient(`Something went wrong: ${error}`);
}

// --- request_confirmation: Yes/No -----------------------------------------------------------
// Replaces the entire input row (not just disables it) — this isn't an open question, it's a
// binary gate, so there's no dictation surface at all while it's up. See #confirmRow / .confirm-
// row (style.css) and resolveRequestConfirmation (agent.js).
function showConfirm(summary) {
  inputRow.classList.add('hidden');
  confirmRow.classList.remove('hidden');
  typeBubble(summary);

  return new Promise((resolve) => {
    function finish(value) {
      confirmRow.classList.add('hidden');
      inputRow.classList.remove('hidden');
      hideBubble();
      confirmYes.removeEventListener('click', onYes);
      confirmNo.removeEventListener('click', onNo);
      resolve(value);
    }
    function onYes() { finish(true); }
    function onNo() { finish(false); }
    confirmYes.addEventListener('click', onYes);
    confirmNo.addEventListener('click', onNo);
  });
}

// --- Wallet sheet ----------------------------------------------------------------------------
// One bottom-sheet surface reused for every load_login/load_saved_card step plus the phone
// passphrase prompt. `cancelHandler`, when set, fires on a backdrop tap — only the "pick" steps
// support cancelling this way; the two collect-a-form steps (collectIdentity/collectCard) don't,
// since bridge.js's contract for those has no cancelled outcome to send back (see agent.js —
// resolveLoadLogin/resolveLoadSavedCard call them only after a real "add new" pick already
// happened, so backing out there would leave nothing sensible to resolve with).
let cancelHandler = null;

function openSheet(html, { onCancel = null } = {}) {
  sheetBody.innerHTML = html;
  cancelHandler = onCancel;
  overlay.classList.remove('hidden');
}

function closeSheet() {
  overlay.classList.add('hidden');
  sheetBody.innerHTML = '';
  cancelHandler = null;
}

overlay.addEventListener('click', (e) => {
  if (e.target !== overlay) return; // only the backdrop itself, not the sheet content
  if (cancelHandler) cancelHandler();
});

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Site favicon for the login sheet header — best-effort, falls back to a plain initial when a
// site has no discoverable favicon (or the request fails/is blocked). No local logo table to
// maintain; the tradeoff is the domain itself is sent to this favicon service each time.
function siteIconHtml(site) {
  const letter = escapeHtml((site || '?').charAt(0).toUpperCase());
  const url = `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(site || '')}`;
  return `<span>${letter}</span><img src="${url}" alt="" onerror="this.style.display='none'">`;
}

// Provider icons — real inline SVGs for the branded ones, simple line icons for the rest.
// wallet.js's PROVIDERS.logo (emoji) is a server-side display fallback only; the UI always uses
// this table when it has the providerType, which every wallet-sheet payload does.
const PROVIDER_ICON = {
  google_oauth: `<svg viewBox="0 0 48 48"><path fill="#4285F4" d="M45.1 24.5c0-1.6-.1-3.1-.4-4.6H24v9h11.8c-.5 2.8-2.1 5.1-4.4 6.7v5.6h7.1c4.2-3.9 6.6-9.6 6.6-16.7z"/><path fill="#34A853" d="M24 46c6 0 11-2 14.6-5.4l-7.1-5.6c-2 1.3-4.5 2.1-7.5 2.1-5.8 0-10.7-3.9-12.4-9.1H4.3v5.7C7.9 41 15.4 46 24 46z"/><path fill="#FBBC05" d="M11.6 27.9c-.4-1.3-.7-2.6-.7-3.9s.3-2.7.7-3.9v-5.7H4.3C2.8 17.5 2 20.6 2 24s.8 6.5 2.3 9.6l7.3-5.7z"/><path fill="#EA4335" d="M24 10.9c3.3 0 6.2 1.1 8.5 3.3l6.3-6.3C34.9 4.2 30 2 24 2 15.4 2 7.9 7 4.3 14.4l7.3 5.7c1.7-5.2 6.6-9.2 12.4-9.2z"/></svg>`,
  github_oauth: `<svg viewBox="0 0 16 16" fill="#181717"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>`,
  apple_oauth: `<svg viewBox="0 0 24 24" fill="#111"><path d="M16.4 12.9c0-2 1.6-2.9 1.7-3-1-1.4-2.5-1.6-3-1.6-1.3-.1-2.5.8-3.1.8-.6 0-1.6-.7-2.7-.7-1.4 0-2.7.8-3.4 2-1.5 2.5-.4 6.2 1 8.2.7 1 1.5 2.1 2.6 2 1-.1 1.4-.7 2.7-.7s1.6.7 2.7.6c1.1 0 1.8-1 2.5-2 .8-1.2 1.1-2.3 1.1-2.4-.1 0-2.1-.8-2.1-3.2zM14.4 6.6c.6-.7 1-1.7.9-2.6-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.5 1 .1 1.9-.5 2.5-1.2z"/></svg>`,
  microsoft_oauth: `<svg viewBox="0 0 23 23"><path fill="#f25022" d="M1 1h10v10H1z"/><path fill="#7fba00" d="M12 1h10v10H12z"/><path fill="#00a4ef" d="M1 12h10v10H1z"/><path fill="#ffb900" d="M12 12h10v10H12z"/></svg>`,
  sso: `<svg viewBox="0 0 24 24" fill="none" stroke="#6d28d9" stroke-width="1.8"><rect x="4" y="3" width="16" height="18" rx="1.5"/><path d="M8 8h2M8 12h2M8 16h2M14 8h2M14 12h2M14 16h2"/></svg>`,
  password: `<svg viewBox="0 0 24 24" fill="none" stroke="#6d28d9" stroke-width="1.8"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>`,
  email_otp: `<svg viewBox="0 0 24 24" fill="none" stroke="#6d28d9" stroke-width="1.8"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/></svg>`,
  phone_otp: `<svg viewBox="0 0 24 24" fill="none" stroke="#6d28d9" stroke-width="1.8"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>`,
};

function providerIconHtml(type) {
  return PROVIDER_ICON[type] || PROVIDER_ICON.password;
}

const PROVIDER_LABEL = {
  password: 'Password', google_oauth: 'Google', apple_oauth: 'Apple', github_oauth: 'GitHub',
  microsoft_oauth: 'Microsoft', sso: 'SSO', email_otp: 'Email', phone_otp: 'Phone number',
};

const FIELD_LABEL = { email: 'Email', phone: 'Phone number', username: 'Username', password: 'Password', name: 'Full name' };

// describeIdentity (wallet.js) already prefixes the label with an emoji ("🔴 Google — you@x.com")
// as a server-side display fallback — strip that leading token since the sheet renders its own
// SVG icon instead.
function stripEmojiPrefix(label) {
  return label.replace(/^\S+\s/, '');
}

// --- wallet_confirm_default_login: "use this again?" ---------------------------------------
function handleConfirmDefaultLogin({ site, identityLabel }) {
  return new Promise((resolve) => {
    function finish(value) {
      closeSheet();
      resolve({ value });
    }
    openSheet(
      `
      <div class="sheet-header">
        <div class="site-icon">${siteIconHtml(site)}</div>
        <div class="title">Login to ${escapeHtml(site)}</div>
      </div>
      <div class="sheet-row" id="rowUse">
        <div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="#6d28d9" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg></div>
        <div class="label">Use ${escapeHtml(stripEmojiPrefix(identityLabel))}</div>
      </div>
      <div class="sheet-row" id="rowOther">
        <div class="icon"><svg viewBox="0 0 24 24" fill="none" stroke="#8f8aa8" stroke-width="2"><path d="M4 12h16M4 6h16M4 18h16"/></svg></div>
        <div class="label">No, choose another</div>
      </div>
    `,
      { onCancel: () => finish(false) },
    );
    document.getElementById('rowUse').onclick = () => finish(true);
    document.getElementById('rowOther').onclick = () => finish(false);
  });
}

// --- wallet_pick_login: pick an identity or add a new one ----------------------------------
function handlePickLogin({ site, candidates, addRows }) {
  return new Promise((resolve) => {
    function finish(payload) {
      closeSheet();
      resolve(payload);
    }

    // usedAt truthy ("used at this site before") sorts above identities only known from
    // elsewhere in the wallet — see bridge.js's comment on pickLogin.
    const sorted = [...candidates].sort((a, b) => (b.usedAt ? 1 : 0) - (a.usedAt ? 1 : 0));

    const rows = sorted
      .map(
        (c, i) => `
      <div class="sheet-row" data-pick="${escapeHtml(c.key)}">
        <div class="icon">${providerIconHtml(c.providerType)}</div>
        <div class="label">${escapeHtml(stripEmojiPrefix(c.label))}</div>
        ${c.usedAt ? '<div class="star"><svg width="16" height="16" viewBox="0 0 24 24" fill="#6d28d9"><path d="M12 2l2.9 6.3 6.9.8-5.1 4.7 1.4 6.8L12 17.3 5.9 20.6l1.4-6.8L2.2 9.1l6.9-.8L12 2z"/></svg></div>' : ''}
      </div>`,
      )
      .join('');

    const addHtml = addRows
      .map(
        (a) => `
      <div class="add-row" data-add="${escapeHtml(a.providerType)}">
        <div class="icon"><svg viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></div>
        <div class="label">${providerIconHtml(a.providerType)} ${escapeHtml(a.label)}</div>
      </div>`,
      )
      .join('');

    openSheet(
      `
      <div class="sheet-header">
        <div class="site-icon">${siteIconHtml(site)}</div>
        <div class="title">Login to ${escapeHtml(site)}</div>
        <div class="cancel" id="sheetCancel">Cancel</div>
      </div>
      ${rows ? `<div class="section-label">Sign in with</div>${rows}<div class="sheet-divider"></div>` : ''}
      ${addHtml}
    `,
      { onCancel: () => finish({ cancelled: true }) },
    );

    document.getElementById('sheetCancel').onclick = () => finish({ cancelled: true });
    sheetBody.querySelectorAll('[data-pick]').forEach((el) => (el.onclick = () => finish({ pick: el.dataset.pick })));
    sheetBody.querySelectorAll('[data-add]').forEach((el) => (el.onclick = () => finish({ addNew: el.dataset.add })));
  });
}

// --- wallet_collect_identity: add-new form --------------------------------------------------
// `previousValues`/`error` are only set on a retry, after report_credential_result(kind:
// "login", success: false, reason) — agent.js reopens this exact same form instead of the
// picker, pre-filled with what was just typed, so a wrong password is a one-field fix. The
// error banner shows the real reason the model gave, not a generic "something went wrong".
function handleCollectIdentity({ type, label, identityFields, secretFields, previousValues, error }) {
  return new Promise((resolve) => {
    const fields = [...identityFields, ...secretFields];
    const fieldsHtml = fields
      .map((f) => {
        const inputType = f === 'password' ? 'password' : f === 'phone' ? 'tel' : 'text';
        const prefill = previousValues?.[f] ? ` value="${escapeHtml(previousValues[f])}"` : '';
        return `
        <div class="field-label">${FIELD_LABEL[f] || escapeHtml(f)}</div>
        <input class="field-input" data-field="${escapeHtml(f)}" type="${inputType}" placeholder="Enter ${(FIELD_LABEL[f] || f).toLowerCase()}" autocomplete="off"${prefill}>
      `;
      })
      .join('');

    openSheet(`
      <div class="sheet-header">
        <div class="provider-icon">${providerIconHtml(type)}</div>
        <div class="title">Sign in to ${escapeHtml(label)}</div>
      </div>
      ${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ''}
      <div class="form-wrap">
        ${fieldsHtml}
        <button class="sheet-btn-primary" id="submitIdentity">Sign in</button>
      </div>
    `);

    const inputs = [...sheetBody.querySelectorAll('[data-field]')];
    const submitBtn = document.getElementById('submitIdentity');
    function validate() {
      submitBtn.disabled = inputs.some((i) => !i.value.trim());
    }
    inputs.forEach((i) => i.addEventListener('input', validate));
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

// --- card brand detection + gradient skins (shared by the card list and the add-card preview) --
// IIN/BIN prefix ranges — publicly defined by the networks, no lookup table needed. Mirrors
// wallet.js's detectBrand() but runs client-side too so the add-card preview updates live as
// you type, before the number is ever sent anywhere.
function getCardBrand(number) {
  const n = String(number).replace(/\D/g, '');
  if (/^4/.test(n)) return 'visa';
  if (/^5[1-5]/.test(n) || /^2(22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)/.test(n)) return 'mastercard';
  if (/^3[47]/.test(n)) return 'amex';
  if (/^6(011|5)/.test(n)) return 'discover';
  return 'unknown';
}

const BRAND_SKIN = { visa: 'visa-purple', mastercard: 'pastel', amex: 'gold', discover: 'sunset', unknown: 'slate' };
const BRAND_LABEL = { visa: 'VISA', mastercard: 'MASTERCARD', amex: 'AMEX', discover: 'DISCOVER', unknown: 'CARD' };

// --- wallet_pick_card: pick a saved card or add a new one -----------------------------------
function handlePickCard({ cards }) {
  return new Promise((resolve) => {
    function finish(payload) {
      closeSheet();
      resolve(payload);
    }

    const rows = cards
      .map((c) => {
        const brand = c.brand || 'unknown';
        const skin = BRAND_SKIN[brand] || 'slate';
        const label = BRAND_LABEL[brand] || brand.toUpperCase();
        return `
        <div class="card-row" data-pick="${escapeHtml(c.label)}">
          <div class="card-thumb ${skin}"><div class="network" data-long="${label.length > 5}">${label}</div></div>
          <div class="details">
            <div class="masked">&bull;&bull;&bull;&bull; ${escapeHtml(c.last4)}</div>
            <div class="expires">Expires ${escapeHtml(String(c.expiryMonth).padStart(2, '0'))}/${escapeHtml(String(c.expiryYear).slice(-2))}</div>
          </div>
        </div>`;
      })
      .join('');

    openSheet(
      `
      <div class="sheet-header">
        <div class="provider-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M2 9.5h20"/></svg></div>
        <div class="title">My Cards</div>
        <div class="cancel" id="sheetCancel">Cancel</div>
      </div>
      ${rows}
      <div class="add-row" id="rowAddCard">
        <div class="icon"><svg viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></div>
        <div class="label">Add card</div>
      </div>
    `,
      { onCancel: () => finish({ cancelled: true }) },
    );

    document.getElementById('sheetCancel').onclick = () => finish({ cancelled: true });
    document.getElementById('rowAddCard').onclick = () => finish({ addNew: true });
    sheetBody.querySelectorAll('[data-pick]').forEach((el) => (el.onclick = () => finish({ pick: el.dataset.pick })));
  });
}

// --- wallet_collect_card: add-new card form, with a live preview ----------------------------
function luhnCheck(number) {
  const digits = String(number).replace(/\D/g, '');
  if (digits.length < 12 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function formatCardNumber(digits, brand) {
  if (brand === 'amex') {
    return [digits.slice(0, 4), digits.slice(4, 10), digits.slice(10, 15)].filter(Boolean).join(' ');
  }
  return digits.replace(/(.{4})/g, '$1 ').trim();
}

// `previousCard`/`error` are only set on a retry, after report_credential_result(kind: "card",
// success: false, reason) — agent.js reopens this exact form instead of the picker. CVV is
// deliberately never pre-filled even on retry (same practice as a real card form — it's not
// something worth re-displaying even within this local session).
function handleCollectCard({ previousCard, error } = {}) {
  return new Promise((resolve) => {
    const p = previousCard || {};
    const expiryPrefill = p.expiryMonth && p.expiryYear ? `${String(p.expiryMonth).padStart(2, '0')}/${String(p.expiryYear).slice(-2)}` : '';

    openSheet(`
      <div class="sheet-header">
        <div class="back" id="backToCards">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </div>
        <div class="title">Add Card</div>
      </div>
      ${error ? `<div class="form-error">Your card failed. Check if you entered everything correctly.</div>` : ''}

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
        <input class="field-input" id="cardNumber" type="text" inputmode="numeric" placeholder="1234 5678 9012 3456" maxlength="23" value="${escapeHtml(formatCardNumber(String(p.cardNumber || ''), getCardBrand(p.cardNumber || '')))}">

        <div class="field-row">
          <div class="field-group">
            <div class="field-label">Expiry</div>
            <input class="field-input" id="cardExpiry" type="text" inputmode="numeric" placeholder="MM/YY" maxlength="5" value="${escapeHtml(expiryPrefill)}">
          </div>
          <div class="field-group">
            <div class="field-label">CVV</div>
            <input class="field-input" id="cardCvv" type="text" inputmode="numeric" placeholder="123" maxlength="4">
          </div>
        </div>

        <div class="field-row">
          <div class="field-group">
            <div class="field-label">Name on card</div>
            <input class="field-input" id="cardName" type="text" placeholder="Full name" value="${escapeHtml(p.name || '')}">
          </div>
          <div class="field-group">
            <div class="field-label">Zip</div>
            <input class="field-input" id="cardZip" type="text" inputmode="numeric" placeholder="12345" maxlength="10" value="${escapeHtml(p.zip || '')}">
          </div>
        </div>

        <button class="sheet-btn-primary" id="submitCard" disabled>Add card</button>
      </div>
    `);

    const numberInput = document.getElementById('cardNumber');
    const expiryInput = document.getElementById('cardExpiry');
    const cvvInput = document.getElementById('cardCvv');
    const nameInput = document.getElementById('cardName');
    const zipInput = document.getElementById('cardZip');
    const submitBtn = document.getElementById('submitCard');
    const preview = document.getElementById('preview');
    const previewPan = document.getElementById('previewPan');
    const previewHolder = document.getElementById('previewHolder');
    const previewExp = document.getElementById('previewExp');
    const previewNetwork = document.getElementById('previewNetwork');

    function updatePreview() {
      const digits = numberInput.value.replace(/\D/g, '');
      const brand = digits ? getCardBrand(digits) : '';
      const skin = brand ? BRAND_SKIN[brand] : 'visa-purple';
      preview.className = 'card-preview ' + skin;
      const label = brand ? BRAND_LABEL[brand] : '';
      previewNetwork.textContent = label;
      previewNetwork.setAttribute('data-long', label.length > 5);

      previewPan.innerHTML = digits.length
        ? formatCardNumber(digits.padEnd(16, ' '), brand).replace(/ /g, '&bull;')
        : '&bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull; &bull;&bull;&bull;&bull;';

      previewHolder.childNodes[0].textContent = (nameInput.value || 'YOUR NAME').toUpperCase() + ' ';
      previewExp.textContent = expiryInput.value || 'MM/YY';
    }

    function validate() {
      const digits = numberInput.value.replace(/\D/g, '');
      const brand = getCardBrand(digits);
      const numOk = (brand === 'amex' ? digits.length === 15 : digits.length === 16) && luhnCheck(digits);
      const expOk = /^\d{2}\/\d{2}$/.test(expiryInput.value);
      const cvvOk = cvvInput.value.length === (brand === 'amex' ? 4 : 3);
      const nameOk = nameInput.value.trim().length > 1;
      const zipOk = /^\d{5}(-\d{4})?$/.test(zipInput.value.trim());
      submitBtn.disabled = !(numOk && expOk && cvvOk && nameOk && zipOk);
    }

    numberInput.addEventListener('input', () => {
      const digits = numberInput.value.replace(/\D/g, '').slice(0, 16);
      numberInput.value = formatCardNumber(digits, getCardBrand(digits));
      updatePreview();
      validate();
    });
    expiryInput.addEventListener('input', () => {
      let digits = expiryInput.value.replace(/\D/g, '').slice(0, 4);
      if (digits.length >= 3) digits = digits.slice(0, 2) + '/' + digits.slice(2);
      expiryInput.value = digits;
      updatePreview();
      validate();
    });
    cvvInput.addEventListener('input', () => { cvvInput.value = cvvInput.value.replace(/\D/g, '').slice(0, 4); validate(); });
    nameInput.addEventListener('input', () => { updatePreview(); validate(); });
    zipInput.addEventListener('input', () => { zipInput.value = zipInput.value.replace(/[^\d-]/g, ''); validate(); });

    submitBtn.onclick = () => {
      if (submitBtn.disabled) return;
      const digits = numberInput.value.replace(/\D/g, '');
      const [month, year] = expiryInput.value.split('/');
      const brand = getCardBrand(digits);
      const label = `${brand}-${digits.slice(-4)}-${Math.random().toString(16).slice(2, 6)}`;
      const card = {
        cardNumber: digits,
        expiryMonth: month,
        // Stored as 2 digits, not 4 — every real card form types MM/YY (2-digit year), including
        // combined single-box fields like DoorDash's, which mask to exactly 4 total digits and
        // silently truncate/reject the last 2 chars of a 4-digit year typed after the month. Hit
        // directly: type_saved typed "07" + "2027" into one masked field and got "07 / 20".
        expiryYear: year,
        cvv: cvvInput.value,
        name: nameInput.value.trim(),
        zip: zipInput.value.trim(),
      };
      closeSheet();
      resolve({ label, card });
    };

    document.getElementById('backToCards').onclick = () => {
      closeSheet();
      resolve({ cancelled: true });
    };

    updatePreview();
    validate(); // reflects any prefilled values from a retry — CVV is always blank, so this
                // stays disabled until it's re-entered even when everything else carried over
  });
}

// --- unlock_phone: passphrase prompt ---------------------------------------------------------
function handleUnlockPhone({ reason }) {
  return new Promise((resolve) => {
    const isSetup = reason === 'set';
    openSheet(
      `
      <div class="sheet-header"><div class="title">${isSetup ? 'Set Up Card Storage' : 'Unlock Wallet'}</div></div>
      <div class="unlock-copy">${
        isSetup
          ? "This passphrase will be required every time a saved card is actually used — it's separate from anything else and is never stored anywhere the backend can read on its own."
          : 'A saved card is about to be used. Enter your phone passphrase to allow it — never stored, asked fresh every time.'
      }</div>
      <div class="form-wrap">
        <input class="field-input" id="passphrase" type="password" placeholder="Passphrase" autocomplete="off">
        <button class="sheet-btn-primary" id="submitUnlock">${isSetup ? 'Set passphrase' : 'Unlock'}</button>
      </div>
    `,
      { onCancel: () => finish('') },
    );

    const input = document.getElementById('passphrase');
    function finish(value) {
      closeSheet();
      resolve({ value });
    }
    document.getElementById('submitUnlock').onclick = () => finish(input.value);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(input.value); });
    input.focus();
  });
}

// --- ask_user: sequential free-text questions -------------------------------------------------
async function handleAskQuestions({ questions = [] }) {
  const answers = [];
  for (const q of questions) answers.push(await askQuestion(q));
  return { answers };
}

// --- confirm_action -------------------------------------------------------------------------
async function handleConfirmAction({ summary }) {
  const value = await showConfirm(summary);
  return { value };
}

// --- Bridge (WebSocket) -----------------------------------------------------------------------
// server.js's /bridge endpoint: bridge.js's human-in-the-loop requests arrive here as { id,
// type, payload } and are answered with { id, payload }; task lifecycle messages (start_task /
// task_done / task_error) have no id — they're not part of that request/reply protocol, just
// plain notifications in either direction. `sessionToken` (from the sign-in flow above) is what
// makes this connection someone's — server.js verifies it before the upgrade even completes and
// scopes everything from here on to that one userId.
let socket = null;
// Set while BroBackgroundService owns the /bridge connection instead (see startTask()) — stops
// this socket's own close handler from racing it to reconnect.
let suspendReconnect = false;

const HANDLERS = {
  wallet_confirm_default_login: handleConfirmDefaultLogin,
  wallet_pick_login: handlePickLogin,
  wallet_collect_identity: handleCollectIdentity,
  wallet_pick_card: handlePickCard,
  wallet_collect_card: handleCollectCard,
  ask_questions: handleAskQuestions,
  confirm_action: handleConfirmAction,
  unlock_phone: handleUnlockPhone,
};

function connectBridge(sessionToken) {
  const wsBase = API_BASE.replace(/^http/, 'ws');
  socket = new WebSocket(`${wsBase}/bridge?token=${encodeURIComponent(sessionToken)}`);
  socket.addEventListener('open', () => remoteLog('[bridge] connected'));
  socket.addEventListener('close', () => { if (!suspendReconnect) setTimeout(() => connectBridge(sessionToken), 2000); });
  socket.addEventListener('error', () => socket.close());
  socket.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleBridgeMessage(msg);
  });
}

function reply(id, payload) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id, payload }));
}

async function handleBridgeMessage(msg) {
  if (!msg.id) {
    if (msg.type === 'task_done') onTaskDone(msg.result);
    else if (msg.type === 'task_error') onTaskError(msg.error);
    return;
  }

  const handler = HANDLERS[msg.type];
  if (!handler) return;
  reply(msg.id, await handler(msg.payload || {}));
}

// --- BroBackgroundService handoff (Android) --------------------------------------------------
// Once a task starts, BroBackgroundService becomes the sole owner of the /bridge connection —
// see startTask() below — so it can keep speaking questions and listening for answers with the
// screen off. Everything it can't answer itself (wallet_*, unlock_phone) gets forwarded here
// live if the app is open ('bridgeMessage'), rendered with the exact same handlers/sheet UI as
// the direct-socket path above, and the reply is routed back through the service (not this
// socket, which is intentionally not connected while a task is running) via BroBackground.reply.
BroBackground.addListener('bridgeMessage', async (msg) => {
  const handler = HANDLERS[msg.type];
  if (!handler) return;
  const payload = await handler(msg.payload || {});
  BroBackground.reply({ id: msg.id, payload });
});

// task_done/task_error can arrive over the native connection just as easily as this one — same
// handlers either way.
BroBackground.addListener('taskFinished', (msg) => {
  if (msg.type === 'task_done') onTaskDone(msg.result);
  else if (msg.type === 'task_error') onTaskError(msg.error);
});

// --- Voice enrollment (#enroll-screen, voiceprints.js / server.js's /voiceprint) --------------
// Tap the mic once to start; it auto-stops itself at ENROLL_DURATION_MS rather than requiring a
// second tap — removes any guesswork about "have I talked enough" from the user (voiceprints.js
// averages embeddings across multiple 5s windows, so more audio genuinely means a better
// profile; ~20s covers 4 full windows).
//
// Two backends, one UI: BroBackground.startEnrollment() (native iOS/Android — records via
// AVAudioEngine/AudioRecord) is tried first; when that rejects (no native impl — every plain web
// build, same UNIMPLEMENTED fallback shape used elsewhere in this file) this falls back to
// capturing the mic directly in the browser via Web Audio API and streaming raw PCM16 straight to
// server.js's /voiceprint socket itself — same wire format voiceprints.js expects either way,
// just produced in JS instead of natively.
const ENROLL_DURATION_MS = 20000;
const enrollMicBtn = document.getElementById('enrollMicBtn');
const enrollStatus = document.querySelector('.enroll-status');
const enrollStatusText = document.getElementById('enrollStatusText');
const enrollSkipBtn = document.getElementById('enrollSkipBtn');
const voiceSettingsBtn = document.getElementById('voiceSettingsBtn');

// Manual re-entry into #enroll-screen from main-screen's top-right button — the mirror of
// finishOnboarding() below. Only reachable once already signed in (first-run onboarding already
// covers the "never enrolled yet" case). Re-recording FOLDS into the existing profile via a
// weighted average now (voiceprints.js's finishEnrollment), rather than overwriting it — doing
// this a few times across different sessions/environments is the actual recommended way to
// strengthen the profile, not just a way to redo a botched one.
// Exiting goes through the same finishOnboarding() path either way, which re-arms wake-word —
// a safe no-op if it's already running (see WakeWordDetector.start()'s isRunning guard).
voiceSettingsBtn?.addEventListener('click', () => {
  // Reset in case a previous attempt left stale "All set!" / error text showing.
  setEnrollUiRecording(false);
  enrollStatusText.textContent = 'Tap the mic to set up voice recognition';
  enrollSkipBtn.textContent = 'Back';
  mainScreen.classList.add('hidden');
  enrollScreen.classList.remove('hidden');
});

let enrolling = false;
let enrollAutoStopTimer = null;
let webEnroll = null; // non-null only while the web-capture fallback owns the mic

function setEnrollUiRecording(on) {
  enrolling = on;
  enrollMicBtn.classList.toggle('recording', on);
  enrollMicBtn.disabled = on;
  enrollStatus.classList.toggle('recording', on);
}

// Shared by both backends — native events arrive via BroBackground.addListener below, the web
// path's own websocket messages get routed through the same function so there's one place that
// actually updates this screen's UI regardless of which backend produced the event.
function handleEnrollmentEvent(type, payload) {
  if (type === 'enrollment-progress') {
    if (!enrolling) return;
    enrollStatusText.textContent = `Listening… ${payload.seconds.toFixed(0)}s`;
  } else if (type === 'enrollment-done') {
    clearTimeout(enrollAutoStopTimer);
    teardownWebEnrollmentCapture(); // no-op if the native backend was the one running
    setEnrollUiRecording(false);
    enrollStatusText.textContent = "All set! Bro will know it's you.";
    setTimeout(finishOnboarding, 1200); // brief pause so the success message is actually seen
  } else if (type === 'enrollment-error') {
    clearTimeout(enrollAutoStopTimer);
    teardownWebEnrollmentCapture();
    setEnrollUiRecording(false);
    enrollStatusText.textContent = `Something went wrong: ${payload.error}`;
  }
}

BroBackground.addListener('enrollment-progress', (p) => handleEnrollmentEvent('enrollment-progress', p));
BroBackground.addListener('enrollment-done', (p) => handleEnrollmentEvent('enrollment-done', p));
BroBackground.addListener('enrollment-error', (p) => handleEnrollmentEvent('enrollment-error', p));

// --- Web-capture fallback --------------------------------------------------------------------

function floatTo16BitPCM(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

// Simple averaging downsample to voiceprints.js's required 16kHz — good enough for speaker-
// embedding input (TitaNet doesn't need broadcast-quality audio), and avoids pulling in a real
// resampling library for one feature. No-op if the browser's own AudioContext already gave us
// 16kHz directly (some do, when asked).
function downsampleTo16k(float32, sourceRate) {
  const targetRate = 16000;
  if (sourceRate === targetRate) return float32;
  const ratio = sourceRate / targetRate;
  const outLength = Math.round(float32.length / ratio);
  const out = new Float32Array(outLength);
  let outIdx = 0;
  let bufIdx = 0;
  while (outIdx < outLength) {
    const nextBufIdx = Math.round((outIdx + 1) * ratio);
    let sum = 0;
    let count = 0;
    for (let i = bufIdx; i < nextBufIdx && i < float32.length; i++) {
      sum += float32[i];
      count++;
    }
    out[outIdx] = count > 0 ? sum / count : 0;
    outIdx++;
    bufIdx = nextBufIdx;
  }
  return out;
}

async function startWebEnrollmentCapture() {
  const mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  const audioCtx = new AudioContextCtor();
  const source = audioCtx.createMediaStreamSource(mediaStream);
  // ScriptProcessorNode is deprecated but universally supported and simple — fine for a short,
  // one-off ~20s capture; no need for a separate AudioWorklet module just for this. Routed
  // through a silent gain node rather than straight to destination — onaudioprocess needs *some*
  // path to destination to actually fire in every browser, but this must never be audible (would
  // just be mic feedback/echo).
  const processor = audioCtx.createScriptProcessor(4096, 1, 1);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  const wsBase = API_BASE.replace(/^http/, 'ws');
  const ws = new WebSocket(`${wsBase}/voiceprint?token=${encodeURIComponent(currentSessionToken)}`);
  ws.binaryType = 'arraybuffer';

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('Could not connect to Bro')), { once: true });
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleEnrollmentEvent(msg.type, msg);
  });
  ws.addEventListener('close', () => teardownWebEnrollmentCapture()); // covers an unexpected drop too, not just our own close()

  ws.send(JSON.stringify({ type: 'start-enrollment' }));

  processor.onaudioprocess = (e) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const resampled = downsampleTo16k(e.inputBuffer.getChannelData(0), audioCtx.sampleRate);
    ws.send(floatTo16BitPCM(resampled).buffer);
  };
  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioCtx.destination);

  webEnroll = { mediaStream, audioCtx, processor, ws };
}

function finishWebEnrollmentCapture() {
  webEnroll?.ws.send(JSON.stringify({ type: 'finish-enrollment' }));
  // Teardown itself happens once enrollment-done/enrollment-error actually comes back (see
  // handleEnrollmentEvent) — not here, so any audio still in flight has a chance to arrive first.
}

// Idempotent/safe to call even when the native backend was the one running (webEnroll is null) —
// callers don't need to know which backend is active to safely "make sure this is cleaned up".
function teardownWebEnrollmentCapture() {
  if (!webEnroll) return;
  const { mediaStream, audioCtx, processor, ws } = webEnroll;
  webEnroll = null; // clear first — ws's own close handler above also calls this function
  processor.disconnect();
  mediaStream.getTracks().forEach((t) => t.stop());
  audioCtx.close().catch(() => {});
  if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
}

enrollMicBtn.addEventListener('click', async () => {
  if (enrolling) return;
  setEnrollUiRecording(true);
  enrollStatusText.textContent = 'Listening…';
  try {
    await BroBackground.startEnrollment({ token: currentSessionToken, apiBase: API_BASE });
  } catch {
    // No native impl (web, or iOS before the wakeword branch's plugin is merged in) — fall back
    // to capturing the mic directly rather than failing outright.
    try {
      await startWebEnrollmentCapture();
    } catch (e2) {
      setEnrollUiRecording(false);
      enrollStatusText.textContent = `Couldn't start recording: ${e2.message ?? e2}`;
      return;
    }
  }
  enrollAutoStopTimer = setTimeout(() => {
    if (webEnroll) finishWebEnrollmentCapture();
    else BroBackground.finishEnrollment().catch(() => {});
  }, ENROLL_DURATION_MS);
});

enrollSkipBtn.addEventListener('click', () => {
  if (enrolling) {
    clearTimeout(enrollAutoStopTimer);
    if (webEnroll) teardownWebEnrollmentCapture();
    else BroBackground.cancelEnrollment().catch(() => {});
    setEnrollUiRecording(false);
  }
  finishOnboarding();
});

// --- Wake-word activation (iOS) ---------------------------------------------------------------
// Fires the moment WakeWordDetector.swift detects "hey jarvis" (stand-in for "hey bro" — see
// project.md) — but by the time this listener runs, BroBackgroundService.startFromWake() has
// already spoken, listened, and started the task natively (see WakeWordPlugin.swift); this fires
// purely as a best-effort UI hook for whenever the app happens to be foregrounded when it
// happens, and nothing about the actual task depends on it running.
WakeWord.addListener('wake', ({ score }) => {
  remoteLog(`[wakeword] triggered (score=${score})`);
});
// Picks up a wallet_*/unlock_phone request that arrived while the app was fully closed (cached to
// disk by BroBackgroundService — see consumePendingRequest there). Checked once after sign-in;
// good enough for a personal prototype without a full app-resume listener.
async function checkPendingBackgroundRequest() {
  let result;
  try { result = await BroBackground.consumePendingRequest(); } catch { return; } // no native impl (iOS) — fine, nothing to check
  if (!result?.pending) return;
  const handler = HANDLERS[result.type];
  if (!handler) return;
  const payload = await handler(result.payload || {});
  // The service may have been killed by Android while backgrounded — start() is safe to call
  // even if it's already running, and guarantees a live socket to actually deliver this reply on.
  try { await BroBackground.start({ token: currentSessionToken, apiBase: API_BASE }); } catch { /* ignore */ }
  BroBackground.reply({ id: result.id, payload });
}

updateInputAvailability();
// connectBridge() is now called from enterApp() above, once a session token actually exists —
// not unconditionally at script load like app/public/app.js did, since there's nothing to
// authenticate the connection with before that.
