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
- **Threads** (`runTask`) — one per real piece of work, each with its own real browser session
  and the full browser/wallet/file tool surface. A thread isn't just a one-shot errand ("book
  these tickets," "apply to this job") — it can also gather context on its own (real accounts,
  real questions, not just public pages) or stay alive indefinitely as a standing thread minding
  something ongoing, waking itself via `set_heartbeat` to check or act again rather than ending.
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

## Long-term memory (`memory.js`)
`MEMORY.md` (global) and `.memory/sites/<domain>.md` (per-site) are a plain-markdown notebook about
the person, auto-read into context — global memory into every main-agent turn, a site's notes into
a thread the moment it navigates there. `GOALS.md` is the standing goal, read verbatim (not a
paraphrase) by both the main agent and every thread — what actually matters to this person, not a
fact about them. All three start from nothing worth saying (`GOALS.md` from `DEFAULT_GOALS`, framed
around a college student as one example, expected to bend as it learns more) and are written only
by the background updater below — no foreground agent has a write tool for any of them.

`runUpdaterAgent`'s `queueUpdate` (fire-and-forget, so nothing the person is waiting on ever blocks
on it) spawns a tiny subagent with one tool, `shell`, scoped to `.memory/` — it reads the current
file(s) first, then makes a targeted edit, like editing code, never a blind append. Per-user locked
so only one edit pass touches a user's files at a time; a second `queueUpdate` while one's in flight
folds into the same pending run. It fires from three places:
- `mainAgentHistory` about to trim old turns past `CONTEXT_WINDOW` — the real path for global
  `MEMORY.md`/`GOALS.md`, since that's where a real conversation with the person happens. Not on
  every turn (too frequent for an occasional pass; what main learns is live in context until it
  actually ages out).
- A thread's run ending, and a thread parking — the only path for site-specific memory, since
  that's tied to a URL only a thread ever sees. The same pass can incidentally touch `MEMORY.md`
  from a thread's transcript too if something's obvious, but that's not why these calls exist.

A site file is two things: what's true about the person there, and how to get through the site —
direct URLs, what blocked a thread and what got past it, dead ends. The second comes from the
**site trail**: every browser step a thread takes (args, errors, where it landed — typed text
redacted) is logged under the domain it happened on (`peekUrl`, never opens a browser), and on park/
end each site with 3+ steps goes to the updater as its own trail, alongside the thread's brief —
every site the thread touched, not just the last. Site files are capped small
(`SITE_MEMORY_SOFT_CAP`, 3k chars) since they're read on every visit. A site's notes reach a
thread on the first step it lands there, whether by `navigate` or by following a link.

`run_thread`'s `gathering_context: true` swaps a thread's framing from "do something WITH the
person, check in early" to "go look first, only say something once it's genuinely worth telling" —
for a thread quietly researching rather than working alongside them live.

The first two exchanges with a brand-new person are deterministic — name, then school
(`getOnboardingStage` in `memory.js`). The school reply's turn kicks off a context-gathering
thread and starts their goals list: Bro floats a few goals that might be useful (a summer
internship, getting into research, keeping on top of classes/exams/deadlines), why, and digs into
the specifics of whichever land. After that it's entirely the model's own call.

## Goals (`memory.js` `goals.json`)
A short structured list of the person's concrete goals (`{ id, text, details, by, addedAt }`),
separate from `GOALS.md`'s standing-mission prose. Shared by two writers: the person, from the
Goals tab (`POST /goals/list|add|remove` in `server.js`), and the main agent, via
`add_goal`/`update_goal`/`remove_goal` (each pushes `goals_changed` over the socket so an open tab
refreshes). A goal the person adds from the tab also queues an `fyi` to the main agent
(`notifyGoalAdded`), so Bro hears about it rather than only seeing it next turn. Read verbatim, ids included, into every main-agent turn and every thread's system
prompt — `details` carries the why and specifics a thread needs to act on it.

`/account/reset` (chat header button) wipes an account's memory/heartbeats/history/pending items
and kills any running threads first, so nothing's left orphaned mid-blocking-call.

