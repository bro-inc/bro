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

// Robot is a static logo now — no mouth/idle animation. Kept as a named placeholder (rather
// than inlining text output at each call site) so real TTS playback can be wired in later
// without touching every caller.
function speak(text) {
  console.log(`[bro] ${text}`);
}

// --- Speech bubble (agent questions) ------------------------------------------------------
// The agent's question is typed out word by word above the robot's head, rather than dropped
// in all at once — see askQuestion() below for how it's sequenced with the answer UI.
let bubbleTypeToken = 0;

function typeBubble(text) {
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
// and text are the entire answer surface — no separate tap-to-pick UI.
let pendingResolve = null;

async function askQuestion(question) {
  await typeBubble(question);
  return new Promise((resolve) => {
    pendingResolve = (answer) => {
      hideBubble();
      resolve(answer);
    };
  });
}

function resolveQuestion(answer) {
  if (pendingResolve) {
    const resolve = pendingResolve;
    pendingResolve = null;
    resolve(answer);
  }
}

// --- Mic / live transcript -----------------------------------------------------------------
// Three states, reflected on #micBtn:
//   idle       — default mic icon, static.
//   listening  — mic armed (tapped on), waiting for voice; bars animate.
//   speaking   — voice actually detected; button pulsates on top of the bars, and the chip
//                above switches into live-transcript mode, filling in word by word.
// No real ASR is wired up yet (see project notes) — DEMO_PHRASE below stands in for a live
// transcript stream so the states above are all reachable and checkable without a backend.
const DEMO_PHRASE = 'Show me my recent Chase transactions';

let listening = false;
let speaking = false;
let demoTimers = [];

function clearDemoTimers() {
  demoTimers.forEach(clearTimeout);
  demoTimers = [];
}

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

function startListening() {
  listening = true;
  micBtn.classList.add('listening');

  // Simulated VAD: a brief pause before "voice" is detected, same as a real mic wouldn't
  // pulsate the instant it's armed.
  demoTimers.push(setTimeout(() => {
    if (!listening) return;
    setSpeaking(true);
    enterLiveTranscriptMode();

    const words = DEMO_PHRASE.split(' ');
    let i = 0;
    const streamNext = () => {
      if (!listening) return;
      suggestionText.textContent += (i === 0 ? '' : ' ') + words[i];
      i += 1;
      if (i < words.length) {
        demoTimers.push(setTimeout(streamNext, 260));
      } else {
        // Brief trailing silence before finalizing, like a real endpointing timeout.
        demoTimers.push(setTimeout(() => finishListening(DEMO_PHRASE), 550));
      }
    };
    streamNext();
  }, 450));
}

function finishListening(transcript) {
  listening = false;
  setSpeaking(false);
  micBtn.classList.remove('listening');
  exitLiveTranscriptMode();

  askInput.value = transcript;
  updateMicIconMode();
  askInput.focus();
}

function stopListening() {
  clearDemoTimers();
  listening = false;
  setSpeaking(false);
  micBtn.classList.remove('listening');
  exitLiveTranscriptMode();
}

// --- Mic button ↔ enter/send button ---------------------------------------------------------
function updateMicIconMode() {
  const hasText = askInput.value.trim().length > 0;
  micWaveIcon.classList.toggle('hidden', hasText);
  micEnterIcon.classList.toggle('hidden', !hasText);
}

function submitAsk() {
  const value = askInput.value.trim();
  if (!value) return;
  if (pendingResolve) {
    resolveQuestion(value);
  } else {
    speak(`You asked: ${value}`);
  }
  askInput.value = '';
  updateMicIconMode();
}

micBtn.addEventListener('click', () => {
  const hasText = askInput.value.trim().length > 0;
  if (hasText) {
    submitAsk();
    return;
  }
  if (listening) {
    stopListening();
  } else {
    startListening();
  }
});

askInput.addEventListener('input', updateMicIconMode);

askInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    submitAsk();
  }
});

// --- Demo wiring, until a real backend exists (see project notes) --------------------------
// Tapping the robot exercises the full system end to end: a spoken response, then a question
// answered via the text/speech bar. (Not the suggestion chip — that's live-transcript-only
// now, and hidden whenever it's not actively showing one.)
robot.addEventListener('click', async () => {
  if (listening || pendingResolve) return; // already mid-flow
  speak('Sure — let me pull that up for you.');
  await new Promise((r) => setTimeout(r, 1200));
  const card = await askQuestion('Which Amex card did you mean?');
  speak(`Got it — showing ${card.toLowerCase()}.`);
  await new Promise((r) => setTimeout(r, 1200));
  const range = await askQuestion('And what time range should I use?');
  speak(`Got it — pulling ${range}.`);
});
