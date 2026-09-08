# Project: browser-agent

## Overview
A voice-first agent that does real browser work on someone's behalf — booking, buying,
applying, checking — driven entirely by talk, no screen required. Target form factor is a
hands-free wearable; the phone app (`ui/`) is a prototype toward that, not the end target —
every voice-interaction decision is judged against "does this make sense on a wearable with
no screen," not "does this make sense as a phone app."

The brain is DeepSeek (`deepseek-v4-flash`, default) or Grok (`grok-4.5`) via their
OpenAI-compatible APIs, switchable with `MODEL_PROVIDER=deepseek|grok` in `.env`.

## Architecture at a glance
Three layers, one shared execution primitive underneath:

- **Main agent** (`agent.js`'s `mainAgentTurn`) — the only thing the user talks to. Small
  and fast, no browser/wallet tools: `run_thread`/`tell_thread`/`kill_thread`,
  `unlock_wallet`, `flag_question` (long-term memory is auto-injected read-only; a background
  pass writes it off the critical path — see Long-term memory). Starts,
  redirects, and ends threads; relays questions between a thread and the person. No scripted
  rules for *when* to do any of this — the system prompt states the goal (be proactive, do
  the work, only involve the user when you genuinely need them) and leaves the judgment calls
  to the model.
- **Threads** (`runTask`, depth 0) — one per real piece of work ("book these movie
  tickets," "apply to this job"), each with its own real Chrome tab and the full
  browser/wallet/file tool surface. Any number run concurrently.
- **Tabs** (`runTask`, depth 1) — a thread's own parallel branches, spun up via
  `spawn_tabs` (e.g. checking five theatres at once). A thread is to its tabs exactly what
  the main agent is to threads — same relationship, one level down, same underlying `runTask`
  loop just called at `depth+1`.

Nesting is capped at depth 1 (a tab has no `spawn_tabs` tool). `runTask`/`taskId` is the one
generic primitive both threads and tabs run on — "thread" and "tab" are what depth 0 and
depth 1 instances are called, not separate implementations. Every instance has its own
`taskId`, the key for its live browser `Page` and every other per-instance map (snapshots,
sensitive refs, file downloads, inbox) — a distinct id is a distinct tab with zero extra
plumbing.

## Checking in, ending, and being ended
There's one way for a thread (or tab) to talk to whoever's above it: `ask_user({questions})` —
a real question (quantity, date, which option, a one-time code), a pre-commit gate
(Book/Pay/Submit/Confirm/Send), or a checkpoint that genuinely needs direction. It pauses the
thread and waits, so it's only for things that actually block — not a general "report
progress" tool. Checking in on a milestone is just `ask_user` used for that ("toilet paper's
in the cart, want me to check out?"), and it's entirely its own initiative: nothing forces it
to check in.

**Nothing ends itself.** If it stops calling tools with nothing to ask (a bare reply), that
doesn't end anything — it pauses and waits, tab and full context intact, exactly like a real
question would (`endOrCheckpoint`/`waitForCheckpoint`). Only being killed by whoever's above
it actually ends something:

- **`kill_thread(thread_id)`** (main agent, over its threads) / **`kill_tab({label|labels|
  all})`** (a thread, over its own tabs) — ends it outright, in any state. If it's paused
  waiting on something, that wait resolves with a shared `{ __finish: true }` signal
  (`interpretReply`, recognized uniformly by `ask_user`/a bare-reply
  pause) that stops its loop. If it's actively running, its tab closes immediately and a
  flag (`tabKilled`, checked at the top of every `runTask` iteration regardless of depth)
  stops it at its next turn boundary. No scripted rule for when to call this — a thread or
  tab *reporting back* isn't the same as being *done*, and killing something still working
  is sometimes right too (one parallel branch already found a good enough answer).
- **`tell_thread(thread_id, message)`** / **`tell_tab(label, message)`** — resolves a paused
  wait with `message` as the next instruction (resumes exactly where it left off), or, if
  it isn't currently waiting on anything, drops the message in its inbox (`taskInboxes`)
  for its next loop iteration to pick up.

A tab's `ask_user` still goes straight to the person, not its
owner — a tab can't invent a salary or approve a charge. Only the "is this branch worth
keeping alive" judgment is delegated to the owner; a tab's bare reply reports up to its
owner thread (`report_to_thread` → `reportToParent`) and pauses there instead.

**An owner doesn't wait for every tab before it can act, but it does genuinely wait for
at least one.** `runTask`'s own loop never calls the LLM again while an owner has tabs
still outstanding and nothing new to react to (`waitForTaskWake`/`wakeTask`, `agent.js`) —
no polling, no timer. The moment any single tab reports back, dies without finishing, a
mid-task message arrives, or the owner itself gets killed, that's what resolves the wait and
triggers the next real turn — independent of whether every other tab has checked in. This
replaced a real, confirmed bug: the loop used to call the LLM again immediately on every
turn regardless of whether anything had changed, and since a bare "nothing to report yet"
reply was disallowed, a handful of these back-to-back turns — seconds of real time, not the
minutes a real booking-engine flow needs — was enough to talk the model into judging tabs
stuck and killing them mid-flight. Now it just waits for real. This is what lets an owner
act the instant one branch is good enough ("Metreon found good seats — book it, kill the
others still searching") instead of sitting blocked until every tab checks in.

Ending a thread's own tabs only happens when the thread itself genuinely ends (real
completion, or `kill_thread` on it) — never as a side effect of it merely checking in. A
tab mid-form-fill isn't collateral damage just because its owner reported a milestone.

## Pending items — one flat list per user, not a queue
`pendingItems` (`agent.js`): every user's array of `{taskId, kind, text, resolve,
needsResolution, mentioned}`. Kinds: `ask_user` (covers real questions, confirmations, and
checkpoints alike — one blocking channel, not three), `checkpoint` (a bare-reply
pause), `wallet_pending` (a `load_saved_card`/`ask_user_login` call waiting on
`unlock_wallet`), and `self_ask` (the main agent's own `flag_question`, no thread behind it).
Only the single oldest not-yet-shown item is ever visible in a given turn — everything
behind it stays genuinely invisible until its own turn, rather than piling several asks into
one reply. This is what keeps the design proactive without ever asking the user five things
from five different threads at once. An item leaves the list when
`tell_thread`/`kill_thread`/`unlock_wallet` resolves it; `self_ask` clears itself
unconditionally on the next reactive turn instead.

**Missed-tool-call check** (`checkMissedToolCall`): catches the model acknowledging an item
out loud but never calling the tool that actually clears it — the failure mode that silently
wedges every future proactive check-in shut, with nothing pointing at why. No timer: it fires
once, immediately after any REAL reactive turn (an actual message from the user) that called
no tools while something is still unresolved — never after a proactive/self-check turn itself,
since those have no user reply to have missed in the first place. Runs a bare follow-up turn
against the same conversation, telling the model to call the tool now if the user's last
message actually answered it, or do nothing if it genuinely didn't. Its own reply is never
spoken — logged for diagnostics only, never passed to notify() — since anything it says is
internal bookkeeping, not something meant to reach dialogue.

**Proactive surfacing** (`maybeSurfaceNow`): fires the moment a fresh item is queued, but
only actually speaks if the client's last ping said it's genuinely idle, nothing else is
already unresolved (one thing at a time), and the user isn't in do-not-disturb. Before
`tell_thread`-ing a relayed question, the main agent checks whether the conversation already
answers it (the user said it earlier, or answered the same thing for a sibling task) and
relays that instead of asking twice — covers "three parallel job applications all want
salary expectations," answer once, forward to the rest.

## Logging
`tasks.log` is every task/tab's own turn-by-turn detail (one line per completion: timing,
reasoning, every tool call + result), tagged by taskId. `diag.log` is the main agent only —
`main_agent_turn` (same shape) plus `main_agent_pending_context` (the literal pending-items
text the model was actually shown that turn, so "did it really see this" is never a guess).
Split so debugging the conversation never means scrolling past a task's own browsing steps.
A blocking task call (`ask_user`/`ask_user_login`/`load_saved_card`)
logs the moment it starts, not just once it resolves — otherwise a call that might never
resolve leaves no trace at all that it happened.

## Browser tools (`tools.js`, exposed via `agent.js`)
`navigate` (real `page.goto`, waits for load), `snapshot` (accessibility tree — small results
come back inline, large ones return a file path), `diff` (snapshot again, show only what
changed since last time), `grep` (the only way to read an oversized snapshot file — page
content never reaches the model except through `grep`/`exec_js`, to limit prompt-injection
blast radius from scraped content), and `exec_js` (run JS against a ref or the page; runs as
an async-function body, so `await` — a timed wait or a poll loop — works directly in one
call). `click_ref` is a real, trusted Playwright click by ref, preferred whenever a ref is in
hand; `exec_js`'s own click is the documented fallback for widgets a trusted click doesn't
move. `type_text({ref, text})` types real CDP keystrokes into a field (selects the existing
contents first so it overwrites, not appends; no keystroke timeout so a long free-text answer
doesn't truncate mid-string). Both `type_text` and `click_ref` are the required path for a
field the snapshot marks `[managed]` — see below. `type_saved({fields: [{ref, field}, ...]})` types one or more saved credential/card
values via real keystrokes in one call — the value never becomes a string the model wrote or
read, and the field is redacted in every later snapshot; returns a per-field ok/error rather
than failing the whole call on one miss.

`[managed]` / `[react:]` snapshot tags (`annotateManaged` in `tools.js`, one batched DOM pass
in `takeSnapshot` after interactive-filtering): a JS framework (React/Vue/Angular) or a custom
ARIA widget accepts a synthetic `exec_js` value-set into the DOM but never tells the framework,
so a form looks filled then rejects the field as empty on submit. Each control the page owns in
JS state (`_valueTracker` / `__reactFiber$` / `__vue__` / `__ngContext__` / contenteditable /
ARIA-widget-on-non-native-tag) is tagged `[managed]` — the model is steered to `type_text` /
`click_ref` for those, never `exec_js`. The same pass appends `[react: <value>]` when the
framework's own value disagrees with the DOM value (a fill that didn't register), so it's
visible on the next snapshot instead of only at submit; a value that hits the credential/card
redaction prints `[react: differs]`, never the value. Over-tagging is safe (real gestures work
on plain inputs too); the reverse is the failure.

Two sub-agent-only tools: `search` (see below) and `spawn_tabs` (see Architecture above).
File tools (`list_files`/`upload_file`/`shell`) are covered in File workspace below.

Redaction is plaintext-match, not ref-based: `redactSnapshot` scans for literal occurrences
of every value `type_saved` has typed this task and blanks them wherever they appear,
regardless of role or ref (ref numbers reassign on every snapshot, so a ref-based check
can't reliably re-identify a field later anyway). A live `input[type="password"]` is also
always redacted regardless of who typed into it, as a backstop. This plaintext match is also
`exec_js`'s only real protection against reading a credential's actual content — it catches
a literal read but not a transform (reversed/hashed) or a comparison query (length, a
char-by-char guess); the actual boundary is a hard rule on both tools' descriptions that
there's never a legitimate reason to attempt it, not a technical block (none exists that
doesn't also break legitimate DOM access).

## Wallet & payments (`wallet.js`, `phone.js`)
Per-user encrypted file (`data/wallet/<safe userId>.enc.json`), AES-256-GCM keyed off
`WALLET_MASTER_KEY` + userId for everything except card secrets (see below). No provider
type table — the model reads each sign-in page live, governed by one rule: there's always
exactly one identifier field and it's never a secret (type it in the open, the moment it's
visible); only an actual secret-shaped field (password, OTP, security answer) makes it a
save-worthy identity. A one-time code is never saved even though it's secret-shaped — always
collected fresh via plain `ask_user`.

**New/retried login** — `ask_user_login({title, clickThrough, idField: {name, value?},
secretFields, context, last?})`, gated behind `unlock_wallet`. `idField.value` covers both
shapes a login takes: single-page (identifier + secret together — pass `idField: {name}`,
no value) and multi-page/SSO (identifier screen first, typed directly in the open via
`ask_user`, then `ask_user_login` again once the secret field renders, `idField: {name,
value}` already filled). `context` is the exact line the main agent speaks before releasing
the gate — first-time and retry are just different `context` strings, no branching. `last:
true` pre-fills from whatever just failed, so a retry is a one-field fix.

**Reuse** — `list_saved_logins()` returns every reusable identity (global click-through ones,
plus any already used at the current site) as plain `{title, id, clickThrough,
usedAtThisSite}`; the model reasons about which applies (no type/icon matching — it just
reads `title`) and calls `load_login(title, id)`, no gate, no phone round trip, straight
decrypt. Identities are keyed on `credentialDomain:identifierValue`, not provider type or
originating site, so two UW sites that both redirect through `weblogin.washington.edu`
resolve to one saved identity, not two.

**Agent-created account** — `create_account({title, idField:{name,value}, generateSecrets,
providedSecrets})`, for a site the person has no account on and won't make one for by hand, when
the model is confident none already exists. The model supplies the identifier (an email it knows or
asked for, often a `name+site@…` alias so the account self-labels) and, per secret-shaped field,
a *spec* it read off the page — `{name, minLength?, maxLength?, classes?, allowedSymbols?}` where
`classes` ⊆ `lower/upper/digit/symbol` (default all four), symbols default `!@#$%^&*`, length
default 12–16. `genSecret` (agent.js) generates each value with `crypto.randomInt` — one
guaranteed char per required class, length near the low end, shuffled — and stages the identity
in the same `activeIdentity` slot `ask_user_login` uses, so `type_saved` fills the form
identically. `providedSecrets` is a `{name:value}` map for a field only the person can answer (a
security question) — asked via `ask_user`, passed in so it's typed trusted and saved too. Not
gated behind `unlock_wallet`: nothing from the phone, no existing secret touched. Email
verification is just browsing — the agent opens that inbox in the same browser and reads the
code/link. A rejected secret → call again with an adjusted spec and the same `idField`; the
model relays the site's rule text, never a value, and a fresh call overwrites the slot (no retry
state). The saved entry carries `createdByAgent: true`; shape is otherwise a normal identity, so
reuse works unchanged.

