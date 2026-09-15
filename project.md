# Project: Bro

## Overview
Bro is a friend, not an assistant, who happens to be able to use a computer for you — book
things, buy things, apply to things, check on things. The end goal is a cloud fleet: everyone
gets their own always-on cloud computer that Bro drives on their behalf.

The prototype's real target is **completely hands-free** — driven entirely by voice, no screen
needed, feels like texting a friend. The phone app's **text mode exists only to get this into
people's hands fast** (fast to build, fast to test, fast to hand someone) — it's a means to
that end, not the destination. Voice is.

The brain is DeepSeek (`deepseek-flash`, default) or Grok (`grok-4.5`) via their
OpenAI-compatible APIs, switchable with `MODEL_PROVIDER=deepseek|grok` in `.env`.

## Architecture
Simple, two layers:

- **Main agent** (`agent.js`'s `mainAgentTurn`) — the one thing the person ever talks to,
  voice or text. No browser/wallet tools directly: it starts, redirects, and ends threads
  (`run_thread`/`tell_thread`/`kill_thread`), relays a thread's questions to the person,
  releases wallet requests (`unlock_wallet`), and can ask its own genuine question
  (`flag_question`). One continuous friend — the person never sees the machinery underneath.
- **Threads** (`runTask`) — one per real piece of work ("book these tickets," "apply to this
  job"), each with its own real browser session and the full browser/wallet/file tool surface.
  Any number run concurrently. No sub-branches inside a thread anymore (the old "tabs" layer
  was cut — a thread just does its own work start to finish).

A thread checks in via `ask_user` only when it's genuinely blocked (a real question, a
pre-commit confirm, a decision it needs); nothing ends on its own — only `kill_thread` (from
the main agent) actually ends one.

## Wallet & payments
Real mobile push + biometric flow, not a stand-in: a card/login request pushes live to the
phone, and picking a card triggers a real on-device biometric prompt before it ever decrypts
(`CardVaultPlugin.kt`, Android — cards are encrypted so the backend itself can never read
them, even fully compromised). Logins still go through a simpler server-held-key model on
purpose — they're used for unattended monitoring, which has no "someone's there to approve it"
moment the way a card charge does.

## Mobile app (`ui/`)
Capacitor, Android is built and working. `ui/text` is the current app: a plain chat UI (fast
to iterate) with a voice mode you can switch into — on Android that hands off to a real native
background pipeline (always-listening, proximity-gated, so it knows when you're actually
holding it up to talk) with the assistant's own spoken replies; elsewhere it falls back to a
simple press-to-talk. iOS isn't built out yet.

## Other pieces
- **Browser tools** (`tools.js`) — navigate, read the page (accessibility snapshot, not raw
  HTML, to limit what a scraped page can inject into the model), click/type by ref, run JS.
  Saved logins/cards are typed via real keystrokes the model never sees the value of.
- **Memory** (`memory.js`) — a plain-markdown notebook about the person (global + per-site),
  auto-read into every turn. No memory tools, nothing on the critical path — see "Background
  updater" below for how it actually gets written.
- **File workspace** (`files.js`) — a per-user folder so a thread can carry a résumé/file
  between sites; a jailed `shell` tool for anything that needs a real script (PDF/DOCX edits).
- **Search** (`search.js`) — web results straight into context (Exa), so a thread skips
  driving a search engine by hand.
- **Heartbeats** (`heartbeats.js`) — a self-scheduled wake-up: `set_heartbeat`/`update_heartbeat`/
  `delete_heartbeat`, each a wall-clock time + a short note. Named away from "reminder" on
  purpose — that word alone biased the model toward treating a wake-up as a promise to update the
  person, not its own pulse. Both the main agent and threads can set one (a thread tags its own
  taskId as the source); a poll loop always wakes the *main* agent when one comes due (a thread
  may not still be alive), straight into a real proactive `mainAgentTurn` — what happens on wake
  (check something, spin up a thread, say something, or nothing) is entirely the model's call,
  not scripted. Persisted per-user as flat JSON under `data/heartbeats/`.

## Background updater (`runUpdaterAgent` in `agent.js`)
The one writer for both `MEMORY.md`/site files (`memory.js`) AND `GOALS.md` — no foreground agent
has a write tool for either; nothing the person is waiting on ever blocks on one. `queueUpdate`
(fire-and-forget) spawns a tiny subagent with exactly one tool, `shell`, scoped to that user's
`.memory/` — it inspects the current file(s) (`cat`/`grep`/`sed -n`) and makes a targeted edit
(`sed -i`, `>>`, a here-doc rewrite for a real reshuffle), like editing code, not a blind append.
Per-user locked so only one edit pass ever touches a user's files at a time; a second `queueUpdate`
while one's in flight folds into the same pending run rather than racing it.

Fires from four moments, not just "a turn finished": the end of a real reactive main-agent turn,
a thread's run fully ending, a thread **parking** (confirmed directly as a real gap otherwise — a
thread that finishes its work and parks forever, never explicitly killed, used to never reach
"finished" at all, so anything it learned but didn't say out loud stayed trapped in its own
transcript), and `mainAgentHistory` about to trim old turns past its cap (so what's about to age
out of context gets one last chance to be folded in, not silently dropped).

