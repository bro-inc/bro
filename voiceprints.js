// Speaker verification for gating the wake word — ported from mans-best-friend/voiceprints.js
// (see that repo: this app's original always-on continuous voice-gate design) and reworked for
// browser-agent's model: one profile per userId, not mans-best-friend's single-device flat
// name -> profile map, and no continuous real-time gating — just a single classify call right
// after "hey bro" fires, same shape as wallet.js/tools.js's other per-user data (safeUserId,
// one file per user under data/).
//
// Embedding itself still goes through a local Python sidecar (TitaNet via NVIDIA NeMo, see
// sidecar/embed_server.py) — there's no pure-JS equivalent, so server.js spawns and health-checks
// that process the same way mans-best-friend's does.
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = path.join(process.cwd(), "data", "voiceprints");
const SAMPLE_RATE = 16000; // TitaNet's required input rate
// Cosine similarity [-1,1] threshold for a match. Was 0.1, carried over blindly from
// mans-best-friend's own live-tuned value — real-world test on this app's actual capture path
// (2026-08-20, one enrolled user + one impostor, 10 classify calls logged via the console.log in
// classifySpeaker below) confirmed 0.1 was way too permissive: the impostor scored as high as
// 0.2415 and got a false accept at the wake-word trigger. Genuine scores in that same test ranged
// 0.1009-0.6232 — note the genuine floor (0.1009) and impostor ceiling (0.2415) actually overlap,
// so no single threshold is airtight on this sample; 0.35 clears every genuine score but that one
// outlier and rejects every impostor score seen so far. Still a small, informal sample (one
// person, one session) — re-validate with more data before trusting this in anything sensitive
// (wallet/payment gating), and this is still a discuss-with-Akshat-before-prod item.
const MATCH_THRESHOLD = 0.35;

// Threshold for the wake-word TRIGGER check specifically. Was loosened to 0.3 to cut genuine
// retry friction (see git history) — reverted upward after real-device testing (2026-08-24) showed
// an impostor's trigger score (0.3707) actually landed ABOVE a genuine attempt from the same
// session (0.3644). Those two numbers are basically on top of each other: the trigger check only
// has ~1s of "hey jarvis" to work with (no way to get more without the person talking more, which
// they don't do at that exact moment — they go quiet waiting for "Yeah?"), and at that signal
// quality genuine and impostor scores routinely overlap. No threshold is airtight here; 0.4 clears
// every genuine trigger score observed except that one 0.3644 outlier, and sits above every
// impostor trigger score seen so far (max 0.3707) — chosen because the user explicitly prefers
// occasional retry friction on a genuine attempt over the wake word ever acknowledging someone
// else's voice at all, even just with "Yeah?".
//
// This is NOT the actual security boundary, though — the response-level check right after (still
// MATCH_THRESHOLD, the stricter one) is. It has a clean, so-far-perfect track record: every test to
// date shows a genuine response-level floor around 0.42+ against an impostor response-level
// ceiling around 0.16 — real separation, unlike the trigger check. Nothing the impostor has said
// has ever gotten through that gate, in any test. If the trigger check occasionally still lets a
// stranger through to "Yeah?" despite this, that's the accepted residual risk of a ~1s phrase being
// a structurally weak signal, not a broken gate — the response check is what actually protects
// anything real from happening.
const TRIGGER_MATCH_THRESHOLD = 0.4;
const ENROLL_WINDOW_SECONDS = 5; // enrollment audio is embedded in windows this long, then averaged

let sidecarUrl = null;

function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every voiceprint operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function profilePath(userId) {
  return path.join(DATA_DIR, `${safeUserId(userId)}.json`);
}