`add_to_wallet({kind})` is the only thing that persists a freshly-collected credential/card —
called once it's confirmed to have actually worked (no error banner right after submitting).
No failure counterpart: if it didn't work, nothing gets called, the model just says what
happened and retries via `ask_user_login`/`load_saved_card`.

**Cards are genuinely zero-knowledge**, not just heading there — the backend, even fully
compromised (real `WALLET_MASTER_KEY`, full filesystem read), cannot decrypt a card. Why this
is possible for cards specifically and not logins: a card is only ever used at a moment that
already needs live human approval (a pre-commit `ask_user`) before money moves, so the decrypt
key can live only on the phone and get invoked at that same approval moment. A login used for
unattended monitoring has no such moment — it has to work with nobody present — so it stays
on the `WALLET_MASTER_KEY` model instead, a real, accepted tradeoff, not a gap to close later.
Mechanism: `phone.js` holds an RSA keypair independent of `WALLET_MASTER_KEY` (private key
wrapped by its own passphrase, never written unwrapped to disk); each card's secrets are
AES-256-GCM encrypted under a random per-card key, which is RSA-OAEP-wrapped to the phone's
public key. `WALLET_MASTER_KEY` still gates the outer file (labels, brand/last4 — which cards
exist), but getting past that only reveals opaque ciphertext; decrypting needs
`phoneUnlockAesKey`, which always prompts live (`askSecret` today — a real
push+biometric mobile flow is a front-end swap on the same keypair-custody model, not a
rebuild). `getCard`/`saveCard` are async to reflect that a real decrypt always means a live
prompt, never cached.

