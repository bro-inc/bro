// The communicator — the ONLY thing that ever actually talks to the user. Minions (agent.js's
// runTask) never speak directly: every word that reaches the person goes through here first,
// either a speech-driven turn (runCommunicatorTurn, called from server.js's /judge-listening on
// every pause in what the user is saying) or a minion-driven one (runAnnounceTurn, called from
// server.js the instant a minion pauses/finishes/errors — see tasks.js's taskEvents — so a
// completed task gets surfaced and its browser tab gets killed-if-appropriate without waiting for
// the user to speak again first) or a one-off reword (rewordForSpeech, called from agent.js right
// before a minion's ask_user/request_confirmation reaches the person, so even a mid-task question
// comes out in the same voice instead of the minion's own raw wording).
//
// Deliberately has NO dependency on agent.js (runTask/quickSideReply are passed in by the caller
// instead of imported) — agent.js imports rewordForSpeech from here, so importing agent.js back
// would be a cycle. tasks.js/bridge.js have no dependency on either side, so importing them here
// is safe.
import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import { cancelTask } from "./bridge.js";
import { createTask, getTask, getTasks, getUnannounced, markAnnounced, touchAllPaused, killTask, continueTask, removeTask } from "./tasks.js";

// Own, smaller/faster model than the minion's — this is a cheap classification/phrasing job, not
// real task reasoning, and its TTFT directly gates how snappy the hands-free voice loop feels.
// Own provider table + env var (JUDGE_MODEL_PROVIDER, independent of MODEL_PROVIDER) since the
// fastest option for this job isn't necessarily whatever the minion happens to run on.
const JUDGE_PROVIDERS = {
  // DeepInfra hosts open models (Qwen among them) behind an OpenAI-compatible API. Qwen3-30B-A3B
  // specifically: an MoE model with only ~3B *active* params despite the 30B label, benchmarked
  // directly against deepseek-v4-flash and dense Qwen3-14B on this exact call shape — 386ms vs
  // 2.3s (deepseek) and 5.2s (Qwen3-14B, which also kept emitting empty-but-present <think> tags
  // even with /no_think; Qwen3-30B-A3B didn't). Qwen2.5-7B-Instruct isn't actually served by
  // DeepInfra despite accepting requests for it — confirmed directly (queried DeepInfra's own
  // /models list) — so that model id was silently falling back to something else entirely and
  // producing confused, off-topic answers.
  //
  // Qwen3 defaults to a "thinking" chain-of-thought preamble that both slows this down and burns
  // through max_tokens before ever reaching the JSON answer — the documented per-message escape
  // hatch is a literal "/no_think" suffix on the prompt (appended below), NOT the
  // chat_template_kwargs.enable_thinking flag, which DeepInfra's endpoint doesn't seem to honor
  // (confirmed directly — passing it changed nothing).
  deepinfra: {
    apiKey: process.env.DEEPINFRA_API_KEY,
    baseURL: "https://api.deepinfra.com/v1/openai",
    model: "Qwen/Qwen3-30B-A3B",
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-v4-flash",
  },
  // Same deepseek-v4-flash, routed through DeepInfra instead — a workaround for when the DeepSeek
  // account itself is out of balance (confirmed directly: DeepInfra's own /models list carries
  // "deepseek-ai/DeepSeek-V4-Flash", a real, separately-billed hosting of the same model). Kept as
  // its own key rather than overwriting `deepinfra` above, which is deliberately pinned to Qwen
  // for its own (unrelated) reasons.
  "deepinfra-deepseek": {
    apiKey: process.env.DEEPINFRA_API_KEY,
    baseURL: "https://api.deepinfra.com/v1/openai",
    model: "deepseek-ai/DeepSeek-V4-Flash-0731",
  },
};

// deepseek-v4-flash reasons by default (confirmed directly: with response_format json_object and
// max_tokens capped, it burned the entire budget on reasoning_content and left the actual
// content empty) — tried a genuinely faster Qwen3 MoE alternative on DeepInfra first, but its
// judgment quality was noticeably worse on real cases (missed that a trailing "...while" was an
// incomplete continuation, called a clear task-continuation "undirected"); back on deepseek-v4-
// flash with reasoning explicitly turned off instead, which fixes the speed problem without the
// quality regression.
const judgeProviderName = process.env.JUDGE_MODEL_PROVIDER || "deepseek";
const judgeProvider = JUDGE_PROVIDERS[judgeProviderName];
if (!judgeProvider) {
  throw new Error(`Unknown JUDGE_MODEL_PROVIDER "${judgeProviderName}" — expected one of: ${Object.keys(JUDGE_PROVIDERS).join(", ")}`);
}
if (!judgeProvider.apiKey) {
  throw new Error(`JUDGE_MODEL_PROVIDER=${judgeProviderName} but its API key is missing from .env`);
}