function concatInt16(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Int16Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function normalize(vec) {
  let sumSq = 0;
  for (const v of vec) sumSq += v * v;
  const norm = Math.sqrt(sumSq) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

function cosineSim(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot; // both vectors are already unit-normalized
}

// pcm: Int16Array at SAMPLE_RATE. Returns a normalized embedding, or null if the sidecar
// rejected the clip (e.g. too short to get a reliable voiceprint from).
async function embed(pcm) {
  const res = await fetch(`${sidecarUrl}/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
  });
  if (!res.ok) return null;
  const { embedding } = await res.json();
  return normalize(Float32Array.from(embedding));
}

export function initVoiceprints(url) {
  sidecarUrl = url;
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function getSampleRate() {
  return SAMPLE_RATE;
}

export function hasProfile(userId) {
  return fs.existsSync(profilePath(userId));
}

function loadProfile(userId) {
  const p = profilePath(userId);
  if (!fs.existsSync(p)) return null;
  const { embedding } = JSON.parse(fs.readFileSync(p, "utf8"));
  return Float32Array.from(embedding);
}

// Same file, but also returns how many enrollment windows went into it (see finishEnrollment's
// weighted-average comment below). Profiles written before that change have no `weight` field —
// treat those as weight 1 rather than crashing/erroring, so old enrollments still fold in fine.
function loadProfileWithWeight(userId) {
  const p = profilePath(userId);
  if (!fs.existsSync(p)) return null;
  const { embedding, weight } = JSON.parse(fs.readFileSync(p, "utf8"));
  return { vector: Float32Array.from(embedding), weight: weight ?? 1 };
}

// pcm: Int16Array of utterance audio at SAMPLE_RATE (the window around a wake-word trigger, or a
// spoken response — see `context`). Returns whether it matches this user's enrolled voice. No
// profile yet -> never matches, rather than throwing — a user who hasn't enrolled just never
// passes the gate until they do.
//
// context: "trigger" (looser TRIGGER_MATCH_THRESHOLD, see that const's comment) or anything else /
// omitted (the standard, stricter MATCH_THRESHOLD — every response-level check uses this). Kept as
// a fixed named context rather than accepting a raw threshold from the caller on purpose: this is
// reached over HTTP (server.js's /voiceprint/classify) behind session-token auth only, not
// app-identity — a client-supplied numeric threshold would let anyone holding a valid token dial
// their own bar down to 0 and always match. A named context bounds the caller to one of the two
// values actually defined here.
export async function classifySpeaker(userId, pcm, context) {
  const profile = loadProfile(userId);
  if (!profile || !pcm || pcm.length === 0) return { matched: false, score: 0 };

  const vec = await embed(pcm);
  if (!vec) return { matched: false, score: 0 };

  const threshold = context === "trigger" ? TRIGGER_MATCH_THRESHOLD : MATCH_THRESHOLD;
  const score = cosineSim(vec, profile);
  const matched = score >= threshold;
  // Logged unconditionally (not just on mismatch) so we get a real distribution of both
  // genuine- and impostor-speaker scores against THIS app's actual mic/capture path, instead of
  // tuning thresholds blind the way MATCH_THRESHOLD got carried over from mans-best-friend in the
  // first place (see that const's comment above). Safe to leave in long-term; it's one line per
  // classify call, not per-frame.
  console.log(`[voiceprint] classify userId=${userId} context=${context ?? "default"} score=${score.toFixed(4)} matched=${matched} threshold=${threshold}`);
  return { matched, score };
}

// --- Enrollment: one active session per user (Map, not mans-best-friend's single global — this
// app is multi-user and multiple people could plausibly be enrolling at once). ---

const activeChunks = new Map(); // userId -> Int16Array[]

export function startEnrollment(userId) {
  activeChunks.set(userId, []);
}

// pcm: Int16Array at SAMPLE_RATE. Returns total seconds buffered so far for this user.
export function feedEnrollment(userId, pcm) {
  const chunks = activeChunks.get(userId);
  if (!chunks) throw new Error("No active enrollment for this user.");
  chunks.push(pcm);
  const totalSamples = chunks.reduce((sum, c) => sum + c.length, 0);
  return totalSamples / SAMPLE_RATE;
}

// Chunks the full recording into windows and embeds each — TitaNet has no built-in "enrollment
// session", so this is our equivalent of one. Folds the result into any EXISTING profile via a
// weighted average, instead of overwriting it (see below) — re-enrolling via the voice-settings
// re-entry button makes the profile progressively more robust, not a fresh gamble every time.
export async function finishEnrollment(userId) {
  const chunks = activeChunks.get(userId);
  if (!chunks) throw new Error("No active enrollment for this user.");
  activeChunks.delete(userId);
  const full = concatInt16(chunks);

  const windowSamples = ENROLL_WINDOW_SECONDS * SAMPLE_RATE;
  const minWindowSamples = 0.5 * SAMPLE_RATE;
  const vectors = [];
  for (let offset = 0; offset < full.length; offset += windowSamples) {
    const window = full.subarray(offset, Math.min(offset + windowSamples, full.length));
    if (window.length < minWindowSamples) continue;
    const vec = await embed(window);
    if (vec) vectors.push(vec);
  }
  if (vectors.length === 0) throw new Error("Not enough audio to enroll.");

  const dim = vectors[0].length;
  const sum = new Float32Array(dim);
  for (const v of vectors) for (let i = 0; i < dim; i++) sum[i] += v[i];

  // A single enrollment session — even averaged across its own windows — is still just one
  // sample of "what you sound like right now": one room, one distance from the mic, one moment.
  // Real testing showed that noise alone was enough to make genuine scores swing from 0.10 to
  // 0.62 (see classifySpeaker's MATCH_THRESHOLD comment). Averaging across GENUINELY SEPARATE
  // enrollment sessions (different times, rooms, phone positions) is what actually damps that
  // down, the same way the wake-word gate's two-pass confirmation damps down noise on the
  // matching side. Weighted by window count on each side so a big re-enrollment doesn't get
  // diluted by one tiny earlier one, or vice versa.
  const existing = loadProfileWithWeight(userId);
  let totalWeight = vectors.length;
  const combined = Float32Array.from(sum);
  if (existing) {
    for (let i = 0; i < dim; i++) combined[i] += existing.vector[i] * existing.weight;
    totalWeight += existing.weight;
  }
  for (let i = 0; i < dim; i++) combined[i] /= totalWeight;
  const finalVec = normalize(combined);

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(profilePath(userId), JSON.stringify({
    embedding: Array.from(finalVec),
    enrolledAt: new Date().toISOString(),
    weight: totalWeight,
  }));

  const seconds = full.length / SAMPLE_RATE;
  return { seconds, windows: vectors.length, totalWeight };
}

// Deletes the enrolled profile outright — the escape hatch for "start over clean" rather than
// folding a bad/atypical session into an otherwise-good averaged profile. Not currently wired to
// any UI button; call directly (or add one) when a hard reset is actually needed.
export function resetEnrollment(userId) {
  const p = profilePath(userId);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

export function cancelEnrollment(userId) {
  activeChunks.delete(userId);
}
