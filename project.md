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
  - Alongside those one-shot `reminder` heartbeats, every user also carries one standing `pulse` —
    same wake-up mechanism, but with no specific note and a randomized 1-3h cadence
    (`randomPulseIntervalMs()`) that `sweep()` re-draws and re-arms itself right after each fire,
    so it can't lapse the way trusting the model to re-set its own next wake-up could, and doesn't
    land on the same predictable clock tick every time. `ensurePulseSeeded()` is idempotent and
    seeds one from three places (after onboarding, lazily on any `mainAgentTurn`, and once at
    process start for already-onboarded users via `listAllUserIds()`), so every user has one
    regardless of path. A pulse fire isn't a status report — it's framed as a moment to get to know
    the person better, like a friend would, asking about whatever's genuinely worth being curious
    about; whatever comes of it gets saved to memory the normal way.

## Background updater (`runUpdaterAgent` in `agent.js`)
The one writer for both `MEMORY.md`/site files (`memory.js`) AND `GOALS.md` — no foreground agent
has a write tool for either; nothing the person is waiting on ever blocks on one. `queueUpdate`
(fire-and-forget) spawns a tiny subagent with exactly one tool, `shell`, scoped to that user's
`.memory/` — it inspects the current file(s) (`cat`/`grep`/`sed -n`) and makes a targeted edit
(`sed -i`, `>>`, a here-doc rewrite for a real reshuffle), like editing code, not a blind append.
Per-user locked so only one edit pass ever touches a user's files at a time; a second `queueUpdate`
while one's in flight folds into the same pending run rather than racing it.

Fires from two moments now: the end of a real reactive main-agent turn (`mainAgentHistory` about to
trim old turns past its cap — what's about to age out of context gets one last chance to be folded
in, not silently dropped), and a thread actually ending (`foldThreadMemoryIntoGlobal`, below) — no
longer on every thread park, and no longer by scanning a thread's raw transcript at all.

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

## Per-thread memory
Every thread — not just ones doing something standing/trackable — gets its own memory folder
(`.memory/threads/<slug>/MEMORY.md`, plus room for related files), separate from global/site
memory: `memory.js`'s `threadMemoryDir`/`ensureThreadMemoryDir`/`readThreadMemory`/
`deleteThreadMemoryDir`. Unlike global memory, a thread writes this one itself, directly, with its
own `shell` tool — it's the thread's own working notes about its own job, not yet a durable fact
about the person. `slug` (an optional `run_thread` arg, purely descriptive — shows up in the
threads list) names the folder; a thread that wasn't given one just uses its own `taskId`.

Ending a thread — `kill_thread`, or `runTask` finishing on its own (MAX_TURNS/done/error) — is the
one moment that folder is read back: `foldThreadMemoryIntoGlobal` in `agent.js` hands its contents
(not the transcript) to the background updater to decide what's durable enough for the person's
real long-term memory, then the folder is deleted. There's no reuse case — a thread that ends is
just done, nothing picks its old folder back up later.

## Threads tab (phone app)
Read-only list of every thread currently alive for the signed-in account — name (its slug) and
status (running/parked) only, no actions. `agent.js`'s `listThreads(userId)` backs
`POST /threads/list` in `server.js` (same token-in-body auth as `/chat/clear`); `ui/text/app.js`
fetches it when the threads screen opens (a header button next to the mode toggle) or its own
refresh button is tapped — not pushed live. Killing or redirecting a thread stays a chat
conversation with the main agent, not something this screen does.

Every server→phone send (agent replies, wallet round trips, `browser_view` pushes) goes through
one path in `bridge.js`: `sendToUser`/`request()` check the live socket's real `readyState`, not
just whether one's in the map (a dead-but-not-yet-closed socket can look "open" for seconds), and
fall through to a shared `outbound` queue that `setSocket()` flushes the instant that user's next
connection lands. A `key` (e.g. `browser_view:${taskId}`, `task_working:${taskId}`) makes an entry
latest-state-only — a later push for the same key overwrites the queued one — so a reconnect after
several state changes gets the current truth, not a stale replay; everything else (replies) just
appends and all of it delivers, in order. The client side (`ui/text/app.js`'s `sendOrQueue`) mirrors
this for user→server sends. There is no real OS push (APNs/FCM) — none of this reaches a fully
closed app with no socket at all; it only survives blips/backgrounding where the app reconnects.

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