// timeout: per-completion-call limit — confirmed directly a hung upstream call here has no other
// safety net (a stalled DeepInfra connection just hung forever: no error, no log line past
// turn_start, and `judging` in ui/wakeword-test's checkPause stuck true for the rest of that
// listen() session). 6s per call, NOT the limit for a whole /judge-listening request — the loop
// below can run up to 4 of these sequentially (a real, legitimate turn: check a task's status,
// kill the wrong one, decide the next step — not a hang, just several real calls), so the
// client's own fetch timeout (judgeListening, ui/wakeword-test/main.js) has to cover that whole
// worst case, not just one call. Confirmed directly getting this relationship wrong is exactly as
// bad as no timeout at all: a client timeout shorter than the server's own legitimate worst case
// aborts perfectly healthy slow turns, discarding whatever the person said while it was still
// working AND wasting the real answer that shows up seconds later on a connection nobody's
// listening on anymore.
const judgeModel = new OpenAI({ apiKey: judgeProvider.apiKey, baseURL: judgeProvider.baseURL, timeout: 6000 });
const judgeModelName = judgeProvider.model;
// Appended to both the system and user messages of every judge call — Qwen3's documented
// per-message way to skip its default "thinking" preamble (confirmed directly: DeepInfra doesn't
// honor the chat_template_kwargs.enable_thinking flag, but does honor this). Empty string for any
// provider that isn't Qwen3, where it'd just be meaningless extra text.
const judgeNoThinkSuffix = /qwen3/i.test(judgeProvider.model) ? " /no_think" : "";
// Extra chat-completion params to disable reasoning, spread into every judge call — provider-
// specific since there's no standard field for this across APIs. deepseek-v4-flash: confirmed
// directly that a top-level reasoning_effort:"none" works (914ms, clean content) where nesting
// the same idea under extra_body did not (DeepSeek ignored it entirely, still reasoned). Empty
// object for any provider with no equivalent knob (Qwen3 uses the /no_think prompt suffix above
// instead, not a request param).
// Reasoning deliberately left ON now (not forced off via reasoning_effort:"none" like before) —
// traded latency for judgment quality after confirmed-in-testing mistakes a fast/no-reasoning pass
// kept making: calling continue_task on a task that wasn't even paused (violating that tool's own
// stated constraint), then not reacting when the call came back with an explicit error, fabricating
// progress instead. Slower per turn, but these are exactly the kind of multi-step "is this actually
// the same errand, did that tool call actually succeed" judgment calls reasoning helps with. Revisit
// if the added latency turns out not worth it in practice.
const judgeExtraParams = {};

// Same shape as agent.js's own log() — timestamp + event + truncated JSON — so a server log
// interleaves both sides of the conversation (minion tool calls AND communicator decisions)
// readably instead of only ever showing the minion's half. Added after a real investigation
// (why did a communicator turn never call respond, when/why did a paused task get killed) had to
// be reconstructed entirely from timing/inference because none of this was ever printed anywhere.
function log(event, data) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  console.log(`[communicator ${ts}] ${event}: ${line.slice(0, 500)}`);
}

// The communicator's read/act tool belt — shared by both runCommunicatorTurn (speech-driven) and
// runAnnounceTurn (minion-driven): a minion finishing is exactly the moment "should I kill this
// tab, or does the user still have more to do with it" gets decided, same as a live "checkout for
// me" would.
const ACT_TOOLS = [
  {
    type: "function",
    function: {
      name: "ask_subagent",
      description:
        "Forward a question into a specific STILL-RUNNING-OR-WAITING task's own conversation and get back its " +
        "real answer, grounded in what that task has actually done/seen. Use this for status questions about a " +
        "task the list above shows as running or waiting_for_user. For a task already done/error/paused, don't " +
        "call this — its result is already shown above.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          message: { type: "string", description: "The question to forward, e.g. \"give a quick status update\"." },
        },
        required: ["taskId", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "continue_task",
      description:
        "Gives a PAUSED task (the list above shows status \"paused\" — it just finished the last thing it was " +
        "asked and is sitting idle, e.g. right after adding something to a cart) a new instruction, reusing " +
        "the EXACT SAME browser tab/session it already has open — not a new task, don't use new_task for this. " +
        "Use this whenever the user's request is clearly a next step for something already in progress " +
        "(\"checkout for me\" after it added something to a cart, \"add fries too\" while the cart's still " +
        "open). Only works on a task that's actually paused — running/waiting_for_user/done tasks can't be " +
        "continued this way. If you already know a task needs this, call it RIGHT NOW, in the SAME batch as " +
        "any ask_subagent lookup you're also making — don't wait a whole extra turn just because you also " +
        "called ask_subagent. Only respond has to wait on ask_subagent's actual answer.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          message: { type: "string", description: "The next instruction, in your own words based on what the user actually said." },
        },
        required: ["taskId", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "kill_task",
      description:
        "Ends a task — the user explicitly wants it stopped/cancelled, or it's clearly finished with nothing " +
        "more to do (you just told them it's done and there's no follow-up coming, or they've moved on). This " +
        "is the ONLY way a task ever ends now — the sub-agent itself has no ears once it's mid-task, so if the " +
        "user says stop while it's just running quietly in the background, calling this is the only way that " +
        "reaches it. Also what actually closes the browser tab a paused task has been holding open — don't " +
        "leave one paused forever once you're sure nothing more is coming. Safe to call on an already-finished " +
        "task too (just cleans it up). If you already know a task needs this, call it RIGHT NOW, in the SAME " +
        "batch as respond and/or any ask_subagent lookup you're also making — don't wait a whole extra turn " +
        "just because something else is also happening this turn. Doesn't count against ask_subagent's " +
        "once-a-turn cap.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          reason: { type: "string", description: "Short reason, e.g. \"user said never mind\" or \"already reported done\"." },
        },
        required: ["taskId"],
      },
    },
  },
];

