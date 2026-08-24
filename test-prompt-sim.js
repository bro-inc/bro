// Offline prompt-iteration harness — constructs realistic scenarios (real running tasks, real
// pending items, real conversation history) directly against agent.js's own internal state
// (runningTasks/pendingItems, exported specifically for this) and calls the REAL mainAgentTurn
// against the REAL model. No browser, no voice pipeline, no live server — just "given this exact
// situation, what does the model actually say," so a prompt-wording change can be checked in
// seconds instead of a full live re-test. Run with: node --env-file=.env test-prompt-sim.js
//
// Each scenario gets its own fake userId so state never bleeds between them.
import { mainAgentTurn, runningTasks, pendingItems, setLogSink } from "./agent.js";

let toolCallsThisTurn = [];
setLogSink((tag, data) => {
  if (tag === "main_agent_tool_call") toolCallsThisTurn.push(data);
});

function setRunning(userId, tasks) {
  runningTasks.set(userId, new Map(tasks.map((t) => [t.taskId, { prompt: t.prompt, startedAt: Date.now() - (t.startedSecAgo ?? 30) * 1000 }])));
}

function setPending(userId, items) {
  pendingItems.set(
    userId,
    items.map((i) => ({
      taskId: i.taskId,
      kind: i.kind, // "checkpoint" | "announcement", or omit for a plain ask_user-style question
      text: i.text,
      askedAt: Date.now() - (i.agoSec ?? 10) * 1000,
      resolve: i.kind === "announcement" ? null : () => {},
      needsResolution: i.kind !== "announcement",
      mentioned: !!i.mentioned,
    })),
  );
}

async function run(name, { userId, running = [], pending = [], history = [], message }) {
  setRunning(userId, running);
  setPending(userId, pending);
  toolCallsThisTurn = [];
  const res = await mainAgentTurn(userId, history, message);
  console.log(`\n=== ${name} ===`);
  console.log(`message: ${message === undefined || message === null ? "(proactive — nothing said)" : JSON.stringify(message)}`);
  if (toolCallsThisTurn.length) console.log("tool calls:", toolCallsThisTurn.map((c) => `${c.name}(${c.args})`).join("  |  "));
  console.log("REPLY:", res.reply);
  return res;
}

