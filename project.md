# Project: browser-agent

## Overview
A tool-use agent (Grok via xAI's OpenAI-compatible API) that drives a live browser
through five primitives: `navigate` (real `page.goto`, actually waits for load),
`snapshot` (dump the page's accessibility tree to a file — small results also come back
inline), `diff` (compare two snapshot files, ignoring ref-renumbering noise), `grep`
(the only way to explore a large snapshot file — no general bash, to limit blast radius
from prompt injection in scraped page content), and `exec_js` (run JS against a ref from
a grep match, or page-level; supports `frame` for iframe content). Content never
round-trips through the model's context except what grep or exec_js explicitly return.

`typeText`/`clickRef` (real CDP-level keystrokes/clicks, indistinguishable from a human)
exist in `tools.js` but are intentionally not wired into `agent.js` — synthetic
`exec_js` events (value set + dispatched `input`/`keydown` + `form.requestSubmit()`
fallback) have been enough for every case hit so far, including sites that reject
purely-synthetic single-event input.

## Current State
Working, run repeatedly against real sites (Fandango showtime/seat lookups). Needs
`XAI_API_KEY` and either `BROWSERBASE_API_KEY`+`BROWSERBASE_PROJECT_ID`, or
`LOCAL_CDP_URL` (see below), in `.env` (gitignored), plus `npm install`.

Can drive either a fresh Browserbase session or a real local Chrome profile — set
`LOCAL_CDP_URL` (e.g. `http://localhost:9223`) to attach to a Chrome instance launched
against `chrome-profile-copy/` (real logins/cookies/geolocation), started with:
`Google Chrome --remote-debugging-port=9223 --user-data-dir=.../chrome-profile-copy --no-first-run --no-default-browser-check`.
That profile's cookies persist across runs — a prior run's location/site-state can leak
into the next one (seen with Fandango's zip cookie carrying over between tasks).

## Architecture
- `tools.js` — `navigateTo`, `takeSnapshot`, `diffSnapshots`, `runGrep`, `execJs`,
  `typeText`, `clickRef`, and browser session lifecycle (one Playwright page per
  taskId, closed when the task finishes).
- `agent.js` — the tool-call loop against Grok, with console logging of every tool call
  and result so a run can be watched live in the terminal (`node agent.js "<prompt>"`).
- Snapshots write to `snapshots/*.txt` (gitignored, not persisted beyond local disk).