## A thread's own history (`runTask` in `agent.js`)
A thread has no turn cap — it runs for as long as its job takes, ending only via `kill_thread` or a
real error. Its message history has no trim either, so nothing a long-running thread has done is
ever missing from its own context; the real cost is resending an ever-growing history (heavy tool
payloads included) on every call. `THREAD_CONTEXT_WINDOW` bounds that the same double-buffer way
`CONTEXT_WINDOW` does for main: once it doubles, `compactThreadHistory` drops the older half, but
first awaits a small LLM call that folds those dropped turns into a short current-state note
(`files.js`'s `writeThreadNote`/`readThreadNote`, one file per taskId under `.thread-notes/`) — what
the job is, what's done, where it stands, what's next. That note is re-read and spliced into the
thread's own system prompt fresh every turn (not just right after a compaction), so it's always
current. It's the thread's own note to itself — unrelated to `MEMORY.md`/`GOALS.md`/site files, not
shown to the person (excluded from the Memory tab), not reused once the thread ends. This is what
makes something like "help me track my robotics quiz prep" viable as a long-running thread without
cost growing unbounded.

Workspace files otherwise are ordinary and shared — any thread can read what another wrote, and the
person can browse all of it in the Memory tab. A thread that saves a whole folder of related files
is told to always add a `README.md` describing what's in it, so a future thread or main can tell at
a glance whether it's worth digging into.

A thread also gets its own `scratch/<taskId>/` (`files.js`'s `threadScratchDir`) for anything it's
only saving to read/grep back the same day — page text dumped out to search through, a batch of
scraped listings — never worth keeping. Deleted outright (along with its compact note, above) the
moment the thread ends, so this kind of working file doesn't just pile up in the workspace forever
(the actual gap this fixes: a shopping thread's own `polo-shirts.txt`/`shirts.txt` had nowhere else
to go before, so it landed in the workspace root and stuck around with zero future use).

## Threads tab (phone app)
Bottom tab bar (Messages/Threads/Goals/Memory, next to the text/voice mode toggle) — the daily
budget bar on top, then a read-only list of
every thread currently alive for the signed-in account. `agent.js`'s `listThreads(userId)` backs
`POST /threads/list` in `server.js` (same token-in-body auth as `/chat/clear`); each row shows
`description` (`run_thread`'s own required `prompt` — always a real sentence, e.g. "helping find a
necklace for Mom") and status (running/parked). `ui/text/app.js` fetches it on tab-open/refresh, not
pushed live. Killing or redirecting a thread stays a chat conversation with the main agent, not
something this tab does.

## Chat photos
A photo the person sends is held under `.chat-photos/<id>` in the workspace (hidden from
`list_files` and the Memory tab) and the main agent sees `(photo id: …)` on that message. It
becomes a real workspace file only when Bro saves it with `save_photo`, under a name he picks —
after that any thread can attach or send it with `upload_file`.

## File uploads
The composer's + menu has "Choose a File" (any type, up to 20 MB). It goes to `POST /upload-file`
and is saved straight into the person's workspace under its own name (`resume (2).pdf` if taken),
so it shows in `list_files` and the Memory tab and any thread can attach it with `upload_file`.
Bro is told `(uploaded a file: <name> — it's in my files)`.

## Daily budget (`budget.js`)
A per-user daily cap on LLM spend (default `DAILY_BUDGET_USD`, $0.50). Every completion's estimated
cost from `callLlm` (cached vs uncached input priced separately via `PRICING`) adds to today's
total under `data/budget/`; "today" is the person's own calendar day (their timezone), so it
reopens at their midnight. Crossing it (or lowering the cap below today's spend) kills every
thread and queues a notice; the main agent gets exactly one more turn to tell them, then no LLM
call goes out — a message gets a fixed reply, proactive wake-ups stay silent — until it reopens or
they raise the cap; when it reopens (cap raised or new day), the main agent's next turn is told it has budget again, since its history still says it ran out. Background passes (memory updater, thread compaction) are refused too. Shown
on the Threads tab as a progress bar with an editable cap (`POST /budget/get|set`). An estimate,
not the provider's bill; browser-session cost isn't counted.

## Goals tab (phone app)
Bro's avatar and a line from him up top, then the goals list — each row the goal, its details
(tap for the full text), a "from Bro" pill on ones he added, and a remove button — and an add bar
at the bottom. Fetched on tab-open and on `goals_changed`.

## Memory tab (phone app)
Read-only browsing of the WHOLE per-user file workspace (`files.js`'s
`listWorkspaceFilesRecursive`/`readWorkspaceFileForDisplay`, behind `POST /memory/list`/`/memory/read`
in `server.js`) — not just `.memory/`, since a thread's own notes (e.g. a context-gathering thread's
`README.md`/`degree-progress.md` folder) live as plain files alongside it. Rendered as a real folder
tree client-side (`ui/text/app.js`) from one flat path list, not a flat wall of full paths. Filters
out shell scratch that leaks into the workspace because `HOME` is set to it for sandboxed `shell`
calls (`Library`, `.cache`, `.npm`, `__pycache__`, `node_modules`, `.git`), a thread's own
`.thread-notes/` (not for a person to read), and internal bookkeeping (`_manifest.json`,
`onboarding.json`); a file not worth showing as text (a PDF, an image) reads back as
`{ binary: true }` instead of raw bytes.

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
- **`BOAT_TEMPLATE_SNAPSHOT`** (production) — every user gets their **own** boat.dev sandbox
  (`boatSandbox.js`). The template is a named snapshot (`bro-template-2`) of a `boat-browser/`
  sandbox nobody has ever logged into; the first time a user's thread needs a browser a sandbox
  is created from it
  (~4s) and re-keyed by `rekey.sh` (its own CDP token and public URL), recorded in
  `data/boat-sandboxes.json`. Each sandbox is resumed on demand (~5s) and stopped after
  `BOAT_IDLE_STOP_MS` (default 15 min) with none of that user's threads holding a tab —
  boat.dev bills a sandbox's wall-clock uptime, so stopping is the cost lever. Cookies/logins
  live on each sandbox's own disk and survive stop/resume. On a deployment with no `boat`
  installed, `BOAT_API_KEY` makes the server download the Linux CLI into `data/bin/` and sign
  in with it.
- **`REMOTE_CDP_URL`** — one shared self-hosted browser behind a token-checked CDP proxy:
  `cloud-browser/` (Railway) or a single `boat-browser/` sandbox (`BOAT_SANDBOX_ID` resumes/
  stops it the same way). Everyone shares one Chrome profile, so it's for one person iterating.
- **Browser Use Cloud** (default, production) — a fresh cloud browser per session, bound to
  the user's persistent profile so logins carry over between runs.

## Config
`.env` (gitignored) needs `DEEPSEEK_API_KEY` (default provider) or `XAI_API_KEY`
(`MODEL_PROVIDER=grok`), `WALLET_MASTER_KEY` (any long random string), and either
`BROWSER_USE_API_KEY` (cloud browser, the default) or a local browser path (see above).
Optional: `EXA_API_KEY` (search), `LOCAL_CDP_URL` (local dev), `REMOTE_CDP_URL`+
`REMOTE_CDP_TOKEN` (self-hosted cloud browser), `BOAT_SANDBOX_ID`+`BOAT_IDLE_STOP_MS` (idle
stop/resume when that self-hosted browser is a boat.dev sandbox — see `boat-browser/README.md`),
`BOAT_TEMPLATE_SNAPSHOT`+`BOAT_API_KEY` (per-user boat sandboxes),
`PORT`/`UI_BRIDGE_PORT` (server port), `DAILY_BUDGET_USD` (default daily cap), `ALLOW_DEV_LOGIN=1`
(dev-only no-login route, never in production).

## Known gaps
- Multi-user phone-passphrase management and virtual/spend-capped card numbers aren't built.
- No real sandbox on Linux (Railway) for the `shell` tool beyond cwd + stripped env.
- iOS isn't built out yet — Android is the one real target right now.