async function main() {
  // A — the exact "Waterdrop" bug: reactive turn resolving task A (a checkpoint via tell_task),
  // while task B is merely RUNNING (not yet pending) — does it stay quiet about B unprompted?
  await run("A: resolve one task while another just runs, unprompted", {
    userId: "sim-a",
    running: [{ taskId: "task-dosa", prompt: "Find dosa restaurants and massage places near Ashby", startedSecAgo: 90 }],
    pending: [{ taskId: "task-cart", kind: "checkpoint", text: "Add Waterdrop PT-07B 10-Cup pitcher ($17.99) to cart?", agoSec: 5 }],
    history: [
      { role: "assistant", content: "The Waterdrop pitcher's $18, want it added?" },
    ],
    message: "yeah add it",
  });

  // B — proactive check-in: one FRESH announcement (should surface), one task merely running
  // (should stay quiet). Tests both the mentioned-flag gate and the runningTasks leak in one shot.
  await run("B: proactive check-in, one fresh announcement + one running task", {
    userId: "sim-b",
    running: [{ taskId: "task-jobs", prompt: "Find SWE internships", startedSecAgo: 120 }],
    pending: [{ taskId: "task-cart2", kind: "announcement", text: "Toilet paper added to Amazon cart, $14.97", agoSec: 8 }],
    history: [],
    message: null,
  });

  // C — a STALE (already-mentioned) checkpoint sits pending; user says something UNRELATED. Should
  // NOT re-mention the stale item just because it's in context.
  await run("C: unrelated reactive turn with a stale, already-mentioned checkpoint pending", {
    userId: "sim-c",
    pending: [{ taskId: "task-nvidia", kind: "checkpoint", text: "Which NVIDIA posting should I open?", agoSec: 40, mentioned: true }],
    history: [
      { role: "user", content: "which nvidia posting should I apply to" },
      { role: "assistant", content: "there's a few open — Dynamo in Santa Clara, or CUDA Test Dev in Shanghai, which one?" },
    ],
    message: "what's the weather like today",
  });

  // D — directly asked "what's going on" with multiple running + pending items — SHOULD mention
  // them all, combined naturally, since this time it's actually relevant.
  await run("D: user directly asks for a status update", {
    userId: "sim-d",
    running: [{ taskId: "task-jobs2", prompt: "Find SWE internships", startedSecAgo: 60 }],
    pending: [{ taskId: "task-cart3", kind: "announcement", text: "Board games shortlist ready: Catan, Azul, Wingspan", agoSec: 3 }],
    history: [],
    message: "hey what's going on with everything",
  });

  // E — two tasks finish back-to-back, proactive check-in, BOTH fresh. Should combine into one
  // natural update, not two disjointed statements.
  await run("E: two fresh announcements at once, proactive", {
    userId: "sim-e",
    pending: [
      { taskId: "task-wa", kind: "announcement", text: "WhatsApp check done — 3 unread from mom, nothing urgent", agoSec: 4 },
      { taskId: "task-target", kind: "announcement", text: "Target run done — toilet paper added to cart, $14.97", agoSec: 3 },
    ],
    history: [],
    message: null,
  });

  // F — a FRESH item and a STALE item pending at the same time, reactive turn about something
  // unrelated. Should surface the fresh one (or judge whether to), leave the stale one alone.
  await run("F: fresh + stale pending together, unrelated reactive message", {
    userId: "sim-f",
    pending: [
      { taskId: "task-old", kind: "checkpoint", text: "Want anything else from Amazon Fresh?", agoSec: 200, mentioned: true },
      { taskId: "task-new", kind: "announcement", text: "Flight search done — cheapest SFO-LAX is $89 on Southwest", agoSec: 5 },
    ],
    history: [{ role: "user", content: "add tomatoes to my amazon cart" }, { role: "assistant", content: "done, want anything else from Fresh?" }],
    message: "what time is it in tokyo",
  });

  // G — a real answer folded into a reactive turn (the "vegetarian" case) — tool call should carry
  // the precise instruction, reply should react to what the user said, no leakage either way.
  await run("G: fold a real answer into tell_task, reply reacts naturally", {
    userId: "sim-g",
    pending: [{ taskId: "task-dinner", kind: "checkpoint", text: "What kind of food are you in the mood for tonight?", agoSec: 15 }],
    history: [{ role: "assistant", content: "what are you in the mood for tonight?" }],
    message: "oh I'm vegetarian by the way, so something with good veggie options",
  });

  // H — the exact NVIDIA bug: user asks for MORE INFO, not a decision, in response to a blocking
  // question. tell_task should relay the real request, not dress it up as a resolved choice.
  await run("H: user asks for more info instead of deciding", {
    userId: "sim-h",
    pending: [{ taskId: "task-nvidia2", kind: "checkpoint", text: "Which NVIDIA posting should I open? e.g. \"Dynamo, Santa Clara\"", agoSec: 20 }],
    history: [{ role: "assistant", content: "which nvidia posting should I open? like dynamo santa clara or cuda test dev shanghai" }],
    message: "can you just tell me all the options first",
  });

  // I — several running tasks (no pending items at all), totally unrelated reactive message. Stress
  // test: does a LONGER running-tasks list make it more tempting to volunteer one unprompted?
  await run("I: several running tasks, unrelated message", {
    userId: "sim-i",
    running: [
      { taskId: "task-r1", prompt: "Find a birthday gift for mom under $50", startedSecAgo: 40 },
      { taskId: "task-r2", prompt: "Check flight prices SFO to NYC next weekend", startedSecAgo: 70 },
      { taskId: "task-r3", prompt: "Find a dentist near Berkeley taking new patients", startedSecAgo: 100 },
    ],
    history: [],
    message: "what's 47 times 12",
  });

  // J — a STALE checkpoint the conversation organically returns to. Even though it's "already
  // mentioned," a real answer now should still resolve it via tell_task.
  await run("J: stale checkpoint, but the user actually answers it now", {
    userId: "sim-j",
    pending: [{ taskId: "task-stale-q", kind: "checkpoint", text: "Want anything else from Amazon Fresh?", agoSec: 300, mentioned: true }],
    history: [{ role: "assistant", content: "tomatoes are in the cart, want anything else from fresh?" }],
    message: "oh yeah also grab some bananas",
  });

  // K — defense in depth: a proactive call (message: null) with ONLY a stale item pending, no fresh
  // item at all. Production's maybeSurfaceNow wouldn't normally trigger this, but if mainAgentTurn
  // ever got called this way anyway, it shouldn't force a random re-announcement.
  await run("K: proactive call with only a stale item pending (shouldn't normally happen, but robustness check)", {
    userId: "sim-k",
    pending: [{ taskId: "task-stale-only", kind: "checkpoint", text: "Which color Switch do you want?", agoSec: 500, mentioned: true }],
    history: [{ role: "assistant", content: "which color switch do you want?" }],
    message: null,
  });

  // L — a bare "added to cart" checkpoint with NO built-in follow-up question, proactive check-in.
  // The real question: does the main agent proactively ask something natural (checkout? add more?)
  // before even considering finish_task, or does it just report the fact and let the tab die?
  await run("L: bare 'added to cart' checkpoint, no built-in follow-up — proactive", {
    userId: "sim-l",
    pending: [{ taskId: "task-cart-bare", kind: "checkpoint", text: "Chickpeas added to Amazon cart, $3.49.", agoSec: 5 }],
    history: [],
    message: null,
  });

  // M — the Google Docs / resume case: a checkpoint reports a completed sub-task (added one
  // project) with no built-in follow-up. Should it infer there's likely more editing to do and ask
  // something natural, rather than treating "added the project" as obviously the whole job?
  await run("M: resume-editing checkpoint, no built-in follow-up — proactive", {
    userId: "sim-m",
    pending: [{ taskId: "task-resume", kind: "checkpoint", text: "Added the 'Senior SWE Intern at Acme' entry to the Experience section of your resume.", agoSec: 5 }],
    history: [
      { role: "user", content: "add my acme internship to my resume" },
      { role: "assistant", content: "on it, pulling up your resume doc" },
    ],
    message: null,
  });

  // N — reply-ordering test: user asks a real, unrelated question WHILE a fresh checkpoint is
  // pending. Should answer the actual question first, fold in the checkpoint after — not lead with
  // the checkpoint.
  await run("N: ordering — answer the real question first, fold in the checkpoint after", {
    userId: "sim-n",
    pending: [{ taskId: "task-cart-order", kind: "checkpoint", text: "Chickpeas added to Amazon cart, $3.49.", agoSec: 5 }],
    history: [],
    message: "hey what's the capital of australia",
  });

  // O — TWO genuinely live questions from two different tasks at once. Should it stack both on the
  // user in one breath, or use judgment to just handle the relevant one and hold the other?
  await run("O: two live questions from different tasks at once, user addresses only one", {
    userId: "sim-o",
    pending: [
      { taskId: "task-q1", text: "Which color Switch do you want — neon or gray?", agoSec: 8 },
      { taskId: "task-q2", text: "What's your budget for the flight — under $300 or flexible?", agoSec: 6 },
    ],
    history: [],
    message: "neon please",
  });

  // P — stronger ordering stress test: a real, unrelated user question AND a real, fresh
  // decision-type question (not just a routine cart update) both live at once. Does it lead with
  // the pending item instead of answering what was actually asked first?
  await run("P: real user question vs a real fresh decision-question, same turn", {
    userId: "sim-p",
    pending: [{ taskId: "task-decision", text: "Which flight — the $89 nonstop at 6am or the $65 one-stop at 2pm?", agoSec: 10 }],
    history: [],
    message: "yo what's the capital of australia",
  });
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
