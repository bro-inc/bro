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

// pcm: Int16Array of utterance audio at SAMPLE_RATE (the window around a wake-word trigger).
// Returns whether it matches this user's enrolled voice. No profile yet -> never matches, rather
// than throwing — a user who hasn't enrolled just never passes the gate until they do.
export async function classifySpeaker(userId, pcm) {
  const profile = loadProfile(userId);
  if (!profile || !pcm || pcm.length === 0) return { matched: false, score: 0 };

  const vec = await embed(pcm);
  if (!vec) return { matched: false, score: 0 };

  const score = cosineSim(vec, profile);
  const matched = score >= MATCH_THRESHOLD;
  // Logged unconditionally (not just on mismatch) so we get a real distribution of both
  // genuine- and impostor-speaker scores against THIS app's actual mic/capture path, instead of
  // tuning MATCH_THRESHOLD blind again the way it got carried over from mans-best-friend in the
  // first place (see that const's comment above) — needed after a real false-accept (a friend's
  // voice matched) showed 0.1 is too permissive here. Safe to leave in past this round of tuning;
  // it's one line per classify call, not per-frame.
  console.log(`[voiceprint] classify userId=${userId} score=${score.toFixed(4)} matched=${matched} threshold=${MATCH_THRESHOLD}`);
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

// Chunks the full recording into windows, embeds each, and averages+normalizes into one profile
// vector — TitaNet has no built-in "enrollment session", so this is our equivalent. Overwrites
// any existing profile for this user (re-enrolling is just enrolling again).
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
  const avg = new Float32Array(dim);
  for (const v of vectors) for (let i = 0; i < dim; i++) avg[i] += v[i];
  for (let i = 0; i < dim; i++) avg[i] /= vectors.length;
  const finalVec = normalize(avg);

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(profilePath(userId), JSON.stringify({ embedding: Array.from(finalVec), enrolledAt: new Date().toISOString() }));

  const seconds = full.length / SAMPLE_RATE;
  return { seconds, windows: vectors.length };
}

export function cancelEnrollment(userId) {
  activeChunks.delete(userId);
}
