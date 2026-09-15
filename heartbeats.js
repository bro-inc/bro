// A heartbeat is the agent's own pulse — "at this wall-clock time, wake me up and hand me this
// note," nothing more. It is NOT a promise to tell the person anything; what actually happens on
// wake (skim a synced file, spawn a thread to go dig something up, just say something, or decide
// there's nothing worth saying) is entirely up to the model in that proactive turn, not decided
// here. Named deliberately away from "reminder" — that word alone biased the model's own
// reasoning toward "I owe them an update," the same reflex that turned quiet context-gathering
// into a status report. A heartbeat is just: check in, then be yourself. This module only owns
// the schedule itself: create/update/delete, persisted to disk, and a poll loop that calls back
// into agent.js the moment one comes due.
//
// Deliberately its own flat JSON store rather than tucked into files.js's per-user workspace —
// heartbeats aren't a document the person ever sees or uploads, and the sweep loop below needs to
// cheaply enumerate "every user who has any heartbeats at all" on each tick, which a directory of
// one file per user gives for free (no separate index to keep in sync, same reasoning as
// wallet.js/memory.js keying everything off userId-derived paths rather than a database).
//
// Same single-machine/local-disk known gap as memory.js/files.js/wallet.js — fine for now,
// would need a real store once this isn't one process on one box.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const HEARTBEATS_ROOT = path.join(process.cwd(), "data", "heartbeats");
fs.mkdirSync(HEARTBEATS_ROOT, { recursive: true });

// Same sanitizer as files.js/wallet.js — userId isn't filesystem-safe as-is.
function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every heartbeat operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function fileFor(userId) {
  return path.join(HEARTBEATS_ROOT, `${safeUserId(userId)}.json`);
}

// The file holds { userId, items } rather than a bare array — safeUserId() is lossy (e.g.
// "google:123" and "google_123" collapse to the same filename), so the sweep loop below, which
// only has filenames to go on, needs the real userId written back out of the file content itself
// rather than re-derived from the sanitized name. Every read/write here always goes through the
// real (unsanitized) userId the caller has, so this stays correct for every normal call path —
// it only matters for the sweep, which never has a real userId to start from.
function readAll(userId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileFor(userId), "utf8"));
    return Array.isArray(parsed?.items) ? parsed.items : [];
  } catch {
    return [];
  }
}

function writeAll(userId, list) {
  fs.writeFileSync(fileFor(userId), JSON.stringify({ userId, items: list }, null, 2));
}

const NOTE_CAP = 500; // a short note to self, not a place to dump a whole task brief — keep it broad, same reasoning as run_thread's own prompt

// Public: every heartbeat still scheduled for this user, soonest first. Read fresh off disk every
// call (no in-memory cache to go stale) — this is small, per-user, and read rarely enough (once
// per main-agent turn, plus the poll sweep below) that the fs round trip is a non-issue.
export function listHeartbeats(userId) {
  return readAll(userId).sort((a, b) => a.when - b.when);
}

// `sourceTaskId` (optional) — set when a THREAD, not the main agent, called set_heartbeat. It's
// never used to route the wake-up (a heartbeat always wakes main — see agent.js's
// fireHeartbeatNow; a thread that set this may not even be alive anymore by the time it fires),
// only carried along as context so main knows, when it fires, that it originated from a specific
// thread and can decide whether to tell_thread it (if it's still parked) or start fresh.
export function addHeartbeat(userId, whenMs, note, sourceTaskId = null) {
  const list = readAll(userId);
  const heartbeat = {
    id: randomUUID().slice(0, 8),
    when: whenMs,
    note: String(note || "").trim().slice(0, NOTE_CAP),
    sourceTaskId,
    createdAt: Date.now(),
  };
  list.push(heartbeat);
  writeAll(userId, list);
  return heartbeat;
}

// Partial update — pass only what's changing. Returns null if no heartbeat with that id exists
// (already fired, already deleted, or the model hallucinated an id) so the caller can tell the
// model rather than silently no-op.
export function updateHeartbeat(userId, id, { when, note } = {}) {
  const list = readAll(userId);
  const h = list.find((x) => x.id === id);
  if (!h) return null;
  if (when != null) h.when = when;
  if (note != null) h.note = String(note).trim().slice(0, NOTE_CAP);
  writeAll(userId, list);
  return h;
}

export function deleteHeartbeat(userId, id) {
  const list = readAll(userId);
  const idx = list.findIndex((x) => x.id === id);
  if (idx === -1) return false;
  list.splice(idx, 1);
  writeAll(userId, list);
  return true;
}

// --- Poll loop -----------------------------------------------------------------------------
// Deliberately dumb polling, not a per-heartbeat setTimeout: timeouts don't survive a process
// restart (one set for tomorrow would silently never fire after any deploy), and with at most a
// handful of users each with a handful of heartbeats, scanning everything every tick is cheap.
// POLL_MS bounds how late a heartbeat can fire relative to its scheduled time — 20s is well under
// anything a "check in on your homework" use case needs to feel prompt.
const POLL_MS = 20_000;

let fireFn = null; // registered by agent.js — this module never imports agent.js itself (would be circular)

// agent.js calls this once at startup with the function that actually wakes the main agent for
// one user (build the proactive turn, notify if something's said, etc.). Kept as a callback
// rather than this module importing mainAgentTurn directly so agent.js stays the only place that
// knows how a wake-up actually turns into model behavior — this module only knows *when*.
export function onHeartbeatDue(fn) {
  fireFn = fn;
}

let sweeping = false;
async function sweep() {
  if (sweeping || !fireFn) return; // still-running previous sweep, or nobody's registered yet (e.g. CLI mode) — skip this tick, not queue up
  sweeping = true;
  try {
    let files;
    try {
      files = fs.readdirSync(HEARTBEATS_ROOT).filter((f) => f.endsWith(".json"));
    } catch {
      files = [];
    }
    const now = Date.now();
    for (const file of files) {
      let userId, list;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(HEARTBEATS_ROOT, file), "utf8"));
        userId = parsed?.userId;
        list = Array.isArray(parsed?.items) ? parsed.items : [];
      } catch {
        continue;
      }
      if (!userId) continue; // pre-migration or corrupt file — nothing to fire against
      const due = list.filter((h) => h.when <= now);
      if (!due.length) continue;
      // Remove due ones BEFORE firing, not after — fireFn awaits a real model turn that can take
      // a while, and a second sweep landing mid-fire must never see (and re-fire) the same
      // heartbeat. One-shot only for now: nothing here re-inserts a "next occurrence."
      writeAll(userId, list.filter((h) => h.when > now));
      for (const h of due) {
        try {
          await fireFn(userId, h);
        } catch {
          // fireFn (agent.js) already logs its own failures; a thrown error here must not kill
          // the sweep loop for every other due heartbeat/user still waiting in this same tick.
        }
      }
    }
  } finally {
    sweeping = false;
  }
}

setInterval(() => void sweep(), POLL_MS);
