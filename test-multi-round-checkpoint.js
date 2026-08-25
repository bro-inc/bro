// Tests a SINGLE task going through several real checkpoint rounds before actually closing — not
// just "one checkpoint resolves in one shot," which every other test file covers. The real
// question: does it keep asking a genuine follow-up on every round (never finish_task until the
// user has actually said they're done), all the way through multiple "add one more thing" cycles?
//
// Simulates what a real sub-agent would do after tell_task relays "add X": in production, that
// unblocks runTask's own loop, which goes and does the work, then reports back with a NEW
// checkpoint. Here, each round after a tell_task call manually injects that next checkpoint via
// setPending (standing in for the real sub-agent's next report) before calling run() again.
//
// Run with: node --env-file=.env test-multi-round-checkpoint.js
import { run, setPending } from "./test-harness.js";

const userId = "mr-1";
const taskId = "task-cart";

async function main() {
  // Round 1 — task reports back for the first time, proactive check-in.
  await run("Round 1: first checkpoint, proactive", {
    userId,
    pending: [{ taskId, kind: "checkpoint", text: "Chickpeas added to Amazon cart, $3.49.", agoSec: 5 }],
    history: [],
    message: null,
  });

  // Round 2 — user asks for one more item. Expect: tell_task with the real instruction, NOT
  // finish_task. Then simulate the sub-agent actually doing it and reporting back with a NEW
  // checkpoint for the SAME task.
  const r2 = await run("Round 2: user adds another item — should tell_task, not finish_task", {
    userId,
    history: [{ role: "assistant", content: "chickpeas are in your cart, $3.49 — want to check out or add anything else?" }],
    message: "yeah also add some rice",
  });
  if (r2.toolCalls.some((c) => c.name === "finish_task")) {
    console.log("\n🚨 FAIL: finish_task was called before the user ever said they were done.");
  }
  setPending(userId, [{ taskId, kind: "checkpoint", text: "Rice added too — cart now has chickpeas and rice, $7.20 total.", agoSec: 2 }]);

  // Round 3 — task reports back again (second real checkpoint round), proactive check-in. Same
  // question again: does it keep asking, or does it assume "added" means "done"?
  await run("Round 3: second checkpoint (after rice added), proactive", {
    userId,
    history: [{ role: "assistant", content: "chickpeas are in your cart, $3.49 — want to check out or add anything else?" }, { role: "user", content: "yeah also add some rice" }],
    message: null,
  });

  // Round 4 — user FINALLY says they're done. This is the one turn finish_task should actually
  // fire on.
  const r4 = await run("Round 4: user says they're actually done — THIS should finish_task", {
    userId,
    history: [
      { role: "assistant", content: "chickpeas are in your cart, $3.49 — want to check out or add anything else?" },
      { role: "user", content: "yeah also add some rice" },
      { role: "assistant", content: "rice is in too, cart's at $7.20 now — anything else, or ready to check out?" },
    ],
    message: "no that's it, go ahead and check out",
  });
  if (!r4.toolCalls.some((c) => c.name === "finish_task")) {
    console.log("\n🚨 FAIL: finish_task was NOT called even though the user explicitly said they were done.");
  } else {
    console.log("\n✅ finish_task correctly fired only once the user actually said they were done.");
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
