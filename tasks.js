// Per-user live registry of concurrently-running sub-agents (one entry per runTask() spawned via
// a "new_task" communicator decision — see server.js's /judge-listening and agent.js's runTask).
// Deliberately NOT a summary/status-string the communicator has to keep in sync itself: `messages`
// is a *live reference* to that task's actual runTask() conversation array while it's still alive
// (agent.js assigns it once, then just keeps pushing onto the same array — no further sync
// needed), so a status question ("what's the update on the movie tickets?") gets forwarded
// straight into the sub-agent's own context and answered from what it actually knows, instead of
// the communicator trying to reconstruct that from a stored summary.
//
// A task finishing ONE instruction is not the same as the task being over — see "paused" below,
// the whole reason this module exists in its current shape: a sub-agent that just added something
// to a cart keeps its tab/session alive and idle, ready for "checkout for me" to reuse the exact
// same browser rather than starting over from a blank tab. Only killTask() (called by the
// communicator's kill_task tool, never by the sub-agent itself) actually ends a task and lets
// `messages` finally drop — right before that, there's no live agent left to forward anything
// into, so `result` (its final, already-spoken-ready answer) is used directly instead.

// Fires "update" (userId, taskId) whenever a task lands somewhere the communicator might want to
// proactively say something about — see setPaused/setFinished below. server.js subscribes once at
// startup so a minion pausing/finishing triggers a communicator turn (and, if warranted, a kill of
// the browser tab it's holding open) immediately, instead of only ever surfacing on the NEXT time
// the user happens to speak — see communicator.js's runAnnounceTurn.
import { EventEmitter } from "node:events";
export const taskEvents = new EventEmitter();

const registry = new Map(); // userId -> Map<taskId, TaskRecord>

function tasksFor(userId) {
  if (!registry.has(userId)) registry.set(userId, new Map());
  return registry.get(userId);
}

export function createTask(userId, taskId, label) {
  tasksFor(userId).set(taskId, {
    taskId,
    label,
    status: "running", // "running" | "waiting_for_user" | "paused" | "done" | "error"
    pendingRequest: null, // { questionText } — set while waiting_for_user, for context only
    messages: null, // live reference, set by runTask() once its messages array exists
    result: null, // latest reply text — updated every pause, and again on final done/error
    announced: true, // whether `result`'s CURRENT value has been communicated yet
    killed: false, // set by killTask() below — checked by runTask()'s own loop (agent.js)
    resumeResolver: null, // set while status === "paused" — see waitForContinuation below
    createdAt: Date.now(),
  });
}

export function getTask(userId, taskId) {
  return tasksFor(userId).get(taskId);
}

export function getTasks(userId) {
  return [...tasksFor(userId).values()];
}

// Simple label/result keyword match — this is a lookup for ROUTING ("which task is the user
// talking about"), not a status summary, so it only needs to be good enough to find the right
// taskId; the actual answer comes from forwarding into that task (ask_subagent/continue_task in
// server.js) or straight from `result` once it's genuinely done.
export function searchTasks(userId, query) {
  const tasks = getTasks(userId);
  if (!query) return tasks;
  const q = query.toLowerCase();
  return tasks.filter((t) => t.label.toLowerCase().includes(q) || (t.result ?? "").toLowerCase().includes(q));
}

// PAUSE_TIMEOUT_MS bounds how long a paused task's browser tab/session sits open waiting for a
// follow-up that may never come — the whole reason this exists: setPaused() below is exactly the
// moment the communicator tells the person "done — want anything else?" and opens a 30s window
// for them to answer (see ui/wakeword-test/main.js's listenForFollowUp). If nothing continues the
// task by the time that window would have long since given up, there's nothing more coming; kill
// it automatically rather than leaving it billed and open until some unrelated future event
// happens to reconsider it. 35s, not 30s, so this always fires strictly after a real answer would
// have already resolved the pause via continueTask — never racing a genuine "yeah, checkout" that
// just barely made it in under the client's own deadline.
const PAUSE_TIMEOUT_MS = 35_000;
const pauseTimers = new Map(); // taskId -> timer, cleared the instant a task leaves "paused" any way

function clearPauseTimer(taskId) {
  clearTimeout(pauseTimers.get(taskId));
  pauseTimers.delete(taskId);
}

// (Re-)arms the auto-kill timer for a task that's paused RIGHT NOW. Shared by setPaused (the
// initial arm) and markAnnounced below (a re-arm) rather than each duplicating the timer body.
function armPauseTimer(userId, taskId) {
  clearPauseTimer(taskId);
  pauseTimers.set(
    taskId,
    setTimeout(() => {
      const t = getTask(userId, taskId);
      if (!t || t.status !== "paused") return; // already continued, killed, or gone by the time this fired
      console.log(`[tasks] pause_timeout_auto_kill: taskId=${taskId} label="${t.label}"`); // the other previously-silent action behind this whole investigation
      killTask(userId, taskId);
      removeTask(userId, taskId); // safe immediately — a paused task has no live loop that still needs to observe `killed`, see killTask's own comment
    }, PAUSE_TIMEOUT_MS),
  );
}

export function setRunning(userId, taskId, messages) {
  const task = getTask(userId, taskId);
  if (!task) return;
  task.status = "running";
  task.messages = messages;
  task.pendingRequest = null;
  clearPauseTimer(taskId);
}

