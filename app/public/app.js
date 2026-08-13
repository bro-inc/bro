const suggestionChip = document.getElementById('suggestionChip');
const askInput = document.getElementById('askInput');
const micBtn = document.getElementById('micBtn');
const questionCard = document.getElementById('questionCard');
const questionText = document.getElementById('questionText');
const questionOptions = document.getElementById('questionOptions');

// Robot is a static logo now — no mouth/idle animation. Kept as a named placeholder (rather
// than inlining text output at each call site) so real TTS playback can be wired in later
// without touching every caller.
function speak(text) {
  console.log(`[bro] ${text}`);
}

// --- Question / answer card --------------------------------------------------------------
// Shown when the assistant needs a choice from the user. Options are tappable, Kahoot-style,
// but this is deliberately NOT the only way to answer — a real voice pipeline should resolve
// the spoken answer against `options` (fuzzy match) and call resolveQuestion() itself, same
// as a tap does. No such pipeline is wired up yet (see project notes).
let pendingResolve = null;

function showQuestion(question, options) {
  questionText.textContent = question;
  questionOptions.innerHTML = '';
  options.forEach((opt) => {
    const btn = document.createElement('button');
    btn.className = 'question-option';
    btn.textContent = opt;
    btn.addEventListener('click', () => resolveQuestion(opt));
    questionOptions.appendChild(btn);
  });
  questionCard.classList.remove('hidden');
  return new Promise((resolve) => {
    pendingResolve = resolve;
  });
}

function resolveQuestion(answer) {
  questionCard.classList.add('hidden');
  if (pendingResolve) {
    pendingResolve(answer);
    pendingResolve = null;
  }
}

// --- Mic button ----------------------------------------------------------------------------
// Stub for now — no audio pipeline wired up yet (see project notes: this whole file has no
// backend connection). Just gives the button a visible pressed/listening state so the UI
// reads correctly before any real capture exists.
let listening = false;
micBtn.addEventListener('click', () => {
  listening = !listening;
  micBtn.classList.toggle('listening', listening);
});

// --- Demo wiring, until a real backend exists (see project notes) --------------------------
// Tapping the suggestion chip exercises the two pieces above end to end: a spoken response,
// followed by a question with options, so the visual system is checkable without any backend.
suggestionChip.addEventListener('click', async () => {
  speak("Sure — let me pull that up for you.", { durationMs: 1800 });
  await new Promise((r) => setTimeout(r, 2000));
  const answer = await showQuestion('Which Amex card did you mean?', ['Personal Gold', 'Business Platinum', 'Both']);
  speak(`Got it — showing ${answer.toLowerCase()}.`, { durationMs: 1600 });
});

askInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && askInput.value.trim()) {
    speak(`You asked: ${askInput.value.trim()}`, { durationMs: 1600 });
    askInput.value = '';
  }
});