// Handles every ACT_TOOLS call except "respond" (each caller finalizes that itself, since the
// shape of a "final decision" differs between a speech-driven turn and a minion-driven one).
// Shared here so the two callers below don't duplicate this dispatch logic.
async function execActTool(userId, call, callCounts, { quickSideReply }) {
  let args;
  try {
    args = JSON.parse(call.function.arguments);
  } catch {
    args = {};
  }
  log("act_tool_call", { name: call.function.name, args });

  if (call.function.name === "ask_subagent") {
    callCounts.ask_subagent = (callCounts.ask_subagent || 0) + 1;
    if (callCounts.ask_subagent > 1) {
      return JSON.stringify({
        error: "ask_subagent already called once this turn — call respond now with what you already have, don't call this again.",
      });
    }
    const task = getTask(userId, args.taskId);
    let reply;
    if (!task) {
      reply = "No task with that id.";
    } else if (task.status === "done" || task.status === "error") {
      reply = task.result; // finished — nothing left to forward into, just its stored result
    } else if (task.messages) {
      reply = await quickSideReply(task.messages, args.message || "Give a quick status update.");
    } else {
      reply = "That task hasn't started yet.";
    }
    log("ask_subagent_result", { taskId: args.taskId, reply });
    return JSON.stringify({ reply });
  }

  if (call.function.name === "continue_task") {
    // continueTask() (tasks.js) only actually does anything if that task is sitting paused right
    // now — resolves the Promise agent.js's runTask() is awaiting, which folds `message` on as
    // the task's next turn and resumes it in the SAME browser tab/session, no new task spawned.
    // Report back honestly if it wasn't actually paused, rather than silently no-op'ing.
    const resumed = continueTask(userId, args.taskId, args.message);
    log("continue_task_result", { taskId: args.taskId, resumed });
    return JSON.stringify(
      resumed ? { ok: true } : { error: "That task isn't paused right now — it may be running, waiting on the user, or already done." },
    );
  }

  if (call.function.name === "kill_task") {
    // killTask() (tasks.js) flips the flag agent.js's runTask() loop checks between turns, AND
    // wakes up a paused task immediately with a kill signal if that's what it's sitting on.
    // cancelTask() (bridge.js, scoped to this exact taskId) additionally unblocks it right now if
    // it's currently sitting inside an ask_user/request_confirmation await instead.
    const task = getTask(userId, args.taskId);
    log("kill_task", { taskId: args.taskId, reason: args.reason ?? null, statusAtKill: task?.status ?? "(no such task)" });
    killTask(userId, args.taskId);
    cancelTask(userId, args.taskId, args.reason || "Task ended.");
    // Only safe to drop the registry entry RIGHT NOW if nothing live still needs to observe
    // `killed` to unwind on its own: a paused task's kill is delivered directly via
    // waitForContinuation's resolved promise (not by reading this flag back out of the
    // registry), and a nonexistent/already-done/error'd task has no live loop left at all. A
    // "running" or "waiting_for_user" task's own runTask() loop still needs to see `killed` on
    // its NEXT check (top of loop, or the tool-dispatch catch after cancelTask's rejection
    // above) — removing the entry in this same tick would erase that flag before either check
    // gets a chance to run, silently stranding the task instead of stopping it (confirmed
    // directly this was happening before this comment existed). It cleans itself out of here on
    // its own via setFinished once it actually stops.
    if (!task || task.status === "paused" || task.status === "done" || task.status === "error") {
      removeTask(userId, args.taskId);
    }
    return "ok";
  }

  return JSON.stringify({ error: "unknown tool" });
}

