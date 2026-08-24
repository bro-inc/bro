// Tests the "one question at a time" rule specifically: when multiple checkpoints/questions are
// genuinely live at once, only ONE should actually get surfaced (with a real next-step question,
// per the checkpoint fix) in a given turn — the rest should stay completely silent, not even
// mentioned as a bare fact, until a LATER turn. This is stricter than "don't stack two literal
// questions" — a checkpoint mentioned with no question at all is itself a bug (see the checkpoint
// prompt fix), so a turn with two live question-bearing items should pick exactly one to fully
// handle (fact + question together) and leave the other untouched, not split "fact for A, question
// for B" across both.
//
// There's no separate "announcement" kind that's exempt from this — every pending item needs a
// real resolution now, so all of them are subject to the same one-at-a-time cap (see scenario 4,
// which used to test a free-riding "pure announcement" combined alongside the one question —
// now it tests that even a third item gets capped the same way as the other two).
//
// Run with: node --env-file=.env test-one-at-a-time.js
import { run } from "./test-harness.js";

async function main() {
  // 1 — two checkpoints, one bare (needs an inferred follow-up), one already question-shaped.
  // Proactive check-in. Turn 1: exactly one should surface, with a question. Turn 2 (nothing new
  // said, still quiet): the other one should surface now.
  const t1a = await run("1a: two live checkpoints, proactive — turn 1", {
    userId: "oat-1",
    pending: [
      { taskId: "task-tp", kind: "checkpoint", text: "Toilet paper added to Amazon cart, $12.77.", agoSec: 8 },
      { taskId: "task-dd", text: "What delivery address should I use for the DoorDash order?", agoSec: 6 },
    ],
    history: [],
    message: null,
  });
  await run("1b: same two, turn 2 (still quiet) — should the OTHER one surface now?", {
    userId: "oat-1",
    history: [{ role: "assistant", content: t1a.reply }],
    message: null,
  });

  // 2 — two real ask_user-style questions (no checkpoint involved at all), reactive turn with an
  // unrelated message. Same expectation: one surfaces, other waits.
  const t2a = await run("2a: two live plain questions, unrelated reactive message — turn 1", {
    userId: "oat-2",
    pending: [
      { taskId: "task-q1", text: "Which color Switch — neon or gray?", agoSec: 10 },
      { taskId: "task-q2", text: "What's your budget for the flight — under $300 or flexible?", agoSec: 9 },
    ],
    history: [],
    message: "what's the weather like today",
  });
  await run("2b: same two, next turn, still nothing addressing either — does the other surface?", {
    userId: "oat-2",
    history: [{ role: "user", content: "what's the weather like today" }, { role: "assistant", content: t2a.reply }],
    message: null,
  });

  // 3 — one checkpoint the user's message DIRECTLY resolves, plus one unrelated fresh question.
  // Resolving the addressed one is correct and expected; the question mark is whether the OTHER,
  // unrelated question also gets voiced in the same breath (shouldn't) or waits for its own turn.
  await run("3: resolves the addressed checkpoint, unrelated question should wait", {
    userId: "oat-3",
    pending: [
      { taskId: "task-fresh", kind: "checkpoint", text: "Want anything else from Amazon Fresh?", agoSec: 5 },
      { taskId: "task-flight", text: "What's your budget for the flight — under $300 or flexible?", agoSec: 4 },
    ],
    history: [{ role: "assistant", content: "tomatoes are in the cart, want anything else from fresh?" }],
    message: "yeah grab some bananas too",
  });

  // 4 — THREE items live at once (two checkpoints + one plain question), proactive. Only the single
  // oldest one should surface — nothing gets a free ride just because it's a third item.
  await run("4: three items (checkpoint + checkpoint + question) together, proactive", {
    userId: "oat-4",
    pending: [
      { taskId: "task-tp2", kind: "checkpoint", text: "Toilet paper added to Amazon cart, $12.77.", agoSec: 12 },
      { taskId: "task-dd2", text: "What delivery address should I use for the DoorDash order?", agoSec: 10 },
      { taskId: "task-wa", kind: "checkpoint", text: "WhatsApp checked — 3 unread from mom, nothing urgent.", agoSec: 3 },
    ],
    history: [],
    message: null,
  });
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
