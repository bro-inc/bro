import { GoogleSignIn } from "@capawesome/capacitor-google-sign-in";
import { Preferences } from "@capacitor/preferences";
import { registerPlugin } from "@capacitor/core";

// Local native plugin (Android only for now — see ui/android/app/src/main/java/com/akshat/bro/
// BroBackgroundPlugin.kt) — not an npm package, so no dependency to add; registerPlugin() just
// creates a JS proxy that calls into whatever's registered under this name on the native side.
// Calls simply reject on platforms without an implementation yet (iOS). See sendChatMessage()
// below for the chat bar's own use of it, and BroBackgroundService.kt for why it exists: it's
// the one thing that can keep speaking + listening alive while the app isn't in the foreground.
const BroBackground = registerPlugin("BroBackground");

// Native on-device wake-word detection — same JS call site on both platforms, real
// implementations on both (ui/ios/App/App/WakeWordDetector.swift, ui/android's
// WakeWordDetector.kt). Currently listens for "hey jarvis" as a stand-in for "hey bro" (that
// needs a real trained model — see project.md). On trigger, WakeWordPlugin hands off entirely
// natively to BroBackgroundService's own wake-triggered flow — speaks, listens, and sends the
// command over the bridge socket itself via mainAgentTurn's user_message protocol, with no JS
// involved, so it works with the screen off/app backgrounded, not just foregrounded. The 'wake'
// event below (see the addListener call further down) is only a best-effort UI hook for whenever
// the app happens to be open when it fires.
const WakeWord = registerPlugin("WakeWord");

// On-device card vault (Android only for now — see CardVaultPlugin.kt for the full reasoning):
// cards are generated, stored, AND decrypted entirely on this device, gated by a real
// hardware-backed biometric prompt for every decrypt, no exceptions. Replaces the old
// phone.js/wallet.js server-side design, where the server held both the ciphertext and the
// passphrase-wrapped key and did the actual decrypt math itself — see handlePickCard/
// handleCollectCard below for what changed.
const CardVault = registerPlugin("CardVault");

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
    // it into a form. That's separate from (and unrelated to) an "oauth"-icon wallet identity
    // (wallet.js), which is about a THIRD-PARTY site's own "Continue with Google" button (e.g.
    // signing into DoorDash) — this sign-in is just what identifies YOU to Bro itself, and only
    // ever needs the idToken, verified server-side (auth.js).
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