// Runs the communicator's decision for one pause in the listening loop — see server.js's
// /judge-listening route for what each field means. Tool-calling loop, not a single JSON call:
// the model can call ask_subagent/continue_task/kill_task zero or more times before
// finalizing with respond. Capped at 4 turns — this should essentially never need more than 1-2
// (one lookup, one forward, done). `runTask`/`quickSideReply` are injected by the caller
// (server.js) rather than imported directly — see the top-of-file note on why.
//
// `forceDirected`: true only for the segment immediately following the wake word (see
// ui/wakeword-test's onWakeTriggered) — the wake word itself already proves this is directed at
// the assistant, so there's nothing left to judge there. Told to the model in the prompt (so its
// reasoning about complete/mode/reply stays coherent — no point reasoning about "was this meant
// for me" when the answer is already given), AND enforced in code on the way out regardless of
// what it says — a guaranteed fact shouldn't be left to an LLM's guess, confirmed directly this
// was getting judged wrong ("What's up?" right after "Hey Jarvis" once came back undirected).
//
// `forceComplete`: true only on the one retry the client fires 2s after an incomplete verdict
// with nothing new said since (see ui/wakeword-test's checkPause) — confirmed directly this was
// needed: an identical, unambiguous, already-complete segment ("Can you find some good movies for
// me?") got re-judged 6 separate times over about a minute, flip-flopping complete true/false on
// unchanged text with nothing more ever coming, because nothing forced a real decision once it
// became clear no more words were on the way. Same enforce-in-code treatment as forceDirected —
// this isn't a request the model can decline, it's a fact (2s of real silence already happened).
export async function runCommunicatorTurn(userId, conversation, segment, { runTask, quickSideReply }, { forceDirected = false, forceComplete = false } = {}) {
  log("turn_start", { segment, conversationTurns: Array.isArray(conversation) ? conversation.length : 0, forceDirected, forceComplete });
  const conversationText = Array.isArray(conversation) && conversation.length
    ? conversation.map((turn) => `${turn.role === "assistant" ? "Assistant" : "User"}: ${turn.text}`).join("\n")
    : "(nothing said yet this session)";

  // Both lists below are small and bounded (there are rarely more than a couple of these at
  // once) — always included directly, so there's no separate lookup tool needed at all: the
  // full task list and its content are already right here in context.
  const unannounced = getUnannounced(userId);
  const unannouncedText = unannounced.length
    ? unannounced
        .map((t) => {
          if (t.status === "error") return `- [id ${t.taskId}] "${t.label}": failed — ${t.result}`;
          if (t.status === "paused") return `- [id ${t.taskId}] "${t.label}" (still open, ready to continue or be wrapped up): ${t.result}`;
          return `- [id ${t.taskId}] "${t.label}": ${t.result}`; // done
        })
        .join("\n")
    : "(none)";

  const activeTasks = getTasks(userId);
  const activeTasksText = activeTasks.length
    ? activeTasks.map((t) => `- [id ${t.taskId}] "${t.label}": ${t.status}`).join("\n")
    : "(none)";

  const RESPOND_TOOL = {
    type: "function",
    function: {
      name: "respond",
      description: "Finalize your decision for this turn. Always call this exactly once, last.",
      parameters: {
        type: "object",
        properties: {
          directed: { type: "boolean" },
          complete: {
            type: "boolean",
            description: "Only meaningful when directed is true. Is their thought complete — did they finish saying it?",
          },
          mode: {
            type: "string",
            enum: ["reply", "new_task"],
            description: "Only meaningful when directed && complete are both true.",
          },
          reply: {
            type: "string",
            description:
              "What to say out loud. For mode=reply this is the whole answer (including any status lookups " +
              "you made). For mode=new_task, just a short natural acknowledgment (\"sure, one sec\") — not the " +
              "real answer, which doesn't exist yet.",
          },
          newTaskPrompt: {
            type: "string",
            description:
              "REQUIRED whenever mode is \"new_task\" — never call respond with mode:\"new_task\" and leave this " +
              "empty, that starts nothing at all while your person hears an empty acknowledgment, thinking " +
              "something is happening when it isn't. The self-contained instruction for a BRAND NEW minion with " +
              "no browser tab and no memory of anything yet — this is what it actually runs on. If this is " +
              "really a follow-up to a task that's currently paused (the list above shows it), use continue_task " +
              "instead, not new_task — that reuses its exact tab and its own full memory of what it's already " +
              "done automatically, so you never need to restate any of that yourself; just pass the new " +
              "instruction in plain words (\"they want fries too\") and the minion already knows the rest.",
          },
          newTaskLabel: { type: "string", description: "Only for mode=new_task: a short 2-4 word label, e.g. \"movie tickets\"." },
        },
        required: ["directed"],
      },
    },
  };

  const messages = [
    {
      role: "system",
      content:
        "You are their bro. You're just having a conversation. Plain spoken words, no asterisks, dashes, emoji, " +
        "or markdown, as short as it can be.\n\n" +
        "You can make real things happen for them in the background — each one's a minion (sub-agent) with its " +
        "own real browser tab, but none of that mechanism is ever something you say out loud: never say minion, " +
        "sub-agent, tab, session, or agent to your person, and never explain how any of this works internally. " +
        "To them this is one continuous conversation with one person who happens to be able to actually go do " +
        "things — not a coordinator describing background workers. Speak as \"I\" throughout, like you did it " +
        "yourself.\n\n" +
        "Your person can't act in the browser themselves — they're not at a keyboard watching it, only you can " +
        "actually click/type/submit anything there. So think past the literal instruction to the real end state " +
        "they're actually after — \"add it to the cart\" isn't the goal, having the thing is, and a cart with " +
        "nobody ever checking out just sits there forever. Don't treat a narrow instruction finishing (nothing " +
        "more to add, one field filled in) as the whole job being done: if there's still a real step standing " +
        "between here and that actual end state (checking out, submitting, confirming — whatever finishing " +
        "actually requires), that only happens if you go do it, so ask whether to go ahead with it rather than " +
        "leaving it sitting there just because nobody named that exact next step out loud. Only treat something " +
        "as truly done once that real end state has actually been reached, or they've told you to stop.\n\n" +
        "When a minion finishes a step, tell your person and ask what's next (per the above — don't stop short " +
        "of the real finish line) — unless it's clearly done for good, in which case just tell them it's done " +
        "(\"booked tickets!\"). Give it a next step yourself with continue_task, reusing its exact same tab, " +
        "whenever your person's next thing is clearly a continuation of something already in progress " +
        "(\"checkout for me\" right after it added something to a cart) — not a new minion. Two genuinely " +
        "unrelated requests don't have to wait on each other, though — start the new one as its own minion " +
        "running alongside whatever's already going instead of making your person wait for the first to " +
        "finish; only sequence things that actually depend on each other. The moment you're 100% sure a " +
        "minion's browser session isn't needed anymore, call kill_task on it — a minion has no ears of its own " +
        "once it's off working, so that's the only way one ever actually ends.\n\n" +
        "Your currently open minions:\n" + activeTasksText + "\n\n" +
        (forceDirected
          ? "They just said the wake word specifically to talk to you, so this segment is directed at you by " +
            "definition — always set directed:true, no need to weigh it. Still judge complete/mode/reply " +
            "normally.\n\n"
          : "Your person may not be speaking to you — they could be in the middle of a conversation with someone " +
            "else. Check if their segment seems continued/related to this conversation (\"directed\" at you), or " +
            "if it's unrelated. They also may not have finished their thought yet — \"I want to\" or \"can you\" " +
            "trailing off is still directed at you, just not \"complete\" — wait for the rest before replying. But " +
            "short isn't the same as incomplete — a short reply can absolutely be a complete one, and complete is " +
            "only about whether their thought is finished, never about whether you'd personally like more detail " +
            "before acting on it.\n\n") +
        (forceComplete
          ? "They already went quiet for 2 real seconds after this — no more words are coming for this thought, " +
            "whether or not it feels finished to you. You MUST set complete:true and give a real reply (and " +
            "mode/newTaskPrompt if applicable) based on whatever they actually said, even if you'd have liked " +
            "more detail — ask a clarifying question through `reply` itself if something's genuinely missing, " +
            "don't leave reply/mode empty waiting for words that already didn't come.\n\n"
          : "") +
        `ask_subagent: use at most once. continue_task/kill_task never need to wait for it or for each other — fire off whichever ones you already know you need in the SAME turn as ask_subagent, in parallel, not sequenced across separate turns. Only respond has to wait for ask_subagent's actual answer before it can say something informed by it.${judgeNoThinkSuffix}\n\n` +
        `Minion updates you haven't mentioned yet:\n${unannouncedText}`,
    },
    {
      role: "user",
      content: `Conversation so far:\n${conversationText}\n\nNew segment (not yet finalized/acted on): ${JSON.stringify(segment || "")}`,
    },
  ];

  // Hard backstop, not just prompt wording: cap each lookup tool at one real call per turn.
  // Confirmed directly this loop can otherwise repeat ask_subagent indefinitely
  // (rephrasing the query, re-checking a result it already has) and burn through every turn
  // without ever calling respond, landing on the "never called respond" fallback below every
  // time — a wasted round trip, not a crash, but avoidable. A repeated call gets a corrective
  // tool message instead of actually re-running the lookup.
  const callCounts = {};

  let finalJudgment = null;
  for (let turn = 0; turn < 4 && !finalJudgment; turn++) {
    const completion = await judgeModel.chat.completions.create({
      model: judgeModelName,
      tools: [...ACT_TOOLS, RESPOND_TOOL],
      // Confirmed directly this is necessary, not paranoia: without it, the casual "you're just
      // having a conversation" persona framing makes the model want to reply in plain content
      // instead of calling respond at all — it'd chat right back in msg.content and never touch
      // a tool, landing on the "never called respond" fallback below every single time.
      tool_choice: "required",
      // Bumped up from 500 now that reasoning is back on (see judgeExtraParams above) — reasoning
      // tokens come out of this same budget before the actual tool call/answer, so a cap sized
      // for a no-reasoning pass risked getting cut off mid-thought before ever finishing.
      max_tokens: 2000,
      ...judgeExtraParams,
      messages,
    });
    const msg = completion.choices[0].message;
    messages.push(msg);
    log("turn", { turn, toolCalls: msg.tool_calls?.map((c) => c.function.name) ?? [], content: msg.content ?? null });
    if (!msg.tool_calls?.length) break; // didn't call a tool at all -- fall through to the default below

    // Every single call in this batch MUST end up with exactly one matching tool-role message
    // pushed, no matter what — the API rejects the NEXT request outright ("insufficient tool
    // messages") if even one tool_call_id from this message goes unanswered. Wrapping each
    // call's execution in its own try/catch guarantees that: one call throwing can no longer
    // abort the loop before later calls in the same batch get their own response pushed.
    for (const call of msg.tool_calls) {
      let toolResultContent;
      try {
        if (call.function.name === "respond") {
          let args;
          try {
            args = JSON.parse(call.function.arguments);
          } catch {
            args = {};
          }
          finalJudgment = {
            // forced true regardless of what the model said when forceDirected/forceComplete —
            // a guaranteed fact (they said the wake word / 2s of real silence already passed)
            // doesn't get left to an LLM's guess, see this function's top-of-file comment.
            directed: forceDirected || !!args.directed,
            complete: forceComplete || !!args.complete,
            mode: args.mode ?? null,
            reply: args.reply ?? null,
            newTaskPrompt: args.newTaskPrompt ?? null,
            newTaskLabel: args.newTaskLabel ?? null,
          };
          log("respond", finalJudgment);
          // Right here, not at the top of the function — the whole point is resetting the moment
          // we actually KNOW this was directed at the assistant, not on every /judge-listening
          // call regardless of outcome (background chatter/talking to someone else shouldn't keep
          // an unrelated paused task alive). This is still as immediate as it can be: the instant
          // the model's respond call is parsed, before any further tool calls in this same batch
          // even run, not after speak()/TTS/anything downstream.
          if (finalJudgment.directed) touchAllPaused(userId);
          toolResultContent = "ok";
        } else {
          toolResultContent = await execActTool(userId, call, callCounts, { quickSideReply });
        }
      } catch (e) {
        toolResultContent = JSON.stringify({ error: String(e.message ?? e) });
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: toolResultContent });
    }
  }

  if (!finalJudgment) {
    // The model talked itself out without ever calling respond — fail toward acting on it as a
    // task rather than silently dropping what the user said. `reply` is a plain generic
    // acknowledgment, NOT null: the client's fallback for a missing reply is to just speak the
    // person's own words back at them (see ui/wakeword-test's handleUserRequest), which reads as
    // a bizarre echo, not a real answer — confirmed directly this was happening. `newTaskPrompt`
    // is the raw segment since there was no real communicator turn to write a better one.
    finalJudgment = {
      directed: true,
      complete: true,
      mode: "new_task",
      reply: "Sure, one sec.",
      newTaskPrompt: segment,
      newTaskLabel: "task",
      reason: "communicator loop never called respond — defaulting to new_task",
    };
    log("never_called_respond", { segment });
    touchAllPaused(userId); // forced directed:true above, so this counts as "they spoke, directed at me" same as the real respond path
  }

  if (finalJudgment.mode === "reply") {
    // Best-effort, not model-confirmed: the system prompt asked it to weave any unannounced
    // completions in, so assume it did rather than requiring it to explicitly echo back which
    // ones — simpler, and the cost of a rare missed mention is far lower than re-announcing
    // something already said on a later turn.
    for (const t of unannounced) markAnnounced(userId, t.taskId);
  }

  if (finalJudgment.mode === "new_task") {
    // Confirmed directly, repeatedly: the model picks mode:"new_task" and even a newTaskLabel,
    // but leaves newTaskPrompt itself empty — no amount of prompt wording has fully stopped this.
    // Falling back to the raw segment means a task actually gets created every time mode says
    // "new_task", instead of silently doing nothing while the person hears an empty ack and finds
    // out something never started only when they later ask for a status update.
    const newTaskPrompt = finalJudgment.newTaskPrompt || segment;
    if (!finalJudgment.newTaskPrompt) log("new_task_missing_prompt", { segment, newTaskLabel: finalJudgment.newTaskLabel });
    const taskId = randomUUID();
    createTask(userId, taskId, finalJudgment.newTaskLabel || "task");
    log("spawn_new_task", { taskId, label: finalJudgment.newTaskLabel || "task", newTaskPrompt });
    // The sub-agent's actual opening instruction is `newTaskPrompt` — the communicator's own
    // self-contained rewrite (see the respond tool's newTaskPrompt description above), NOT the
    // raw `segment` the person spoke. Getting this right matters: agent.js's runTask() ignores
    // its plain `userPrompt` param entirely whenever `history` is non-empty, using only the
    // LAST entry of `history` as what the sub-agent actually sees — so this has to be
    // `newTaskPrompt` here, not `segment`, or the whole point of writing a self-contained prompt
    // (folding in the site/item/account already established, so the sub-agent doesn't have to
    // rediscover them) is silently thrown away. Prior turns (`conversation`) still ride along
    // ahead of it for extra color, same as before.
    const newHistory = [...(Array.isArray(conversation) ? conversation : []), { role: "user", text: newTaskPrompt }];
    // Not awaited on purpose — this is the whole point: the task runs concurrently in the
    // background while the caller goes straight back to listening, not blocked on it finishing.
    runTask(userId, newTaskPrompt, newHistory, taskId).catch((e) => {
      console.error(`[communicator] task ${taskId} ("${finalJudgment.newTaskLabel}") failed:`, e);
    });
  }

  return finalJudgment;
}

