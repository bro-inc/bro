// Ephemeral screenshot store for the `screenshot` tool (see tools.js / agent.js). A thread grabs
// shots as it browses — one product on this page, another two pages later — under short
// thread-local handles ("blush_pink", "s2"), then references them in a tell_user/ask_user string
// as [shot:handle] tokens. At send time those resolve to /shot/<id> URLs the phone loads.
//
// Nothing here persists: shots live in memory, keyed per taskId, swept after SHOT_TTL_MS, capped
// per task, and dropped wholesale when the thread's browser closes (clearShots, from tools.js's
// closePage). The <id> in the URL is a fresh 128-bit random per shot so the URL isn't guessable;
// the "handle" the model uses stays thread-local and never leaves the server.

import { randomBytes } from "node:crypto";

// The phone copies each shot into its own IndexedDB the moment it renders the bubble, so this
// store only has to survive from "message sent" to "phone fetched it once" — an hour is plenty
// even if the app was backgrounded when the reply landed.
const SHOT_TTL_MS = 60 * 60 * 1000;
const MAX_PER_TASK = 20;              // a thread that wants more than this is doing something wrong
const MAX_BYTES_PER_TASK = 24 * 1024 * 1024; // ~24MB of PNGs per task, hard ceiling

// taskId -> Map<handle, entry>   ;   entry = { id, buf, mime, at, bytes }
const byTask = new Map();
// id -> entry (same objects, for the GET /shot/:id route which has no taskId)
const byId = new Map();

function sweep(now = Date.now()) {
  for (const [taskId, m] of byTask) {
    for (const [handle, e] of m) {
      if (now - e.at > SHOT_TTL_MS) { m.delete(handle); byId.delete(e.id); }
    }
    if (m.size === 0) byTask.delete(taskId);
  }
}

// Save a shot under `handle` for `taskId`. If the handle already exists it's replaced (re-shooting
// the same thing after a tweak is normal). Returns { handle, id } or { error }.
export function saveShot(taskId, handle, buf, mime = "image/png") {
  sweep();
  if (!Buffer.isBuffer(buf) || buf.length === 0) return { error: "empty screenshot" };
  let m = byTask.get(taskId);
  if (!m) { m = new Map(); byTask.set(taskId, m); }

  const existing = m.get(handle);
  if (existing) byId.delete(existing.id);

  const totalOther = [...m.values()].reduce((n, e) => n + (e === existing ? 0 : e.bytes), 0);
  if (!existing && m.size >= MAX_PER_TASK) return { error: `too many screenshots for this thread (max ${MAX_PER_TASK}) — reuse a handle or drop some` };
  if (totalOther + buf.length > MAX_BYTES_PER_TASK) return { error: "screenshot store for this thread is full" };

  const id = randomBytes(16).toString("hex");
  const entry = { id, buf, mime, at: Date.now(), bytes: buf.length };
  m.set(handle, entry);
  byId.set(id, entry);
  return { handle, id };
}

// Resolve [shot:handle] handles to { handle: "/shot/<id>" } — only ones that currently exist for
// this task. Unknown handles are silently omitted (the renderer drops tokens it can't resolve).
export function resolveShots(taskId, handles) {
  sweep();
  const m = byTask.get(taskId);
  const out = {};
  if (!m) return out;
  for (const h of handles) {
    const e = m.get(h);
    if (e) out[h] = `/shot/${e.id}`;
  }
  return out;
}

// For the GET /shot/:id route.
export function getShotById(id) {
  sweep();
  const e = byId.get(id);
  return e ? { buf: e.buf, mime: e.mime } : null;
}

// Thread teardown (tools.js closePage) — nothing to keep once its browser is gone.
export function clearShots(taskId) {
  const m = byTask.get(taskId);
  if (!m) return;
  for (const e of m.values()) byId.delete(e.id);
  byTask.delete(taskId);
}

// Every [word] token in a string (deduped). The tokens are plain brackets — [confirmation-page],
// [blush-dress] — so this also matches ordinary bracketed text; resolveShots() then keeps only the
// ones that are actually saved handles, and the app renderer likewise only substitutes brackets
// that match a real handle (a stray [note] stays literal).
export const SHOT_TOKEN_RE = /\[([a-zA-Z0-9_-]{1,40})\]/g;
export function shotHandlesIn(text) {
  const seen = new Set();
  for (const m of String(text ?? "").matchAll(SHOT_TOKEN_RE)) seen.add(m[1]);
  return [...seen];
}
