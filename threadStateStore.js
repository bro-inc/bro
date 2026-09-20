// Crash-safe disk persistence for a thread's (agent.js's runTask) own in-progress reasoning —
// the `messages` array a thread accumulates is otherwise a plain local variable inside one async
// function call, gone the instant the process dies (see conversationHistoryStore.js's own header
// for the same problem already fixed once for the main agent; this is the thread-level version,
// by request, after a redeploy was confirmed to silently kill whatever a thread was mid-task on —
// its browser tab orphaned with no explanation, its whole train of thought gone).
//
// Written after every turn (agent.js's runTask), same as conversationHistoryStore.js, and
// deliberately NOT on a special shutdown hook — a hook only fires on a clean SIGTERM, and the
// whole point is surviving an unclean kill (SIGKILL, OOM, a hard redeploy cutover) too. A record
// only lingers here if the process died mid-turn; runTask's own `finally` deletes it the instant a
// thread ends normally (kill_thread, MAX_TURNS, a real error) — a leftover file on disk IS the
// signal "this one was interrupted, not finished," read back once at boot by resumeInterruptedTasks.
import fs from "node:fs";
import path from "node:path";

const STATE_ROOT = path.join(process.cwd(), "data", "thread-state");
fs.mkdirSync(STATE_ROOT, { recursive: true });

function safeTaskId(taskId) {
  if (!taskId) throw new Error("taskId is required for every thread-state store operation.");
  return String(taskId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function fileFor(taskId) {
  return path.join(STATE_ROOT, `${safeTaskId(taskId)}.json`);
}

/** Overwrites this task's persisted state — called every turn with the exact same shape resumeTask
 *  needs to pick it back up: enough to rebuild runTask's call (userId, the original prompt/flags)
 *  plus the live `messages` array and whatever the browser was last doing. */
export function saveThreadState(taskId, { userId, userPrompt, standalone, gatheringContext, messages, targetId, lastUrl, slug }) {
  fs.writeFileSync(fileFor(taskId), JSON.stringify(
    { taskId, userId, userPrompt, standalone, gatheringContext, messages, targetId: targetId ?? null, lastUrl: lastUrl ?? null, slug: slug ?? null, savedAt: Date.now() },
    null, 2,
  ));
}

export function deleteThreadState(taskId) {
  fs.rmSync(fileFor(taskId), { force: true });
}

/** One task's persisted state, or null if it has none (never ran, already cleaned up after a
 *  normal end, or corrupt). Used to read a thread's transcript back at the moment it's killed —
 *  see agent.js's killThread — since the live `messages` array only exists inside runTask's own
 *  closure and killThread is called from outside it. */
export function loadThreadState(taskId) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(taskId), "utf8"));
  } catch {
    return null;
  }
}

/** Every interrupted task left on disk — read once at boot. Corrupt/partial files (a write that
 *  raced an actual kill mid-fs.writeFileSync) are skipped rather than crashing startup over one
 *  bad record; losing that one thread's resume is a far smaller problem than the server not
 *  coming back up at all. */
export function loadAllThreadStates() {
  let files;
  try {
    files = fs.readdirSync(STATE_ROOT).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const states = [];
  for (const f of files) {
    try {
      states.push(JSON.parse(fs.readFileSync(path.join(STATE_ROOT, f), "utf8")));
    } catch (e) {
      console.error(`[thread-state] skipping unreadable record ${f}:`, e);
    }
  }
  return states;
}
