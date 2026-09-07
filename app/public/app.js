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
  } else if (!taskRunning) {
    startTask(value);
  }
  askInput.value = '';
  updateMicIconMode();
}

micBtn.addEventListener('click', () => {
  if (micBtn.disabled) return;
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
}

async function showTransient(text) {
  if (!text) return;
  await typeBubble(text);
  setTimeout(hideBubble, 2600);
}

function onTaskDone(result) {
  taskRunning = false;
  updateInputAvailability();
  showTransient(result);
}

function onTaskError(error) {
  taskRunning = false;
  updateInputAvailability();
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
// server.js's single /bridge endpoint: bridge.js's human-in-the-loop requests arrive here as
// { id, type, payload } and are answered with { id, payload }; task lifecycle messages
// (start_task / task_done / task_error) have no id — they're not part of that request/reply
// protocol, just plain notifications in either direction.
const BRIDGE_PORT = 8787;
let socket = null;

function connectBridge() {
  socket = new WebSocket(`ws://${location.hostname || 'localhost'}:${BRIDGE_PORT}/bridge`);
  socket.addEventListener('open', () => console.log('[bridge] connected'));
  socket.addEventListener('close', () => setTimeout(connectBridge, 2000));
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

  const HANDLERS = {
    wallet_collect_identity: handleCollectIdentity,
    wallet_pick_card: handlePickCard,
    wallet_collect_card: handleCollectCard,
    ask_questions: handleAskQuestions,
    confirm_action: handleConfirmAction,
    unlock_phone: handleUnlockPhone,
  };

  const handler = HANDLERS[msg.type];
  if (!handler) return;
  reply(msg.id, await handler(msg.payload || {}));
}

updateInputAvailability();
connectBridge();
