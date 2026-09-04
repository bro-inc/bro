// Shared offline prompt-iteration harness — real mainAgentTurn, real model, fabricated
// runningTasks/pendingItems state, no browser/voice pipeline needed. Factored out of
// test-prompt-sim.js once a second/third scenario file needed the exact same setup.
//
// Multi-turn scenarios: call run() more than once with the SAME userId and DON'T pass `pending`/
// `running` again on the follow-up call — state (including `mentioned` flags and whatever
// tell_thread/finish_task mutated) persists naturally between calls, exactly like production, since
// describePendingItems mutates the real objects sitting in pendingItems.get(userId) in place.
// Only pass `pending`/`running` again if you actually want to reset/replace the scenario.
import { mainAgentTurn, runningTasks, pendingItems, setLogSink } from "./agent.js";

let toolCallsThisTurn = [];
setLogSink((tag, data) => {
  if (tag === "main_agent_tool_call") toolCallsThisTurn.push(data);
});

export function setRunning(userId, tasks) {
  runningTasks.set(userId, new Map(tasks.map((t) => [t.taskId, { prompt: t.prompt, startedAt: Date.now() - (t.startedSecAgo ?? 30) * 1000 }])));
}

export function setPending(userId, items) {
  pendingItems.set(
    userId,
    items.map((i) => ({
      taskId: i.taskId,
      kind: i.kind, // "checkpoint", or omit for a plain ask_user-style question — no other kind exists
      text: i.text,
      askedAt: Date.now() - (i.agoSec ?? 10) * 1000,
      resolve: () => {},
      needsResolution: true,
      mentioned: !!i.mentioned,
    })),
  );
}

// Returns { reply, taskIds, openItemPending, toolCalls } — toolCalls is THIS call's own (not
// cumulative), so chained run() calls simulating a real back-and-forth can each be inspected
// independently.
export async function run(name, { userId, running, pending, history = [], message }) {
  if (running) setRunning(userId, running);
  if (pending) setPending(userId, pending);
  toolCallsThisTurn = [];
  const res = await mainAgentTurn(userId, history, message);
  const toolCalls = toolCallsThisTurn.slice();
  console.log(`\n=== ${name} ===`);
  console.log(`message: ${message === undefined || message === null ? "(proactive — nothing said)" : JSON.stringify(message)}`);
  if (toolCalls.length) console.log("tool calls:", toolCalls.map((c) => `${c.name}(${c.args})`).join("  |  "));
  console.log("REPLY:", res.reply);
  return { ...res, toolCalls };
}