function enterApp(sessionToken) {
  currentSessionToken = sessionToken;
  loginScreen.classList.add("hidden");
  mainScreen.classList.remove("hidden");
  checkPendingBackgroundRequest();
  // Arms hands-free activation for the whole session — on Android this starts
  // BroBackgroundService (see WakeWordPlugin.kt/BroBackgroundService.kt), which owns its OWN
  // native /bridge connection for as long as the session runs. connectBridge() below is
  // deliberately NOT also called unconditionally here anymore — confirmed directly as a real bug:
  // this app's own JS-level socket and BroBackgroundService's native one both connecting for the
  // same userId at launch silently double-registers it server-side (bridge.js's `sockets` map is
  // one slot per user, last (re)connected wins), so a reply meant for whichever one ISN'T
  // currently occupying that slot just vanishes — no error, no log, indistinguishable from the
  // background service simply never getting an answer. Only fall back to this socket if the
  // native background path genuinely isn't available (a real runtime failure, e.g. the
  // foreground-service start itself got rejected, or no native impl on this platform yet).
  // token/apiBase are captured natively for reuse on every future trigger, not just this call —
  // see WakeWordPlugin.swift.
  WakeWord.start({ token: sessionToken, apiBase: API_BASE })
    .then(() => remoteLog('[wakeword] detector armed'))
    .catch((e) => {
      remoteLog(`[wakeword] unavailable, staying on direct socket: ${e}`);
      connectBridge(sessionToken);
    });

  // Re-assert the remembered mode settings. setTextMode/setHandsOff no-op if BroBackgroundService
  // hasn't finished starting yet, so also push them once more after a beat.
  applyTextMode(textMode, { persist: false });
  applyHandsOff(handsOff, { persist: false });
  setTimeout(() => {
    BroBackground.setTextMode({ on: textMode }).catch(() => {});
    BroBackground.setHandsOff({ on: handsOff }).catch(() => {});
  }, 1500);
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
const textModeToggle = document.getElementById('textModeToggle');
const handsOffToggle = document.getElementById('handsOffToggle');
const clearChatBtn = document.getElementById('clearChatBtn');
const chatScroll = document.getElementById('chatScroll');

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
  } else {
    sendChatMessage(value);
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

// Debounced "still typing" ping — sent to agent.js's markUserActivity, currently a no-op there
// (the watchdog it used to feed is gone) but kept as a call site in case that changes again.
// Trailing-edge debounce (not throttled to fire on every keystroke): typing is bursty, and a raw
// per-keystroke send would just be noise the server does nothing extra with anyway. Fire-and-forget;
// BroBackground.typing() itself already no-ops safely if the
// background service isn't up yet, so nothing here needs its own catch.
let typingDebounce = null;
function pingTyping() {
  clearTimeout(typingDebounce);
  typingDebounce = setTimeout(() => { BroBackground.typing().catch(() => {}); }, 400);
}

askInput.addEventListener('input', () => {
  updateMicIconMode();
  autoGrowInput();
  pingTyping();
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

// --- Chat send ---------------------------------------------------------------------------
// The trigger is a message sent instead of a finalized speech segment; everything else is the
// same path (see project.md). Fire-and-forget: BroBackground.sendUserMessage forwards straight
// into BroBackgroundService's own dispatchCheckpoint (the exact same path a spoken utterance
// takes), over the ONE live bridge socket the service already owns — there's no second socket for
// this app to open (bridge.js keeps exactly one connection per user), and no separate text-reply
// channel to wait on. The reply comes back through TTS in voice mode, or as an 'agentText' event
// rendered into #chatScroll in text mode (see applyTextMode below). A real failure to even send
// (service not running) has no voice/text-reply path of its own, so it gets a visible surface here.
async function showTransient(text) {
  if (!text) return;
  await typeBubble(text);
  setTimeout(hideBubble, 2600);
}

// Sending is fire-and-forget now (see above) — nothing left to block the input on. Kept as a
// function, not inlined, since askQuestion() (pendingResolve's own flow) still calls this to make
// sure the input is usable the moment a question needs answering.
function updateInputAvailability() {
  askInput.disabled = false;
  micBtn.disabled = false;
  askInput.placeholder = 'Ask Bro anything...';
}

function sendChatMessage(text) {
  addChatMsg('me', text); // always logged to the transcript (voice turns come from 'userText')
  BroBackground.sendUserMessage({ text }).catch((e) => {
    addChatMsg('bro', `⚠️ couldn't send that: ${e.message ?? e}`, true);
    if (!textMode) showTransient(`Couldn't send that: ${e.message ?? e}`);
  });
}

// --- Modes: text (output) + hands-off (input) -------------------------------------------------
// Two independent switches, each remembered in localStorage and re-asserted to the native
// service on launch:
//   textMode  — replies render as chat bubbles instead of being spoken (BroBackgroundService's
//               speak()). Doesn't touch the mic.
//   handsOff  — the mic is live and it speaks while backgrounded. Turn off when it's mis-hearing
//               someone else, or the phone's out of range. Typing still works.
// The chat transcript (#chatScroll) is ALWAYS populated — every dispatched voice segment
// ('userText') and every reply ('agentText') — and persisted, so it's the full scrollable
// history whenever text mode is on, regardless of how a turn happened.
// Defaults: text mode on (replies as chat bubbles), hands-off off (mic not always-live).
// An explicit choice saved in localStorage still wins for both.
let textMode = true;
let handsOff = false;
try { const t = localStorage.getItem('bro-text-mode'); if (t !== null) textMode = t === '1'; } catch {}
try { const h = localStorage.getItem('bro-hands-off'); if (h !== null) handsOff = h === '1'; } catch {}

function applyTextMode(on, { persist = true } = {}) {
  textMode = on;
  if (persist) { try { localStorage.setItem('bro-text-mode', on ? '1' : '0'); } catch {} }
  document.getElementById('main-screen').classList.toggle('text-mode', on);
  chatScroll.classList.toggle('hidden', !on);
  textModeToggle.classList.toggle('on', on);
  textModeToggle.setAttribute('aria-pressed', String(on));
  textModeToggle.textContent = on ? '💬 Text' : '🔊 Speak'; // shows the CURRENT mode, not the action
  BroBackground.setTextMode({ on }).catch(() => {});
  if (on) {
    hideBubble();
    setTimeout(() => { chatScroll.scrollTop = chatScroll.scrollHeight; askInput.focus(); }, 0);
  }
}

function applyHandsOff(on, { persist = true } = {}) {
  handsOff = on;
  if (persist) { try { localStorage.setItem('bro-hands-off', on ? '1' : '0'); } catch {} }
  handsOffToggle.classList.toggle('on', on);
  handsOffToggle.classList.toggle('off', !on);
  handsOffToggle.setAttribute('aria-pressed', String(on));
  handsOffToggle.textContent = on ? '🎙️ Hands-off' : '🎙️ Off';
  BroBackground.setHandsOff({ on }).catch(() => {});
}

textModeToggle.addEventListener('click', () => applyTextMode(!textMode));
handsOffToggle.addEventListener('click', () => applyHandsOff(!handsOff));

// Transcript persistence — a bounded local log so scrollback survives an app restart. Display
// continuity only; the server keeps its own memory of the conversation.
const CHAT_LOG_KEY = 'bro-chat-log';
let chatLog = [];
try { const raw = localStorage.getItem(CHAT_LOG_KEY); chatLog = raw ? JSON.parse(raw) : []; } catch {}
if (!Array.isArray(chatLog)) chatLog = [];

// chatLog entries: {side,text,err,at} | {img:{k},at} (screenshot, bytes in IndexedDB) |
// {card:{taskId,state,liveUrl},at} (browser-view card). localStorage only holds these light
// refs; screenshot bytes live in IndexedDB so they survive a server restart / TTL / reinstall.
function trimAndSaveChatLog() {
  if (chatLog.length > 400) chatLog = chatLog.slice(-400);
  try { localStorage.setItem(CHAT_LOG_KEY, JSON.stringify(chatLog)); } catch {}
}

// --- local screenshot store (IndexedDB) ---------------------------------------------------------
// A screenshot the app receives is fetched from the server ONCE and copied here, then rendered
// from the local blob — so it's a real kept photo, not a link that 404s later.
const IMG_DB = 'bro-media', IMG_STORE = 'img';
let _imgDbP = null;
function imgDB() {
  return _imgDbP || (_imgDbP = new Promise((res, rej) => {
    const r = indexedDB.open(IMG_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(IMG_STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function imgPut(key, blob) {
  const db = await imgDB();
  await new Promise((res, rej) => {
    const tx = db.transaction(IMG_STORE, 'readwrite');
    tx.objectStore(IMG_STORE).put({ blob, at: Date.now() }, key);
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
  if (Math.random() < 0.15) pruneImgStore().catch(() => {});
}
async function imgGet(key) {
  try {
    const db = await imgDB();
    return await new Promise((res) => {
      const rq = db.transaction(IMG_STORE).objectStore(IMG_STORE).get(key);
      rq.onsuccess = () => res(rq.result && rq.result.blob || null);
      rq.onerror = () => res(null);
    });
  } catch { return null; }
}
async function pruneImgStore(keep = 250) { // keep the newest N
  const db = await imgDB();
  const rows = await new Promise((res) => {
    const out = [];
    const rq = db.transaction(IMG_STORE).objectStore(IMG_STORE).openCursor();
    rq.onsuccess = () => { const c = rq.result; if (!c) return res(out); out.push({ key: c.key, at: c.value && c.value.at || 0 }); c.continue(); };
    rq.onerror = () => res(out);
  });
  if (rows.length <= keep) return;
  rows.sort((a, b) => a.at - b.at);
  const tx = db.transaction(IMG_STORE, 'readwrite');
  for (const r of rows.slice(0, rows.length - keep)) tx.objectStore(IMG_STORE).delete(r.key);
}

function renderChatLog() {
  chatScroll.innerHTML = '';
  browserCards.clear();
  for (const m of chatLog.slice(-250)) {
    if (m.card) buildBrowserCard(m.card.taskId, m.card.state, m.card.liveUrl);
    else if (m.img) addChatImg(typeof m.img === 'string' ? { k: m.img } : m.img, { replay: true, at: m.at });
    else addChatMsg(m.side, m.text, m.err, { replay: true, at: m.at });
  }
}

// Shared by every transcript row (text bubble, screenshot, browser-view card) so a timestamp
// always reads the same way, whether freshly received or replayed from chatLog on reload.
function formatChatTime(at) {
  return (at ? new Date(at) : new Date()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function addChatMsg(side, text, isError, { replay = false, at } = {}) {
  const row = document.createElement('div');
  row.className = `chat-row ${side === 'me' ? 'me' : 'bro'}`;
  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble' + (isError ? ' err' : '');
  bubble.textContent = text;
  const meta = document.createElement('span');
  meta.className = 'chat-meta';
  meta.textContent = formatChatTime(at);
  bubble.appendChild(meta);
  row.appendChild(bubble);
  chatScroll.appendChild(row);
  requestAnimationFrame(() => { chatScroll.scrollTop = chatScroll.scrollHeight; });
  if (!replay) {
    chatLog.push({ side, text, err: !!isError, at: Date.now() });
    trimAndSaveChatLog();
  }
}

// Renders a bro reply. If it carries a `shots` map (a thread attached screenshots to a
// tell_user/ask_user — see agent.js) and the text has [handle] tokens matching those shots, split
// on just those tokens and render text / image / text / image as a sequence of chat rows. Any
// other bracketed text is left alone. Otherwise a plain bubble.
function renderAgentText(text, shots) {
  const t = (text || '').trim();
  if (!t) return;
  const keys = shots ? Object.keys(shots) : [];
  if (!keys.length) { addChatMsg('bro', t); return; }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('\\[(' + keys.map(esc).join('|') + ')\\]', 'g');
  if (!re.test(t)) { addChatMsg('bro', t); return; }
  re.lastIndex = 0;
  const parts = t.split(re); // [textChunk, handle, textChunk, handle, ...]
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const chunk = parts[i].trim();
      if (chunk) addChatMsg('bro', chunk);
    } else {
      const path = shots[parts[i]];
      if (path) addChatImg(path);
    }
  }
}

BroBackground.addListener('agentText', ({ text, shots }) => renderAgentText(text, shots));
BroBackground.addListener('userText', ({ text }) => {
  if (text && text.trim()) addChatMsg('me', text);
});

// A screenshot in the transcript. `src` is either a server path "/shot/<id>" (fresh — fetch it
// once, copy into IndexedDB, render from the local blob and remember only its key) or {k: key}
// (replay — load straight from IndexedDB, no server needed). Tap to view full-size.
function addChatImg(src, { replay = false, at } = {}) {
  at = at ?? Date.now(); // pin one timestamp for both the label and what gets logged below
  const row = document.createElement('div');
  row.className = 'chat-row bro';
  const wrap = document.createElement('div');
  wrap.className = 'chat-img-wrap';
  const img = document.createElement('img');
  img.className = 'chat-img';
  const gone = (why) => img.replaceWith(Object.assign(document.createElement('div'), { className: 'chat-img-gone', textContent: why }));
  img.addEventListener('click', () => { if (img.src) openImgOverlay(img.src); });
  wrap.appendChild(img);
  const meta = document.createElement('span');
  meta.className = 'chat-meta chat-meta-img';
  meta.textContent = formatChatTime(at);
  wrap.appendChild(meta);
  row.appendChild(wrap);
  chatScroll.appendChild(row);
  requestAnimationFrame(() => { chatScroll.scrollTop = chatScroll.scrollHeight; });

  if (src && typeof src === 'object' && src.k) {
    imgGet(src.k).then((blob) => { blob ? (img.src = URL.createObjectURL(blob)) : gone('screenshot unavailable'); });
    return;
  }
  if (typeof src !== 'string') { gone('screenshot unavailable'); return; }

  const key = src; // "/shot/<id>" is a fine stable key for the local copy
  const logIt = () => { if (!replay) { chatLog.push({ img: { k: key }, at }); trimAndSaveChatLog(); } };
  fetch(`${API_BASE}${src}?token=${encodeURIComponent(currentSessionToken || '')}`)
    .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
    .then((blob) => { img.src = URL.createObjectURL(blob); imgPut(key, blob).catch(() => {}); logIt(); })
    .catch(() => { gone('screenshot expired'); logIt(); });
}

function openImgOverlay(src) {
  const ov = document.createElement('div');
  ov.className = 'img-overlay';
  const big = document.createElement('img');
  big.src = src;
  ov.appendChild(big);
  ov.addEventListener('click', () => ov.remove());
  document.body.appendChild(ov);
}

// --- Live browser-view cards ------------------------------------------------------------------
// The service forwards server 'browser_view' pushes here (see BroBackgroundService.handleBridgeMessage).
// "open" drops a card into the transcript with an embedded live stream of that thread's cloud
// browser; "paused"/"running"/"closed" update it. Persisted into chatLog ({card:{taskId,state,
// liveUrl}}) so it comes back on reload — with the live iframe still, if the thread's browser was
// last known running/paused (the liveUrl is good for up to ~4h; if the session did end, the
// live-view page just shows "disconnected").
const browserCards = new Map(); // taskId -> { card, frame, badge, stopBtn, liveUrl }

BroBackground.addListener('browserView', (msg) => handleBrowserView(msg || {}));

function buildBrowserCard(taskId, state, liveUrl) {
  const old = browserCards.get(taskId);
  if (old) { old.card.remove(); browserCards.delete(taskId); }
  const closed = state === 'closed';
  const card = document.createElement('div');
  card.className = 'browser-card' + (state === 'paused' ? ' paused' : closed ? ' closed' : '');
  const head = document.createElement('div');
  head.className = 'bc-head';
  head.innerHTML =
    '<span class="bc-title">🌐 browser</span>' +
    '<span class="bc-badge"></span>' +
    '<button class="bc-stop" type="button">Stop</button>';
  card.appendChild(head);
  let frame = null;
  if (!closed && liveUrl) {
    frame = document.createElement('iframe');
    frame.className = 'bc-frame';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.src = liveUrl;
    card.appendChild(frame);
  }
  const stopBtn = head.querySelector('.bc-stop');
  if (closed) stopBtn.remove();
  else stopBtn.addEventListener('click', () => {
    stopBtn.disabled = true;
    stopBtn.textContent = 'stopping…';
    BroBackground.stopThread({ taskId }).catch(() => {});
  });
  const entry = { card, frame, badge: head.querySelector('.bc-badge'), stopBtn, liveUrl: liveUrl || null };
  browserCards.set(taskId, entry);
  chatScroll.appendChild(card);
  setBrowserBadge(entry, closed ? 'closed' : state === 'paused' ? 'paused' : 'running');
  requestAnimationFrame(() => { chatScroll.scrollTop = chatScroll.scrollHeight; });
  return entry;
}

function persistCard(taskId, state, liveUrl) {
  const existing = chatLog.find((m) => m.card && m.card.taskId === taskId);
  if (existing) { existing.card.state = state; if (liveUrl) existing.card.liveUrl = liveUrl; }
  else chatLog.push({ card: { taskId, state, liveUrl: liveUrl || null }, at: Date.now() });
  trimAndSaveChatLog();
}

function handleBrowserView({ taskId, state, liveUrl }) {
  if (!taskId) return;

  if (state === 'open') {
    buildBrowserCard(taskId, 'running', liveUrl);
    persistCard(taskId, 'running', liveUrl);
    return;
  }

  const entry = browserCards.get(taskId);
  if (!entry) return; // update for a card we never saw open

  if (state === 'closed') {
    entry.card.classList.add('closed');
    entry.card.classList.remove('paused');
    if (entry.frame) entry.frame.src = 'about:blank';
    if (entry.stopBtn) entry.stopBtn.remove();
  } else if (state === 'paused') {
    entry.card.classList.add('paused');
  } else if (state === 'running') {
    entry.card.classList.remove('paused');
  }
  setBrowserBadge(entry, state);
  persistCard(taskId, state, entry.liveUrl);
}

function setBrowserBadge(entry, state) {
  const label = state === 'closed' ? '✓ closed' : state === 'paused' ? '⏸ paused' : 'live';
  const dot = state === 'running' ? '<span class="bc-dot"></span>' : '';
  entry.badge.innerHTML = dot + label;
}

// Wipes the transcript everywhere it lives: the DOM, the in-memory/localStorage log, the
// IndexedDB screenshot store, any live browser-view cards, and — via /chat/clear — the agent's
// own server-side conversation memory (mainAgentHistory), so the next turn really does start
// fresh instead of the agent still remembering everything that was just cleared on screen.
async function clearChatLog() {
  chatLog = [];
  trimAndSaveChatLog();
  chatScroll.innerHTML = '';
  browserCards.clear();
  try {
    const db = await imgDB();
    await new Promise((res, rej) => {
      const tx = db.transaction(IMG_STORE, 'readwrite');
      tx.objectStore(IMG_STORE).clear();
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
  } catch {}
  try {
    await fetch(`${API_BASE}/chat/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: currentSessionToken }),
    });
  } catch {} // best-effort — local transcript is already cleared either way
}
clearChatBtn.addEventListener('click', () => { clearChatLog(); });

renderChatLog();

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
// One bottom-sheet surface reused for every load_saved_card step (pickCard/collectCard) plus
// ask_user_login's collectIdentity and the phone passphrase prompt. `cancelHandler`, when set, fires
// on a backdrop tap — only pickCard supports cancelling this way; the collect-a-form steps
// (collectIdentity/collectCard) don't, since bridge.js's contract for those has no cancelled
// outcome to send back (see agent.js — resolveAskUserLogin/pickOrAddCard call them only once
// there's actually a form worth filling, so backing out there would leave nothing sensible to
// resolve with).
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

// No provider icon at all for now — deliberately pulled back out (was a small closed bucket set,
// oauth/sso/password/otp) rather than left half-built. Every sign-in row just shows its `title`/
// `label` text; nothing here classifies what kind of login it is. Can come back later without
// touching the identity shape (wallet.js) at all.

// Field names are still whatever the model reads off the real page (username, email, netid,
// security_answer, ...) — this is a friendly-casing fallback for the handful of common ones, with
// the raw field name shown as-is for anything else.
const FIELD_LABEL = { email: 'Email', phone: 'Phone number', username: 'Username', password: 'Password', name: 'Full name' };

// wallet_confirm_default_login/wallet_pick_login handlers used to live here — removed along
// with the load_login tool (agent.js) and confirmDefaultLogin/pickLogin (bridge.js): both were
// phone-sheet tap flows for a saved-identity reuse path that doesn't exist right now. Rebuild
// voice-first, not as these same two functions, when that path comes back.

// --- wallet_collect_identity: add-new form --------------------------------------------------
// `previousValues` is set when the model passed `last: true` on a retry (agent.js's
// ask_user_login) — same form reopens pre-filled with what was just typed, so a wrong password
// is a one-field fix. No error banner here — there's no dedicated failure tool call at all any
// more (see agent.js's resolveAddToWallet); the main agent just speaks whatever `context` the
// retry's ask_user_login call supplied, before this form even opens — nothing left to show
// visually; a red bar duplicating what was just heard was worse, not better.
function handleCollectIdentity({ label, identityFields, secretFields, previousValues }) {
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
        <div class="title">Sign in to ${escapeHtml(label)}</div>
      </div>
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
// No longer takes `cards` from the server — the server doesn't hold any card data at all anymore
// (see CardVaultPlugin.kt's header). This device is the only source of truth for what's saved, so
// the list comes from CardVault.listCards() (metadata only, no decrypt) right here. Picking a row
// triggers CardVault.useCard(label), which fires a real biometric prompt and — only on success —
// returns the actual decrypted card; `finish` below forwards whatever that resolves to (a real
// card, or { cancelled: true } if the prompt was declined/failed) straight back to the server as
// this whole call's result, so a tap-to-use is genuinely one round trip end to end.
async function handlePickCard() {
  const { cards } = await CardVault.listCards();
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
    // One tap = one biometric prompt + decrypt, in a single native round trip — see this
    // function's own header. `busy` guards against a fast double-tap firing two concurrent
    // prompts (the system only really supports one at a time anyway).
    let busy = false;
    sheetBody.querySelectorAll('[data-pick]').forEach((el) => {
      el.onclick = async () => {
        if (busy) return;
        busy = true;
        try {
          finish(await CardVault.useCard({ label: el.dataset.pick }));
        } catch (e) {
          finish({ cancelled: true });
        } finally {
          busy = false;
        }
      };
    });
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

// No pre-fill on a retry — a card retry (agent.js's pickOrAddCard, reached via calling
// load_saved_card fresh again) just starts blank now, by request; simpler than carrying the
// same `last`-style pre-fill the login side has. No error banner either — the main agent speaks
// what went wrong out loud before this form ever (re)opens, same reasoning as
// handleCollectIdentity. `p` stays an empty object rather than being removed outright — every
// field below reads from it the same way whether or not pre-fill ever comes back.
function handleCollectCard() {
  return new Promise((resolve) => {
    const p = {};
    const expiryPrefill = p.expiryMonth && p.expiryYear ? `${String(p.expiryMonth).padStart(2, '0')}/${String(p.expiryYear).slice(-2)}` : '';

    openSheet(`
      <div class="sheet-header">
        <div class="back" id="backToCards">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </div>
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

    // Deliberately does NOT persist to CardVault here — same "not saved until it's actually
    // worked" property the wallet always had (see agent.js's resolveAddToWallet): a mistyped or
    // declined card shouldn't earn a permanent spot on-device just for having been typed once.
    // This only resolves the plaintext straight back for THIS task's immediate use;
    // handleSaveCard (below) is what actually calls CardVault.addCard, fired only once
    // add_to_wallet({ kind: "card" }) confirms it really worked.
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
    validate(); // everything starts blank now, so this always leaves the button disabled on open
  });
}

// --- wallet_save_card: persist a just-verified card on-device -------------------------------
// Fired only once agent.js's add_to_wallet({ kind: "card" }) confirms a
// freshly-collected card actually worked — see handleCollectCard's own comment for why this
// isn't called at collection time. No UI, no biometric (same public-key-encrypt-only reasoning
// as CardVault.addCard itself) — this just needs to finish before the caller reports back.
async function handleSaveCard({ label, card }) {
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
// type, payload } and are answered with { id, payload }. This socket is only ever opened as a
// fallback (see enterApp()) — normally BroBackgroundService owns the one live connection instead,
// and the chat bar talks to it via BroBackground.sendUserMessage(), not this socket at all.
// `sessionToken` (from the sign-in flow above) is what makes this connection someone's —
// server.js verifies it before the upgrade even completes and scopes everything from here on to
// that one userId.
let socket = null;

const HANDLERS = {
  wallet_collect_identity: handleCollectIdentity,
  wallet_pick_card: handlePickCard,
  wallet_collect_card: handleCollectCard,
  wallet_save_card: handleSaveCard,
  ask_questions: handleAskQuestions,
  confirm_action: handleConfirmAction,
};

function connectBridge(sessionToken) {
  const wsBase = API_BASE.replace(/^http/, 'ws');
  socket = new WebSocket(`${wsBase}/bridge?token=${encodeURIComponent(sessionToken)}`);
  socket.addEventListener('open', () => remoteLog('[bridge] connected'));
  socket.addEventListener('close', () => setTimeout(() => connectBridge(sessionToken), 2000));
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
  // start_task/task_done/task_error (the old protocol) are gone — the server only ever speaks
  // user_message/main_reply now (see server.js), and this direct-socket path is itself only a
  // fallback for when BroBackgroundService can't run at all (see connectBridge's callers). A
  // no-id message reaching here today is unexpected; nothing left to do with one.
  if (!msg.id) return;

  const handler = HANDLERS[msg.type];
  if (!handler) return;
  reply(msg.id, await handler(msg.payload || {}));
}

// --- BroBackgroundService handoff (Android) --------------------------------------------------
// BroBackgroundService is the sole owner of the /bridge connection for the whole session (see
// enterApp()), so it can keep speaking/listening with the screen off. Everything it can't answer
// itself (wallet_*, unlock_phone) gets forwarded here live if the app is open ('bridgeMessage'),
// rendered with the exact same handlers/sheet UI as the direct-socket path above, and the reply
// is routed back through the service (not this socket, which is normally not even connected —
// see `socket`'s own comment) via BroBackground.reply.
BroBackground.addListener('bridgeMessage', async (msg) => {
  const handler = HANDLERS[msg.type];
  if (!handler) return;
  const payload = await handler(msg.payload || {});
  BroBackground.reply({ id: msg.id, payload });
});

// taskFinished (start_task/task_done/task_error) was the old protocol's completion signal — gone
// along with start_task itself (see handleBridgeMessage above and server.js). A task's completion
// now arrives as a proactive main_reply, which BroBackgroundService already speaks natively; there
// is nothing left for this listener to do.

// --- Wake-word activation (iOS) ---------------------------------------------------------------
// Fires the moment WakeWordDetector.swift detects "hey jarvis" (stand-in for "hey bro" — see
// project.md) — but by the time this listener runs, BroBackgroundService.startFromWake() has
// already spoken, listened, and started the task natively (see WakeWordPlugin.swift); this fires
// purely as a best-effort UI hook for whenever the app happens to be foregrounded when it
// happens, and nothing about the actual task depends on it running.
WakeWord.addListener('wake', ({ score }) => {
  remoteLog(`[wakeword] triggered (score=${score})`);
});

// TEMP — live readout of ProximityGate.kt's near/far verdict. Proximity IS the real trigger now
// (BroBackgroundService.kt's onStartCommand wires ProximityGate.onStateChanged straight into
// starting/ending a conversation) — this badge is just a visible dial for hand-tuning
// NEAR_THRESHOLD_DB/FAR_THRESHOLD_DB against how the phone's actually held, not load-bearing
// logic itself. Android only — the event just never fires on iOS, same silent-no-op-if-no-
// listener contract every BroBackground event already has. Safe to rip out, along with
// #proximityBadge in index.html/styles.css, once thresholds are settled.
const proximityBadge = document.getElementById('proximityBadge');
const proximityState = document.getElementById('proximityState');
const proximityDb = document.getElementById('proximityDb');
const proximityL = document.getElementById('proximityL');
const proximityR = document.getElementById('proximityR');
// dbL/dbR — per-mic dBFS (bottom/top, whichever is actually channel 0/1 on this device — see
// SharedMicInput.kt's own comment), smoothed the same ~480ms as ildDb before this ever arrives —
// added alongside the existing ILD readout so an absolute-volume-only hypothesis (e.g. "just gate
// on the bottom mic being loud enough, skip the ratio entirely") can be eyeballed live against the
// same real audio, not just reasoned about.
BroBackground.addListener('proximity', ({ near, ildDb, dbL, dbR }) => {
  if (!proximityBadge) return;
  proximityBadge.classList.toggle('proximity-near', near);
  proximityBadge.classList.toggle('proximity-far', !near);
  proximityState.textContent = near ? 'NEAR' : 'FAR';
  proximityDb.textContent = `${ildDb >= 0 ? '+' : ''}${ildDb.toFixed(1)}dB`;
  if (proximityL && typeof dbL === 'number') proximityL.textContent = `${dbL.toFixed(1)}dB`;
  if (proximityR && typeof dbR === 'number') proximityR.textContent = `${dbR.toFixed(1)}dB`;
});

// Live transcript for the proximity-gated conversation loop (BroBackgroundService.kt's own
// dispatchCheckpoint/handleSttMessage — see that file) — renders through the exact same
// live-transcript chip the manual mic button already uses (enterLiveTranscriptMode/
// exitLiveTranscriptMode, both defined above), one rendering surface regardless of which input
// path is actually driving it right now.
BroBackground.addListener('transcript', ({ active, text }) => {
  if (active) {
    if (suggestionChip.classList.contains('hidden')) enterLiveTranscriptMode();
    suggestionText.textContent = text;
  } else {
    exitLiveTranscriptMode();
  }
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
