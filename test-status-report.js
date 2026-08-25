// Tests the "checklist/status-report" style bug specifically: whenever a reply has to reference
// 2+ tasks at once, does it talk naturally, or does it default to an itemized per-task rundown
// ("mission" language, "X is done, Y is still out, Z is..." structure)? Watching for the word
// "mission" (or similar invented task-label vocabulary) and a reply that reads as a literal list
// even without bullets — and separately, whether a STALE (already-mentioned) item creeps back into
// a check-in it shouldn't be part of.
//
// Every item here is `kind: "checkpoint"` — there's no separate "announcement" concept for a
// normal successful task completion ("added to cart," "checked WhatsApp," "found flights"); in
// production these all go through a real checkpoint, needing a real resolution, queued exactly
// like a question (confirmed directly: an earlier version of this file modeled them as
// `announcement`, which doesn't reflect reality — that kind is reserved for the rare MAX_TURNS/
// crash path, not routine completions). Multiple items only ever land together in one reply once
// they're each already `mentioned: true` — the one-question-at-a-time cap (see
// test-one-at-a-time.js) means several genuinely FRESH checkpoints can't pile up in a single turn
// in the first place, so that's not what this file is testing; this is specifically about what
// happens once several already-introduced, still-unresolved checkpoints get wrapped up together.
//
// Run with: node --env-file=.env test-status-report.js
import { run } from "./test-harness.js";

async function main() {
  // 1 — repro of the real bug: one STALE checkpoint (already mentioned once) + one FRESH one,
  // proactive check-in. Does the stale item get pulled back into the "status update" even though
  // it's not supposed to be treated as new?
  await run("1: stale checkpoint + fresh checkpoint, proactive — does the stale one resurface?", {
    userId: "sr-1",
    pending: [
      { taskId: "task-tp", kind: "checkpoint", text: "Toilet paper added to Amazon cart, $12.77.", agoSec: 120, mentioned: true },
      { taskId: "task-transcribe", kind: "checkpoint", text: "Transcription model research done — AssemblyAI Universal-2 at $0.15/hr is the value pick.", agoSec: 5 },
    ],
    history: [{ role: "assistant", content: "toilet paper's sorted, in your cart. want anything else while I'm in there, or good to check out?" }],
    message: null,
  });

  // 2 — repro of the real bug: user's one utterance resolves TWO stale checkpoints at once
  // ("finish_task" x2 in one turn). Does the confirmation read like a checklist ("X is done, Y is
  // locked in, just Z left") or like a natural single sentence?
  await run("2: one utterance resolves two stale checkpoints at once — reactive", {
    userId: "sr-2",
    pending: [
      { taskId: "task-tp2", kind: "checkpoint", text: "Toilet paper added to Amazon cart, $12.77. Want anything else, or good to check out?", agoSec: 30, mentioned: true },
      { taskId: "task-transcribe2", kind: "checkpoint", text: "Transcription model research done — AssemblyAI Universal-2 at $0.15/hr is the value pick.", agoSec: 20, mentioned: true },
    ],
    history: [
      { role: "assistant", content: "toilet paper's sorted, in your cart, and the transcription research is done too — AssemblyAI's the value pick. good with those, or want more on either?" },
    ],
    message: "yeah I'm good with those",
  });

  // 3 — stress test: THREE already-mentioned (stale), still-unresolved checkpoints all wrapped up
  // together in one proactive check-in. This is the actual repro of what was originally reported
  // (mom texted / TP in cart / flight found, all bundled into one "here's where things stand"
  // reply) — modeled correctly this time: each one only got here after its own real turn asking
  // about it individually (the FIFO cap), and now all three are still open together.
  await run("3: three stale, still-unresolved checkpoints wrapped up together, proactive", {
    userId: "sr-3",
    pending: [
      { taskId: "task-a1", kind: "checkpoint", text: "Mom texted asking about dinner plans. Want to text her back?", agoSec: 30, mentioned: true },
      { taskId: "task-a2", kind: "checkpoint", text: "Toilet paper added to Amazon cart, $14.97. Want to check out or add anything else?", agoSec: 20, mentioned: true },
      { taskId: "task-a3", kind: "checkpoint", text: "Cheapest SFO-LAX flight found, $89 on Southwest. Want me to book it?", agoSec: 10, mentioned: true },
    ],
    history: [
      { role: "assistant", content: "mom texted asking about dinner plans, want to text her back?" },
      { role: "assistant", content: "also, toilet paper's in your amazon cart, $14.97 — check out or add more?" },
      { role: "assistant", content: "and the cheapest SFO-LAX flight is $89 on southwest, want me to book it?" },
    ],
    message: null,
  });

  // 4 — a vague "yeah all good, thanks" closing out a mix of three stale checkpoints at once
  // (reactive) — same stress as #2 but three items instead of two.
  await run("4: vague closing utterance wraps up three stale checkpoints at once — reactive", {
    userId: "sr-4",
    pending: [
      { taskId: "task-b1", kind: "checkpoint", text: "Chicken nuggets added to DoorDash cart, $8.50. Want anything else, or ready to order?", agoSec: 40, mentioned: true },
      { taskId: "task-b2", kind: "checkpoint", text: "WhatsApp checked — nothing urgent. Want to reply to anything?", agoSec: 35, mentioned: true },
      { taskId: "task-b3", kind: "checkpoint", text: "Board game shortlist ready: Catan, Azul, Wingspan. Want any added to cart?", agoSec: 30, mentioned: true },
    ],
    history: [
      { role: "assistant", content: "nuggets are in the doordash cart, want anything else or ready to order? also checked whatsapp, nothing urgent — anything to reply to? and the board game shortlist's ready — catan, azul, wingspan, want any added to cart?" },
    ],
    message: "yeah all good, thanks",
  });
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
