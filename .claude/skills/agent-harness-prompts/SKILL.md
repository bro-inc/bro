---
name: agent-harness-prompts
description: How to write and edit system prompts and tool descriptions for this agent's harness (main agent, thread, tab, or any future role) — grounding over rules, mechanics vs identity, don't just delete prescriptive guidance. Use this whenever editing agent.js's system prompts, tool descriptions, or adding a new agent role/level to the harness.
metadata:
  version: "1.0.0"
  date: "2026-09-04"
---

# Writing prompts for this harness

Distilled from a real editing session (renaming task/worker → thread/tab, stripping
prescriptive prompt guidance, splitting the shared system prompt by role) — including the
mistakes made and corrected live. Read this before touching any system prompt or tool
description in `agent.js`.

## The core principle: grounding over rules

Give the model **identity** (what it is, who it serves) and **stakes** (why a behavior
actually matters — a real consequence, not an assertion) and let it infer the right call
itself. Don't give it a rule ("if X, do Y") or a worked example ("if they're comparing
flights, keep it open") — a rule/example only ever covers the case it names. A reason
generalizes to every case that shares the same underlying stake.

The two ingredients, together, every time:
- **Identity**: what this thing is and who it's for (e.g. "a personal assistant — they can
  talk to you whenever they want, for whatever they need, not just in one-shot requests").
- **Stakes**: the real fact that makes a behavior matter (e.g. "ending a thread is
  irreversible — once it's killed you can't get that session back").

Identity alone is empty ("you're a personal assistant" doesn't imply anything on its own).
Stakes alone is a bare warning with no frame for how to weigh it. Together they let the
model derive "so lean toward keeping it open" without being told that sentence directly —
and that inference now covers cases nobody wrote an example for.

## Mistakes made this session, don't repeat them

1. **Reached for a worked example instead of a principle.** First draft of the
   keep-a-session-alive guidance said "someone comparing flights or building a cart is
   very likely not finished." Cut — an example teaches the pattern it names, not the
   underlying reason. State the general truth + the real stake instead, and trust the
   inference to cover flights, carts, and everything else nobody enumerated.
2. **Asserted identity without grounding it in a real consequence.** "A personal assistant
   your friend keeps coming back to mid-thought" was flavor text with nothing underneath —
   it doesn't actually argue for keeping a session open. Fixed by adding the actual
   mechanical fact that makes it matter: closing is irreversible.
3. **Put behavioral judgment in a tool description instead of the system prompt.** A tool
   description should say what happens when you call it — mechanics only. Where it should
   go, when to weigh it, what it means for this agent to decide well — that's identity and
   belongs in the system prompt, not bolted onto one tool's docstring.
4. **Reused one system prompt across genuinely different roles.** The thread/tab split
   used one shared prompt string filtered by which tools were available, instead of two
   prompts that actually describe two different jobs. A thread owns tabs and has to judge
   whether they're really done; a tab has no children, just its own assignment and two
   escape hatches (report to its owner, or ask the user directly). Give each role its own
   prompt describing its own job — don't rely on tool availability alone to imply the
   difference.
5. **Cut prescriptive guidance and lost real signal with it.** Stripping "when to do X vs
   Y" decision-tree prose is right, but check first whether a real bias was buried in
   there worth keeping (e.g. "don't close a session someone might still want" was real
   signal inside a paragraph that was otherwise just rules). Re-express the signal as a
   principle/reason — don't delete it outright, and don't just re-add it as another rule.

## What to keep verbatim — not everything long is "prescriptive guidance"

Trimming targets discretionary behavioral judgment trees (if the user says X then ask Y,
if it's been retried twice then Z). It does NOT mean cutting:
- **Safety/security hard rules** (e.g. never attempt to read a credential's real value by
  any means — direct, encoded, hashed, char-by-char). Not negotiable, not a style choice.
- **Product/functional constraints** (e.g. the person is voice-only, never phrase anything
  as if they can look at a screen). These are facts about the world the agent operates in,
  not optional guidance.
- **Mechanics** (what a tool does, what `diff` remembers, when `grep` becomes available).

If in doubt: would removing this sentence change what's *true*, or only change what
*decision* the model is nudged toward? The former stays; the latter is a candidate to
compress into a reason.

## Where things go

- **Tool description** → mechanics only. What happens when this is called, what its
  arguments mean. No "call this when..." judgment calls.
- **System prompt** → identity, stakes, hard constraints (safety/product), voice/format.
  This is where "how to think about this role" lives.
- **New role added to the harness** (a fourth level, a new kind of sub-agent, etc.) → give
  it its own system prompt describing its own job, not a shared string gated by tool
  filtering. Factor genuinely identical mechanics (browser toolkit, credential handling,
  reply format) into named shared blocks so they don't duplicate by hand — but the actual
  role-specific content (what you are, what you own, how you escalate) should read as
  different text for a different role.

## Process notes

- `node --check <file>` after every edit — these prompts are long JS string literals,
  syntax errors are easy to introduce silently.
- When trimming a prompt for length, a rough char/4 token estimate is enough to size the
  effect — don't need an exact tokenizer count to tell the user "cut roughly in half."
- These prompts get resent on every LLM turn a thread/tab makes — a bloated prompt's cost
  compounds with turn count, not just once. Worth mentioning when reporting a trim.
