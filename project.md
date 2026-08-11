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

For `LOCAL_CDP_URL` specifically, every task always opens a fresh, dedicated tab
(`context.newPage()`), never `context.pages()[0]` — confirmed directly that a real,
already-busy profile (dozens of unrelated tabs open) makes `pages()[0]` grab whichever tab
happened to be first, not the intended one, silently hijacking it. Also confirmed directly:
closing that connection at the end of a task (`closePage`) only disconnects Playwright's
remote session — it does not close the real browser or any other tab, including the one
the task itself opened, which is left sitting open afterward rather than auto-closed
(minor, not yet cleaned up).

The wallet (`wallet.js`) is local-only, single-user right now (`WALLET_MASTER_KEY`
directly derives the encryption key — no per-user derivation yet). One encrypted file,
`data/wallet/wallet.enc.json` (gitignored), AES-256-GCM, scrypt-derived key. Two
namespaces: `sites` (keyed by domain) and `cards` (keyed by a label you choose, since a
card is reused across sites, not scoped to one). New cards are validated at entry (Luhn
checksum, expiry not already past, CVV length matched to detected brand, zip format) the
same way a password manager does — typo-catching only, not proof the card is real/active/
funded. No `type="password"` guard on which fields `type_saved` will type into (removed by
design — the risk direction is a page faking a field as a credential target, not the tool
typing into the wrong one; a redaction pass in `takeSnapshot` still independently blanks
any live `input[type="password"]` regardless of which tool touched it, as defense in depth
on top of the tracked-ref redaction).

`type_saved` never prompts a human itself — it's pure resolve-and-type, and errors telling
the model which tool to call first if a field isn't saved yet. Asking for a missing
credential lives entirely in `ask_user`'s `secret_fields` option (an array of field names —
`username`/`password`, same names `type_saved` uses): collects and saves whichever aren't
already saved for the current site, masked input, skips silently if already there, and
returns only ok/error per field — the value itself is never returned to the model. This
also resolves username/password independently per field, not as a pair — a
progressive-disclosure login form (email first, password only revealed after that's
submitted) asks for these across two separate `ask_user` calls on two different page
states; each call only collects/saves the field it's responsible for (`saveSiteField`,
merged into whatever's already saved for that site), never forcing both up front. Verified
live: `list_saved_fields` reports nothing saved, `ask_user({secret_fields:
["username","password"]})` collects and saves both (returning only `ok: true`, no values),
then `type_saved` fills both fields having never itself touched the terminal.

Google/Apple/Facebook sign-in is **not** treated as unsupported — "Continue with Google" is
just a button, clicked like any other. If that flow lands on a password field, it's on the
provider's own domain (e.g. `accounts.google.com`), which resolves as a completely separate
`sites` entry via the same domain-keyed mechanism as any other login — a Google password is
just another wallet entry, no Browserbase-Context-linking or OAuth-specific machinery
needed. An account picker showing an already-signed-in email is a click, not a credential.
The only real stop condition is something genuinely out-of-band that can't be clicked or
typed through — an OTP/verification code, a CAPTCHA. Each `sites` entry carries an
`authMethod` — a pure routing hint (the literal button label read off the page, e.g.
`"Continue with Google"`, or `"password"` for a plain email/password form), never a gate,
and never drawn from a fixed provider list: `ask_user`'s `login_type_options` (see below)
persists whatever exact label was on the page via `saveSiteAuthMethod`, and next run the
model matches that string against whatever's currently on screen itself.

`ask_user` doubles as the sign-in-method picker via an optional `login_type_options` field
— when a site's login page offers more than one way in and no method is saved yet, passing
the exact button labels renders a numbered picker (never freeform, so the saved authMethod
can't end up as a typo or a misdirected sentence — an earlier real failure: a live DoorDash
run had the model default straight to email/password without ever considering the visible
Google/Facebook/Apple options, and separately, the terminal's plain-text prompt would have
silently accepted "continue with google for me" as a literal username had the run
continued) and auto-persists the pick, so it's asked once per site, not every run —
verified live: first run asked and saved "Continue with Google," a second run against the
same site matched that saved hint against the live page and skipped the question entirely.
The system prompt itself carries almost none of this — it was trimmed down to one sentence
(never type a credential via exec_js, since a snapshot would leak it straight back) once the
tool descriptions turned out to already say the rest: which tool to call when, when to ask,
what to do on a payment page. One-time codes work out purely from the tool schemas, with no
explicit instruction needed — `secret_fields`' enum only accepts `"username"`/`"password"`,
and `type_saved` has no OTP field either, so an OTP is structurally unresolvable by anything
but a plain `ask_user` question; nothing has to tell the model that. Verified live with the
prompt this short: the login-method picker still fires correctly on a multi-option page, and
the model clicks whichever OAuth option is chosen immediately, no hesitation.

Deliberately deferred: per-account keying. Every `sites` entry assumes one login per
domain, which breaks down if someone has two Google accounts — `accounts.google.com` can
only hold one saved credential today, not one per email. Real gap, but additive later, not
a blocker — same category as multi-account Gmail routing from task intent ("check my
school email"), parked until after the base ships.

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
  `askSecret` (masked, real TTY only — `WALLET_UNMASKED=1` skips masking entirely for
  testing with a fake card, falling straight through to `askPlain`), `askChoice` (numbered
  picker, always includes
  "add new"/"cancel"), `askYesNo`, `collectNewCard` (the validated new-card flow). Reads
  all of piped/non-TTY stdin up front rather than calling `readline.question()`
  sequentially — a real Node quirk otherwise silently closes the interface between two
  calls on non-TTY input (hit directly during testing), unlike a real terminal session
  which never sends early EOF. `askSecret`'s raw-mode keystroke reader iterates each
  incoming chunk character by character rather than treating a whole chunk as one
  keystroke — a real gap the piped-stdin test path never exercised (that hits the
  non-TTY branch instead), only caught once a real terminal was used: pasting a card
  number delivers the whole string, often with a trailing newline, as one multi-character
  chunk, and treating that as a single "character" silently swallowed the paste with
  nothing ever resolving. Verified directly against a simulated multi-character paste and
  against normal one-keystroke-at-a-time typing/backspace, both correct.
- `agent.js` — the tool-call loop against the configured provider, with console logging of
  every tool call and result (never the resolved secret value itself) so a run can be
  watched live in the terminal (`node agent.js "<prompt>"`). Tracks which card is active
  per task (`load_saved_card` sets it, `type_saved`'s card-field branch consumes it).
- Snapshots write to `snapshots/*.txt` (gitignored, not persisted beyond local disk).