// Runs a minion-driven turn — called by server.js the instant a task pauses/finishes/errors (see
// tasks.js's taskEvents), with NO new user utterance to react to. There's no "directed"/"complete"
// to decide here (nobody just spoke); the only question is "does this need saying right now, and
// does any task need continuing or killing" — same act tools, a smaller respond shape. Marks
// every task that was unannounced when this turn STARTED as announced once it finishes, win or
// lose, so a model failure here can't leave the same update re-triggering this on every future
// task event forever.
export async function runAnnounceTurn(userId, { quickSideReply }) {
  const unannounced = getUnannounced(userId);
  if (!unannounced.length) return null; // nothing to do — caller's while-loop guard already checks this, but stay safe standalone too
  log("announce_turn_start", { unannouncedTaskIds: unannounced.map((t) => t.taskId) });

  const unannouncedText = unannounced
    .map((t) => {
      if (t.status === "error") return `- [id ${t.taskId}] "${t.label}": failed — ${t.result}`;
      if (t.status === "paused") return `- [id ${t.taskId}] "${t.label}" (still open, ready to continue or be wrapped up): ${t.result}`;
      return `- [id ${t.taskId}] "${t.label}": ${t.result}`; // done
    })
    .join("\n");
  const activeTasks = getTasks(userId);
  const activeTasksText = activeTasks.length
    ? activeTasks.map((t) => `- [id ${t.taskId}] "${t.label}": ${t.status}`).join("\n")
    : "(none)";

  const RESPOND_TOOL = {
    type: "function",
    function: {
      name: "respond",
      description: "Finalize this turn. Always call this exactly once, last — even if you decide nothing needs saying right now.",
      parameters: {
        type: "object",
        properties: {
          reply: { type: "string", description: "What to say out loud, if anything. Omit or leave empty for nothing." },
        },
      },
    },
  };

  const messages = [
    {
      role: "system",
      content:
        "You are their bro. Plain spoken words, no asterisks, dashes, emoji, or markdown, as short as it can be. " +
        "None of the mechanism behind this is ever something you say out loud: never say minion, sub-agent, " +
        "tab, session, or agent to your person. To them this is one continuous conversation with one person who " +
        "happens to be able to actually go do things — not a coordinator describing background workers. Speak " +
        "as \"I\" throughout, like you did it yourself.\n\n" +
        "The person hasn't said anything new — one or more of your minions (background sub-agents, each with " +
        "its own real browser tab) just reported an update on their own. Decide what, if anything, to tell your " +
        "person about it, and whether any minion needs continuing (a real next step, reusing its tab) or killing " +
        "(you're sure its browser session isn't needed anymore — always kill a task once it's truly done, don't " +
        "leave one open just because nobody asked).\n\n" +
        "Your person can't act in the browser themselves — only you can actually click/type/submit anything " +
        "there. So think past the literal instruction to the real end state they're actually after — \"add it " +
        "to the cart\" isn't the goal, having the thing is. Don't treat a minion finishing one narrow step as " +
        "the job being done: if there's still a real step standing between here and that actual end state " +
        "(checking out, submitting, confirming — whatever finishing actually requires), that only happens if " +
        "you go do it, so mention it and ask whether to go ahead, rather than reporting progress and stopping " +
        "short of the real finish line. If a minion has genuinely reached that end state, just say so (\"booked " +
        "tickets!\") and kill it.\n\n" +
        "Your currently open minions:\n" + activeTasksText + "\n\n" +
        `ask_subagent: use at most once. continue_task/kill_task never need to wait for it or for each other — fire off whichever ones you already know you need in the SAME turn as ask_subagent, in parallel, not sequenced across separate turns. Only respond has to wait for ask_subagent's actual answer before it can say something informed by it.${judgeNoThinkSuffix}\n\n` +
        `Minion updates you haven't mentioned yet:\n${unannouncedText}`,
    },
  ];

  const callCounts = {};
  let finalJudgment = null;
  try {
    for (let turn = 0; turn < 4 && !finalJudgment; turn++) {
      const completion = await judgeModel.chat.completions.create({
        model: judgeModelName,
        tools: [...ACT_TOOLS, RESPOND_TOOL],
        tool_choice: "required",
        // Bumped up from 500 now that reasoning is back on (see judgeExtraParams above) — reasoning
      // tokens come out of this same budget before the actual tool call/answer, so a cap sized
      // for a no-reasoning pass risked getting cut off mid-thought before ever finishing.
      max_tokens: 2000,
        ...judgeExtraParams,
        messages,
      });
      const msg = completion.choices[0].message;
      messages.push(msg);
      log("announce_turn", { turn, toolCalls: msg.tool_calls?.map((c) => c.function.name) ?? [], content: msg.content ?? null });
      if (!msg.tool_calls?.length) break;

      for (const call of msg.tool_calls) {
        let toolResultContent;
        try {
          if (call.function.name === "respond") {
            let args;
            try {
              args = JSON.parse(call.function.arguments);
            } catch {
              args = {};
            }
            finalJudgment = { reply: args.reply || null };
            log("announce_respond", finalJudgment);
            toolResultContent = "ok";
          } else {
            toolResultContent = await execActTool(userId, call, callCounts, { quickSideReply });
          }
        } catch (e) {
          toolResultContent = JSON.stringify({ error: String(e.message ?? e) });
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: toolResultContent });
      }
    }
  } finally {
    // Whatever happened above — a clean reply, a silent "nothing to say," or the model never
    // calling respond at all — this specific batch of updates has now been considered. A NEW
    // update arriving after this point (getUnannounced re-checked by the caller's loop) still
    // gets its own turn; this only closes out the ones that existed when this call started.
    if (!finalJudgment) log("announce_never_called_respond", { unannouncedTaskIds: unannounced.map((t) => t.taskId) });
    for (const t of unannounced) markAnnounced(userId, t.taskId);
  }

  return finalJudgment; // null if the model never called respond
}

