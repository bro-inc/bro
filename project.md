# Project: browser-agent

## Overview
A tool-use agent that drives a live browser through five primitives, calling either
DeepSeek (`deepseek-v4-flash`, the default — cheaper and faster) or Grok (`grok-4.5`)
as the brain via their OpenAI-compatible APIs, switchable with `MODEL_PROVIDER=deepseek|grok`
in `.env`: `navigate` (real `page.goto`, actually waits for load),
`snapshot` (dump the page's accessibility tree to a file — small results also come back
inline), `diff` (compare two snapshot files, ignoring ref-renumbering noise), `grep`
(the only way to explore a large snapshot file — no general bash, to limit blast radius
from prompt injection in scraped page content), and `exec_js` (run JS against a ref from
a grep match, or page-level; supports `frame` for iframe content). Content never
round-trips through the model's context except what grep or exec_js explicitly return.

`typeText`/`clickRef` (real CDP-level keystrokes/clicks, indistinguishable from a human)
exist in `tools.js` but are intentionally not wired into `agent.js` as model-facing tools
— synthetic `exec_js` events (value set + dispatched `input`/`keydown` +
`form.requestSubmit()` fallback) have been enough for every case hit so far, including
sites that reject purely-synthetic single-event input. `typeText`'s real-keystroke path is
reused internally by the credential/card tools below, where trusted input matters more.

Five more tools handle logins, payments, and human-in-the-loop gates: `type_saved({fields:
[{ref, field}, ...]})` takes one or more `{ref, field}` pairs in a single call (a batch of
one is just one) and types each saved credential/card value straight into its field via
real keystrokes — the value never becomes a string the model wrote or read, and each field
is redacted in every later snapshot. Real keystrokes are inherently sequential/per-element
(no such thing as one trusted browser operation that fills 8 fields at once), so batching
only collapses the tool-call round trip, not the underlying keystrokes — it still does N
real click+type operations, just from one model turn instead of N. Returns a per-field
ok/error outcome rather than failing the whole call on the first miss, so a stale ref or a
popup stealing focus only needs that one field re-snapshotted and retried, not the whole
form re-typed. `load_saved_card()` always shows a picker (even with one card saved, or
none) so a card can be selected, added, or the flow cancelled, before any card field is
used. `list_saved_fields()` is a discovery call so the model doesn't have to guess what's
saved. `ask_user({questions})` asks a batch of plain-text questions in the terminal.
`request_confirmation({summary})` is a general pre-commit gate (Book/Pay/Submit/Confirm/
Send, not just payments) — declining stops the task.

## Current State
Working, run repeatedly against real sites (Fandango showtime/seat lookups) and, for the
wallet, a local test harness (fake login + checkout page) — verified end to end: saved
credentials resolve and type correctly, the always-shown card picker works, all six card
fields fill via `type_saved`, `request_confirmation` gates the final Pay click, and no
plaintext secret appears anywhere in a snapshot, a log line, or the model's context at any
point. Needs `DEEPSEEK_API_KEY` (default provider) or `XAI_API_KEY` (if
`MODEL_PROVIDER=grok`), `WALLET_MASTER_KEY` (any long random string — encrypts the
wallet), plus either `BROWSERBASE_API_KEY`+`BROWSERBASE_PROJECT_ID` or `LOCAL_CDP_URL`
(see below), in `.env` (gitignored), plus `npm install`.