`activeCard` (a decrypted card briefly held in server memory to actually type it) is bounded
by a 60s TTL (`setActiveCard`/`clearActiveCard`) regardless of what the rest of the task does
afterward — the residual exposure window that remains (something has to hold plaintext
locally to drive keystrokes at all) is structural, not a bug; a phone-controlled proxy
driving the CDP session directly for just the typing step would eliminate it entirely, not
built. The `cdpUrl`/CDP channel to the browser (Browser Use Cloud in production) is `wss://`
end to end and never logged/persisted; trusting the hosting infrastructure not to observe
DOM/keystroke data inside its own sessions is an inherent vendor-trust decision either way.

Not built: a real mobile push+biometric flow (terminal prompt stands in for "the phone"
today), multi-user phone-passphrase management, virtual/spend-capped card numbers.

## File workspace (`files.js`)
Per-user flat store so a task can carry a résumé between sites — download it, attach it,
edit it. `list_files` (also the discovery entry point), `upload_file({name, ref|selector})`
(`selector` is what matters for job forms — their file inputs are almost always hidden
`opacity:0` behind a styled button, invisible to the accessibility tree, found with one
`exec_js` DOM query and passed by CSS selector), and `shell({cmd})`. The store is
deliberately dumb: `data/files/<safe userId>/` **is** the file list, name is the key,
`_manifest.json` is best-effort metadata only. Downloads are captured automatically
(`page.on("download")` on every tracked page, including popups) and folded into `list_files`
for the current task without a diff.