`MEMORY.md`/site files have a low bar (any durable fact) and no fallback content — blank until
something's actually saved. `GOALS.md` has a much higher bar (only a real shift in what matters to
this person, not a fact about them) and does NOT start blank: `DEFAULT_GOALS` (`memory.js`) seeds
it — currently framing the person as a college student, be proactive, find out their school if it
doesn't know yet, use the file workspace as memory beyond `MEMORY.md`, and go looking into things
on its own initiative rather than only reacting, including real account access when that's the
only way to specific context. The college-student framing is explicitly called out as one example,
not a fixed identity — expected to grow, bend, or be replaced outright as the updater actually
learns more about the person. Both the main agent's system prompt and every thread's
(`threadSystemPrompt`) read `GOALS.md` verbatim via `readGoals`, not a paraphrase of it — confirmed
directly as a real gap that it wasn't (a context-gathering thread only ever saw whatever the main
agent improvised into its `run_thread` prompt, never the real goal, so it had no actual bar to
measure "am I done" against).

`run_thread`'s `gathering_context: true` gives a thread the framing to actually act on that
(`threadSystemPrompt` in `agent.js`, two paragraphs, picked by this flag): the DEFAULT thread
framing tells every thread "short check-ins beat one giant reveal — don't dig before you say
something," which is right for a thread doing something WITH the person (booking, shopping) but
was confirmed directly to make a pure context-gathering thread open with a blocking question
before it had looked anything up at all. `gathering_context: true` swaps that off — go look first,
real research and real account access when that's genuinely how you'd learn something, treat
tell_user/ask_user as the exception not the opening move. This is NOT the old `background` flag
brought back as-is — it only changes thread framing; the live-browser card always shows on the
phone either way, on purpose, so this stays watchable.

The standing goal itself (`STANDING_GOAL_BLOCK` in `agent.js`) is shared verbatim between the main
agent's system prompt and every thread's (`threadSystemPrompt`) — confirmed directly as a real gap
that it wasn't: a context-gathering thread only ever saw whatever the main agent paraphrased into
its `run_thread` prompt, never the actual goal (including the concrete bar — "what's due, what's
coming up," not just "what they're taking") — so it had nothing real to measure "am I done"
against and stopped the moment it found one thing worth texting about. Now every thread sees the
real goal, not a retelling of it.
The first two exchanges with a brand-new person are deterministic, not left to the model's
judgment — name, then school, in that order (`getOnboardingStage`/`setOnboardingStage` in
`memory.js`, seeded by `maybeKickOffOnboarding` in `agent.js`) — after which it's entirely the
model's own call what to do, no scripted next step. No structured course/deadline store exists
beyond that — deliberately just the goal + existing tools (memory, files, threads, heartbeats), to
see what the model does with them before building anything more specific.

The `/account/reset` endpoint (button on the chat header) wipes an account's memory/heartbeats/
history/pending items back to blank for re-testing onboarding — it also kills any threads still
running for that account first (via `killThread`), since just clearing pending items alone would
orphan a thread mid-blocking-call (its `ask_user`/`confirm` promise would never resolve).

Proactive pushes (`maybeSurfaceNow`, a heartbeat firing) go out via `bridge.js`'s `notifyOrQueue`,
not plain `notify` — confirmed directly as a real, silent loss otherwise: a reply generated in the
few-second window around a disconnect (phone backgrounding, a network blip) used to just vanish,
while `mainAgentTurn` had already recorded itself as having said it. `notifyOrQueue` queues the
payload and flushes it the instant that user's next connection sets up. Deliberately not the
default for every `notify()` call — transient status pushes (`task_working`, `browser_view`,
`react`) would be actively wrong if replayed stale after a reconnect.

## Local vs. production browser (`resolvePage` in `tools.js`)
- **`LOCAL_CDP_URL`** — attach to your own already-running Chrome (real profile, saved logins,
  zero setup) for local dev.
- **`REMOTE_CDP_URL`** — our self-hosted cloud browser (`cloud-browser/`), a flat-cost
  alternative to metered cloud sessions.
- **Browser Use Cloud** (default, production) — a fresh cloud browser per session, bound to
  the user's persistent profile so logins carry over between runs.

## Config
`.env` (gitignored) needs `DEEPSEEK_API_KEY` (default provider) or `XAI_API_KEY`
(`MODEL_PROVIDER=grok`), `WALLET_MASTER_KEY` (any long random string), and either
`BROWSER_USE_API_KEY` (cloud browser, the default) or a local browser path (see above).
Optional: `EXA_API_KEY` (search), `LOCAL_CDP_URL` (local dev), `REMOTE_CDP_URL`+
`REMOTE_CDP_TOKEN` (self-hosted cloud browser), `PORT`/`UI_BRIDGE_PORT` (server port), `ALLOW_DEV_LOGIN=1`
(dev-only no-login route, never in production).

## Known gaps
- Multi-user phone-passphrase management and virtual/spend-capped card numbers aren't built.
- No real sandbox on Linux (Railway) for the `shell` tool beyond cwd + stripped env.
- iOS isn't built out yet — Android is the one real target right now.