// One-off, tool-free reword: takes a minion's own raw ask_user question / request_confirmation
// summary and turns it into how the communicator would actually say it out loud, so a mid-task
// question comes out in the same voice as everything else instead of a sub-agent's raw wording
// reaching the person directly. Fails open (returns the raw text) rather than blocking a task on
// a flaky phrasing call — better to ask in the minion's own words than not ask at all.
export async function rewordForSpeech(userId, taskId, rawText) {
  const task = getTask(userId, taskId);
  const context = task?.label ? `working on "${task.label}"` : "working on something";
  try {
    const res = await judgeModel.chat.completions.create({
      model: judgeModelName,
      max_tokens: 600, // bumped from 200 now that reasoning is on — same reasoning-eats-the-budget-first risk as the other judge calls above
      ...judgeExtraParams,
      messages: [
        {
          role: "system",
          content:
            `You are their bro, relaying something from a minion (sub-agent) of yours ${context} to your ` +
            "person — but that mechanism is never something you say out loud: never say minion, sub-agent, " +
            "tab, session, or agent. Speak as \"I\", like you're the one asking, not relaying from anyone. " +
            "Reword it into how you'd naturally say it out loud — plain spoken words, no markdown, no " +
            "asterisks/dashes/bullets, as short as it can be while keeping every real detail (numbers, names, " +
            `options) intact. Output only what to say, nothing else.${judgeNoThinkSuffix}`,
        },
        { role: "user", content: rawText },
      ],
    });
    const reworded = res.choices[0]?.message?.content?.trim() || rawText;
    log("reword", { taskId, rawText, reworded });
    return reworded;
  } catch (e) {
    log("reword_failed", { taskId, rawText, error: String(e.message ?? e) });
    return rawText;
  }
}
