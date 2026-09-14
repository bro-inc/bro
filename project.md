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
  auto-read into every turn, written in the background by a small subagent after each
  conversation/task. No memory tools; nothing on the critical path.
- **File workspace** (`files.js`) — a per-user folder so a thread can carry a résumé/file
  between sites; a jailed `shell` tool for anything that needs a real script (PDF/DOCX edits).
- **Search** (`search.js`) — web results straight into context (Exa), so a thread skips
  driving a search engine by hand.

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