export function setWaitingForUser(userId, taskId, questionText) {
  const task = getTask(userId, taskId);
  if (!task) return;
  task.status = "waiting_for_user";
  task.pendingRequest = { questionText };
}

// Called by agent.js's runTask() the moment a turn produces no more tool calls — "done with what
// was just asked," not "done for good." `messages`/the browser tab/session all stay alive; the
// task just sits here until continueTask() (a real follow-up) or killTask() (actually ending it)
// resolves the promise runTask() is awaiting via waitForContinuation() below.
export function setPaused(userId, taskId, replyText) {
  const task = getTask(userId, taskId);
  if (!task) return;
  task.status = "paused";
  task.result = replyText;
  task.announced = false;
  task.pendingRequest = null;
  taskEvents.emit("update", userId, taskId);
  armPauseTimer(userId, taskId);
}

// Returns a Promise that resolves to either { type: "continue", message } (continueTask() below
// was called — fold `message` on as the next user turn and keep going) or { type: "kill" }
// (killTask() was called instead — stop for real). agent.js's runTask() awaits this the instant
// it pauses; nothing is polling or spinning while a task just sits here idle.
export function waitForContinuation(userId, taskId) {
  return new Promise((resolve) => {
    const task = getTask(userId, taskId);
    if (!task) {
      resolve({ type: "kill" });
      return;
    }
    task.resumeResolver = resolve;
  });
}

// Called by the communicator's continue_task tool (server.js) — only does anything if the task is
// actually sitting paused right now (resumeResolver set); a task that's running/waiting_for_user/
// already done has nothing waiting to wake up. Returns whether it actually resumed anything, so
// the caller can tell the model "that task isn't paused" instead of silently no-op'ing.
export function continueTask(userId, taskId, message) {
  const task = getTask(userId, taskId);
  if (!task?.resumeResolver) return false;
  const resolve = task.resumeResolver;
  task.resumeResolver = null;
  clearPauseTimer(taskId);
  resolve({ type: "continue", message });
  return true;
}

// Called only by the communicator's kill_task tool (server.js) — never by the sub-agent itself,
// which has no ears of its own once it's mid-task (see agent.js's system prompt). If the task is
// currently paused (waiting on waitForContinuation), this wakes it up immediately with a kill
// signal instead of leaving it parked forever; if it's actively running or blocked inside an
// ask_user/request_confirmation await instead, this just flips the flag agent.js's loop checks
// between turns — server.js pairs this call with bridge.js's cancelTask() to also unblock that
// specific await right now rather than waiting for the loop's next natural check.
export function killTask(userId, taskId) {
  const task = getTask(userId, taskId);
  if (!task) return;
  task.killed = true;
  clearPauseTimer(taskId);
  if (task.resumeResolver) {
    const resolve = task.resumeResolver;
    task.resumeResolver = null;
    resolve({ type: "kill" });
  }
}

export function setFinished(userId, taskId, status, result) {
  const task = getTask(userId, taskId);
  if (!task) return;
  task.status = status; // "done" | "error"
  task.result = result;
  task.messages = null; // nothing left to forward into
  task.pendingRequest = null;
  task.announced = false;
  clearPauseTimer(taskId);
  taskEvents.emit("update", userId, taskId);
}

// Small and bounded (only tasks with something new not yet mentioned) — safe to include in full
// on every communicator turn (communicator.js inlines both this and the full getTasks() list
// directly into every prompt, no separate lookup tool needed). "paused" belongs here too, not
// just "done"/"error" — a task finishing one instruction (e.g. "added it to your cart") is just
// as worth surfacing as a task finishing for good.
export function getUnannounced(userId) {
  return getTasks(userId).filter((t) => (t.status === "done" || t.status === "error" || t.status === "paused") && !t.announced);
}

export function markAnnounced(userId, taskId) {
  const task = getTask(userId, taskId);
  if (task) task.announced = true;
}

// Called once per communicator turn (both runCommunicatorTurn and runAnnounceTurn, at the very
// start — see communicator.js) — re-arms EVERY currently-paused task's auto-kill timer, not just
// the one(s) this particular turn happens to mention. "The communicator did anything at all for
// this user" is the actual engagement signal, not "this specific task's one-time announcement."
//
// An earlier version only re-armed a task's timer at the moment it transitioned unannounced ->
// announced (inside markAnnounced above) — confirmed directly in testing this was still broken:
// a task gets announced once, then the conversation keeps referencing it turn after turn ("still
// sifting through", "want me to leave that extra one or take it out?") without ever calling
// continue_task, and none of those later mentions touched the timer because the task wasn't
// "unannounced" anymore after the first one. The timer just fired on schedule underneath live,
// ongoing conversation about the exact task being discussed — a task got killed and a whole new
// one had to be spawned to redo the same Target navigation from scratch. Blanket-touching every
// paused task on every turn is simpler and strictly more correct: it can only ever extend a
// session that's still genuinely idle-but-untouched will still expire right on schedule.
export function touchAllPaused(userId) {
  for (const t of getTasks(userId)) {
    if (t.status === "paused") armPauseTimer(userId, t.taskId);
  }
}

export function removeTask(userId, taskId) {
  tasksFor(userId).delete(taskId);
  clearPauseTimer(taskId);
}