Can drive either a fresh Browserbase session or a real local Chrome profile — set
`LOCAL_CDP_URL` (e.g. `http://localhost:9223`) to attach to a Chrome instance launched
against `chrome-profile-copy/` (real logins/cookies/geolocation), started with:
`Google Chrome --remote-debugging-port=9223 --user-data-dir=.../chrome-profile-copy --no-first-run --no-default-browser-check`.
That profile's cookies persist across runs — a prior run's location/site-state can leak
into the next one (seen with Fandango's zip cookie carrying over between tasks).

The wallet (`wallet.js`) is local-only, single-user right now (`WALLET_MASTER_KEY`
directly derives the encryption key — no per-user derivation yet). One encrypted file,
`data/wallet/wallet.enc.json` (gitignored), AES-256-GCM, scrypt-derived key. Two
namespaces: `sites` (keyed by domain — a login's `authMethod` is `"password"`, stored
here, or `"google"`, a label pointing at a linked account that isn't wired to anything
yet) and `cards` (keyed by a label you choose, since a card is reused across sites, not
scoped to one). New cards are validated at entry (Luhn checksum, expiry not already past,
CVV length matched to detected brand, zip format) the same way a password manager does —
typo-catching only, not proof the card is real/active/funded. No `type="password"` guard
on which fields `type_saved` will type into (removed by design — the risk direction is a
page faking a field as a credential target, not the tool typing into the wrong one; a
redaction pass in `takeSnapshot` still independently blanks any live
`input[type="password"]` regardless of which tool touched it, as defense in depth on top
of the tracked-ref redaction). `type_saved` resolves username/password independently per
field, not as a pair — a progressive-disclosure login form (email first, password only
revealed after that's submitted) asks for these across two separate calls on two different
page states; each call only prompts for/saves the one field it's responsible for
(`saveSiteField`, merged into whatever's already saved for that site), never forcing both
up front.

Before ever calling `type_saved` for username/password on a site with no saved login, the
system prompt tells the model to check whether the page also offers other sign-in methods
(Google/Apple/Facebook) and call `ask_user` first if so, rather than defaulting to
email/password just because that's the field it happened to see — verified live against a
page offering all four: it asked which one before touching any field. No code-level gate
backs this up (e.g. a y/n confirmation in the terminal before the first-ever prompt) — this
is a deliberate bet that the prompt instruction alone is enough, not a gap that's been
missed. Same pattern applied to payment: the prompt tells the model to `ask_user` whether
to use an already-on-file payment method or add one from the wallet, if the checkout shows
both, before calling `load_saved_card`.

Deferred, not forgotten: Google/Apple/Facebook OAuth automation (no password field to
intercept; `type_saved` tells the model to stop and report instead of guessing) — the
`WalletUpdates` branch on `imaginary-friends` already prototyped the intended shape
(a dedicated Browserbase Context per linked Google account, a human authenticates it once
via the live-view URL, the persisted session becomes the credential from then on — no
Google password ever stored) but that's Browserbase-specific and not ported here yet,
since this repo is being validated locally first. Multi-account routing (e.g. "check my
school Gmail" picking the right linked account from task intent, not a fixed per-site
mapping) is explicitly parked until after the base ships.

## Architecture
- `tools.js` — `navigateTo`, `takeSnapshot`, `diffSnapshots`, `runGrep`, `execJs`,
  `typeText`, `clickRef`, `typeSecret` (real-keystroke path for wallet-resolved values,
  marks the ref sensitive), `currentUrl`, and browser session lifecycle (one Playwright
  page per taskId, closed when the task finishes). `takeSnapshot` redacts before returning.
  Primary path: any ref marked sensitive via `typeSecret` — matched on the ref alone, not on
  the line's accessible role, so a field the wallet filled is redacted no matter what role
  the page happens to expose it under (a real bug initially: the redaction regex required
  the line to say "textbox"/"searchbox" before even checking if the ref was tracked, so a
  card field rendered under a different role, e.g. a custom `combobox`-styled input, silently
  skipped redaction — caught by testing that exact case, not by inspection). Backstop path:
  any ref that resolves live to a real `input[type="password"]` regardless of who typed into
  it — confirmed directly against Playwright's `ariaSnapshot`, which returns live input
  values verbatim (dots/masking are a rendering-only browser affordance the accessibility
  tree ignores). The line-matching regex uses `[^\n]*`/`[ \t]*` rather than `.`/`\s*` — `\s`
  matches newlines, which let a parent line with no value of its own (e.g. a plain container
  marker ending in `:`) swallow the entire next line, including its own ref, into what looked
  like the first line's "value" — also caught by testing, not by inspection.
- `wallet.js` — the encrypted store described above, plus the Luhn/expiry/CVV/zip
  validators.
- `prompts.js` — terminal I/O for everything that needs a real human: `askPlain`,
  `askSecret` (masked, real TTY only), `askChoice` (numbered picker, always includes
  "add new"/"cancel"), `askYesNo`, `collectNewCard` (the validated new-card flow). Reads
  all of piped/non-TTY stdin up front rather than calling `readline.question()`
  sequentially — a real Node quirk otherwise silently closes the interface between two
  calls on non-TTY input (hit directly during testing), unlike a real terminal session
  which never sends early EOF.
- `agent.js` — the tool-call loop against the configured provider, with console logging of
  every tool call and result (never the resolved secret value itself) so a run can be
  watched live in the terminal (`node agent.js "<prompt>"`). Tracks which card is active
  per task (`load_saved_card` sets it, `type_saved`'s card-field branch consumes it).
- Snapshots write to `snapshots/*.txt` (gitignored, not persisted beyond local disk).