`shell` reintroduces general command execution (needed for an open-ended PDF/DOCX toolchain
— `pip install`, run a script, write back) but jailed: cwd is the workspace, the child env is
rebuilt from scratch (no `WALLET_MASTER_KEY`/API keys survive), output capped at 1MB, killed
after 120s, and on macOS run under `sandbox-exec` denying `file-read-data` (contents, not
path metadata — a blanket path-level deny broke Java's classloader) and all writes under
`$HOME` except the workspace subtree. Network is allowed (pip needs it). No jail on Linux yet
(Railway) beyond cwd + stripped env — a real container/nsjail boundary isn't built.

## Long-term memory (`memory.js` + the background writer in `agent.js`)
The assistant's own notebook about the person, plain markdown, in a hidden subtree of the
file workspace (`list_files` skips dotfiles): `<workspace>/.memory/MEMORY.md` (global —
preferences, people, recurring facts) and `<workspace>/.memory/sites/<domain>.md` (per-site —
what was ordered here last time, which login is used, the résumé filename). Single-machine
known gap, same as the workspace itself. Never executed, only read back as prose.

**No memory tools, and nothing on the critical path.** Reading is pure auto-injection: global
memory into every main-agent turn (a `systemLines` block), per-site memory into a thread the
moment it lands — `navigateTo` folds `siteMemoryForUrl(userId, landedUrl)` into its result as
`site_memory` (exact host, then registrable parent, so `order.dominos.com` picks up a
`dominos.com` note).

Writing is a fire-and-forget **memory subagent**. The end of every real reactive main-agent
turn, and every finished thread run, calls `queueMemoryUpdate(userId, {transcript, url?})` —
never awaited, so the spoken reply and the thread's teardown don't wait on it. That spawns a
tiny shell-only agent loop (`runMemoryAgent`, `provider.model`, ≤6 turns) whose one tool is
the jailed `shell` (cwd = the file area). It's told to work like editing code: `cat`/`grep
-n`/`sed -n` to see each file and where a change belongs, then a targeted `sed -i` / `>>` /
here-doc — consolidate, merge dupes, fix stale lines, not blind-append. Global always; the
run's landing domain's site file too when there is one.

**Race-free by construction.** `memoryUpdateInFlight` (a `Set<userId>`) is the lock — a memory
file is only ever touched by one subagent at a time. A second `queueMemoryUpdate` while one
runs doesn't start a parallel subagent: it appends its transcript to the pending context
(capped, nothing dropped) and the in-flight loop picks it up next. Different users touch
different files, so cross-user needs no coordination. Soft caps (`GLOBAL_MEMORY_SOFT_CAP` 12k
/ `SITE_MEMORY_SOFT_CAP` 6k) are in the subagent's instructions, not enforced (oversize is
logged). Card numbers / passwords never go here — that's the wallet.

## Search (`search.js`)
`search({query, numResults})` — web results (title, url, snippet) straight into context, so
the model skips driving a search-engine page. Pluggable behind `SEARCH_PROVIDER` (default
`"exa"`, needs `EXA_API_KEY` — missing key returns a routable error, not a crash). Available
to tasks and tabs, not the main agent.

## Local vs. production browser (`resolvePage` in `tools.js`)
Four paths, tried in this order:

- **`LOCAL_STORAGE_STATE_FILE`** — every task gets its own real, disposable Chrome process,
  seeded with cookies/localStorage from a small storageState snapshot (not a full profile
  copy — copying the real 4.5GB profile per task filled disk outright before doing any real
  work). What makes concurrent local tasks actually independent (Chrome allows one process
  per user-data-dir). The snapshot is a point-in-time capture, not a live link — regenerate
  it with `LOCAL_CDP_URL=http://localhost:PORT node --env-file=.env export-storage-state.js`
  against a real signed-in Chrome any time a session looks stale or signed out (Google
  session cookies rotate periodically even when nothing else changed).
- **`LOCAL_CDP_URL`** (e.g. `http://localhost:9223`) — attach to one already-running Chrome
  you started by hand (`--remote-debugging-port=9223 --user-data-dir=...`). Every task
  shares that one browser process (not real concurrency), and its cookies persist across
  runs — useful for driving one already-logged-in browser directly, or for capturing a
  storageState snapshot from it.
- **`REMOTE_CDP_URL`** (+ `REMOTE_CDP_TOKEN`) — our own self-hosted cloud browser (see
  `cloud-browser/`): one long-lived headful Chromium in a Railway container, DevTools port
  fronted by a token-checked proxy (`cloud-browser/proxy.mjs`), profile dir on a persistent
  volume so cookies/localStorage/IndexedDB survive restarts. Attach-only, same shape as
  `LOCAL_CDP_URL` but remote and authenticated; the token rides in the `Authorization`
  header, never the URL. One container = one browser = one shared context: concurrent tasks
  are separate tabs in it, not isolated sessions. The self-hosted equivalent of the
  Browser Use profile, on a box you can shell into; flat ~$5–10/mo instead of per-session
  metering, at the cost of no CAPTCHA/proxy/stealth infra and no real fan-out.
- **Browser Use Cloud** (production/cloud, the default when no other path is set) — every
  session is a fresh cloud browser (`POST /api/v4/browsers`) bound to this user's persistent
  profile (`getOrCreateProfileId`, cached to `data/browser-use/<userId>.json`), so
  cookies/localStorage carry over between runs. `cdpUrl` (a per-session `<uuid>.cdp.browser-use.com`
  subdomain — itself the only credential, so used once inline and never logged) feeds
  `chromium.connectOverCDP`. Sessions are created with `timeout: 240` (minutes — the API's
  4h max) rather than a short leash, so the agent's own tab lifecycle, not a server idle
  timer, ends a session; a task still running at 4h loses it and a later run reconnects to
  the same profile. `closePage` `PATCH`es `{action:"stop"}` before disconnecting — closing
  CDP alone does not stop the cloud browser, and the stop is what flushes state into the
  profile. `BROWSER_USE_PROXY_COUNTRY` (default `us`) picks the egress country.

For any local path, every task always opens a fresh, dedicated tab (`context.newPage()`),
never `context.pages()[0]` — a real, already-busy profile can have unrelated tabs open, and
grabbing whichever one happens to be first silently hijacks it.

## Mobile app (`ui/`)
Capacitor project, one codebase targeting iOS and Android (`android:allowBackup="false"` in
the Android manifest — Android's Auto Backup would otherwise silently restore an old session
on a fresh install, before the login screen ever renders, bypassing whatever account you
actually meant to use). Plain HTML/CSS/JS in `ui/www/`, no framework.

The live voice client is the **native background service**
(`BroBackgroundService.kt`/`.swift`), not the browser-based `ui/conversation` prototype — it
drives the `/bridge` protocol (`user_message`/`main_reply`, proactive pushes) directly from
the phone, wake-word-armed, always listening, independent of the WebView being foregrounded.
The chat text box still lives in the WebView, but sends through the native layer
(`BroBackground.sendUserMessage`) into the exact same pipeline a spoken utterance uses, not a
second connection — two live sockets registered for the same user would silently steal
replies from each other (`bridge.js`'s socket map is one slot per user, last connection
wins). A debounced "still typing" ping (`BroBackground.typing()` →
`BroBackgroundPlugin.typing` → `BroBackgroundService.sendTypingFromJs`) reaches `agent.js`'s
`markUserActivity`, currently a no-op there (the watchdog it used to feed is gone — see
Missed-tool-call check above) but kept as a call site in case that changes again.

**Two mode toggles** in the topbar (both remembered in `localStorage`, re-asserted to the
service on launch):

- **hands-off** (`setHandsOff`, default on) — INPUT. On: the mic is live (voice transcribed
  and dispatched) and replies are spoken even with the app backgrounded (earbuds). Off:
  `handleSttMessage` returns early, no real audio goes to Deepgram, and nothing is spoken
  while the app isn't foregrounded — for when it's mis-hearing someone else or the phone's
  out of range. Typing still works.
- **text** (`setTextMode`, default off) — OUTPUT. On: `speak()` renders the reply as an
  `agentText` chat message instead of hitting `/tts`. Doesn't touch the mic.

`speak()` = `(!textMode || !fg) && (handsOff || fg)` where `fg` is
`BroBackgroundPlugin.isForegrounded()` — a real visibility flag toggled in the plugin's
`handleOnStart`/`handleOnStop`, not "process alive" (pressing Home flips it false while the
plugin instance lives on). Text mode silences speech only while foregrounded (you can read the
bubble); backgrounded, everything — proactive pushes included — is spoken. The `handsOff`-off +
not-foregrounded case stays fully silent. It **always** mirrors the line to the WebView as
`agentText`, and every
dispatched voice segment is mirrored as `userText` — so `#chatScroll` is the full scrollable
history (voice + typed), persisted to `localStorage` (`bro-chat-log`), shown whenever text
mode is on. Also a standalone page at `GET /text` off the API server (`ui/text/`) — same
`/bridge` + `mainAgentTurn` path, no app build. Android only so far; iOS `speak()` needs the
matching branch.

Sign-in: Google Sign-In (`@capawesome/capacitor-google-sign-in`) or a dev-only no-login path
(`/auth/dev`, gated by `ALLOW_DEV_LOGIN=1` — never set in production) that issues a session
for a fixed shared test account, for local iteration without OAuth friction each rebuild.

**Wake word**: openWakeWord's "hey_jarvis" ONNX model, fully on-device, its own isolated mic
stream and constraints, completely separate from the STT capture stream.

**Turn-taking**: reacts to Deepgram's `speech_final` directly via speculative commit — fires
immediately without stopping the mic, so a false "they're done" just folds into the growing
sentence on the next pause instead of cutting anyone off; only a checkpoint still current
when its reply arrives actually commits. After any reply, the next 20s of speech is heard
without needing the wake word again (a real back-and-forth doesn't require re-triggering
every turn) — directedness during that window is judged by the main agent itself
(`directednessCheckNeeded`), biased toward silently discarding when uncertain (a wrongly-
skipped reply costs nothing; answering into an unrelated conversation is the expensive
failure). A rearmable giveup timer returns to wake-word-only listening if nothing new is
said.

**Style**: every reply is told to talk like a 20-year-old friend texting — a few lines, not
a paragraph, opinionated, casual — and never to expose internal machinery (tasks, tools,
"running in the background") the way a status report would. Voice-only framing is explicit
in the task-agent system prompt too: the person can never see the browser or any screen, so
every question/summary has to describe what's actually there in words, never "does this look
right?" — the one exception is the wallet's own phone-native forms, which really are looked
at and tapped.

## Voice isolation
`SharedMicInput.kt` captures genuine stereo (two physical mics) and already computes a live
inter-channel level difference for wake-trigger proximity gating. `SpatialVoiceMask` extends
that into continuous per-frequency-band suppression: a small in-place FFT splits each ~16ms
hop into log-spaced bands, and for each band maps that instant's unsigned level difference
through a sigmoid into a 0-1 gain (dominant-mic content passed through, roughly-equal-loudness
content — someone else talking nearby — turned down), applied to the mono downmix before
both wake-word detection and STT capture. No model, no enrollment, no per-speaker identity —
can't distinguish two voices arriving from the same direction, an accepted gap — but adds
negligible compute (~0.3% of the real-time budget on desktop-JVM, comfortable headroom even
on a slower ARM target).

## Config
`.env` (gitignored) needs `DEEPSEEK_API_KEY` (default provider) or `XAI_API_KEY`
(`MODEL_PROVIDER=grok`), `WALLET_MASTER_KEY` (any long random string), and either
`BROWSER_USE_API_KEY` (cloud browser, the default) or a local browser path (see above). Optional:
`EXA_API_KEY` (search), `LOCAL_STORAGE_STATE_FILE`/`LOCAL_CDP_URL` (local dev),
`REMOTE_CDP_URL`+`REMOTE_CDP_TOKEN` (self-hosted cloud browser, `cloud-browser/`), `PORT`/
`UI_BRIDGE_PORT` (server listen port — `PORT` wins, it's the PaaS convention), `ALLOW_DEV_LOGIN=1`
(dev-only no-login route, never in production).

## Known gaps
- No mobile push+biometric flow for wallet approvals yet (terminal prompt stands in).
- Login/identity secrets stay on the `WALLET_MASTER_KEY` model by design (see Wallet above)
  — not a gap to close, a deliberate scope boundary for unattended access.
- `checkpoint`-kind pending items go through the same missed-tool-call check as real
  questions — an owner legitimately waiting on a tab could in principle get checked as if
  it forgot something; excluding that kind is deferred, not built.
- No real sandbox on Linux (Railway) for the `shell` tool beyond cwd + stripped env.
- Parallel tabs interleave terminal output, so a CLI question mid-run is hard to answer
  (only matters for the direct-CLI dev path, not the phone/server path).
- Not re-verified live against a real SSO flow recently.
