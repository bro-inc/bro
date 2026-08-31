# Project: browser-agent

## Overview
A tool-use agent that drives a live browser through five primitives, calling either
DeepSeek (`deepseek-v4-flash`, the default — cheaper and faster) or Grok (`grok-4.5`)
as the brain via their OpenAI-compatible APIs, switchable with `MODEL_PROVIDER=deepseek|grok`
in `.env`: `navigate` (real `page.goto`, actually waits for load),
`snapshot` (dump the page's accessibility tree to a file — small results also come back
inline), `diff` (compare two snapshot files, ignoring ref-renumbering noise), `grep`
(the way to explore a large snapshot file — snapshot content itself never reaches the model
except through grep/exec_js, to limit blast radius from prompt injection in scraped page
content), and `exec_js` (run JS against a ref from
a grep match, or page-level; supports `frame` for iframe content). Content never
round-trips through the model's context except what grep or exec_js explicitly return. The
one place general command execution does exist — `shell`, for editing résumés/documents — is
jailed to the per-user file workspace and can't read anything else (see the File workspace
section). Two more sub-agent tools: `search` (web results straight into context, pluggable
provider — see Search) and `spawn_parallel` (fan work out to concurrent child agents, each with
its own tab — see Parallel child agents).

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
form re-typed. `load_saved_card()` and `load_login({providers})` always show a picker (even
with one saved option, or none) so a card/identity can be selected, added, or the flow
cancelled, before any field is used — there's no separate discovery call, the picker itself
is the discovery mechanism for both. `ask_user({questions})` asks a batch of plain-text
questions over `bridge.js`'s `/bridge` round trip — quantities, dates, which linked account,
a one-time code, or anything else that isn't a login/payment method (those go through
`load_login`/`load_saved_card` instead); `ui/conversation` speaks these and answers them by
voice (see its own section below). `request_confirmation({summary})` is a general pre-commit
gate (Book/Pay/Submit/Confirm/Send, not just payments) — declining stops the task.

`runTask` (`agent.js`) is a plain single-task-flow: run the tool loop until `end_task` (or a
bare no-tool-call reply, treated the same) produces a real result, close the browser
session, return it. No task registry, no pause/resume, no kill-mid-task mechanism — a
`tasks.js`-based registry plus a whole separate "communicator" layer (a second LLM loop
deciding whether a spoken utterance was directed/complete, rewording replies for speech,
proactively announcing finished tasks) used to sit on top of this; both were deleted outright
in favor of the simpler, already-verified turn-taking built in `ui/conversation` — see that
section for why, and for what replaced each piece.

What we're building towards: a hands-free wearable — always-listening, voice-in/voice-out,
no screen to look at. The phone app (`ui/`) is just the prototype for that, not the end
target — every voice-interaction decision there should be judged against "does this make
sense on a wearable with no screen," not "does this make sense as a phone app."

## Current State
Card/payment flow: working, run repeatedly against real sites (Fandango showtime/seat
lookups) and, separately, a local test harness (fake login + checkout page) — verified end
to end: saved credentials resolve and type correctly, the always-shown card picker works,
all six card fields fill via `type_saved`, `request_confirmation` gates the final Pay
click, and no plaintext secret appears anywhere in a snapshot, a log line, or the model's
context at any point.

Card storage is genuinely zero-knowledge now, not just moving toward it (goal: prove
1Password-grade trust for putting a real card in). The core problem, thought through
explicitly rather than assumed away: true zero-knowledge (server never *can* decrypt) is
structurally incompatible with a scheduled/unattended task, since decrypt capability has to
live somewhere reachable by automation if no human's device is present when it fires —
that's not an engineering gap, it's a hard tradeoff. The resolution: cards specifically CAN
be zero-knowledge, because a card is only ever used at a moment that already needs live
human approval before money moves (`request_confirmation`) — so the decrypt key can live
only on the user's phone and get invoked at that same approval moment, never held by the
backend at rest. Logins used for pure unattended browsing/monitoring (no purchase) can't get
this — they have to work with nobody present — so they stay on a separate, narrower-scoped
model (KMS-backed, audited, per-task-scoped access), not attempted yet.

An earlier version of this (per-card AES encryption, still keyed off `WALLET_MASTER_KEY`)
looked like progress but wasn't, really — worth recording why, since it was a real
misjudgment: the backend already had a procedural gate (`load_saved_card`'s picker,
`resolveLoadSavedCard` in `agent.js`), and per-card encryption only narrowed what was
exposed in memory at a given instant. It didn't change WHO could decrypt — the same process
holding `WALLET_MASTER_KEY` could call `getCard()` for any label at any time, gate or not
(confirmed directly — the verification scripts for that step did exactly this, bypassing the
picker entirely). The picker was never a security boundary, only a UI convention; nothing
about encryption granularity fixes that.

What actually fixes it, built and verified: `phone.js` holds a separate RSA keypair whose
private key is wrapped by its own passphrase — structurally independent from
`WALLET_MASTER_KEY`, never stored in `.env` or anywhere the backend reads on its own. Card
secrets use hybrid encryption (`encryptCardSecret`/`decryptCardSecret` in `wallet.js`): a
random per-card AES-256-GCM key encrypts the real fields, and that small AES key is
RSA-OAEP-wrapped to the phone's public key. `WALLET_MASTER_KEY` still gates the outer wallet
file (labels, `brand`/`last4`, which cards exist), but getting past that only ever reveals
opaque ciphertext — decrypting requires `phoneUnlockAesKey`, which always prompts live for
the phone passphrase (`askSecret`, currently the same terminal used for everything else —
a real push+biometric mobile flow is a front-end swap on top of this same keypair-custody
model later, not a rebuild of it). `getCard`/`saveCard` are async now to reflect that a real
decrypt always means a live prompt, no synchronous/cached path exists.

Verified directly, not just claimed: saved a card (triggers first-time phone keystore
setup), decrypted it with the correct passphrase (succeeds), decrypted with the wrong
passphrase (fails cleanly — "Wrong phone passphrase — card use denied"), and — the actual
proof — simulated a fully compromised backend with real `WALLET_MASTER_KEY` and full
filesystem read access to both `data/wallet/` and `data/phone-keystore/`: it can read
`brand`/`last4` (fine, always could) but cannot derive the card's AES key or unwrap the
phone's private key by any means, because that key was never related to `WALLET_MASTER_KEY`
at all. Confirmed the attempt fails on the auth tag, not just "the UI doesn't offer this
path" — the ciphertext is genuinely opaque without the phone passphrase.

Not done: an actual mobile app / push-notification + biometric flow (currently a terminal
`askSecret` prompt stands in for "the phone"); multi-card/multi-user phone-passphrase
management if this ever serves more than one person; and the login/identity side still uses
the older `WALLET_MASTER_KEY`-only model by design (unattended browsing needs to work with
nobody present, so it can't get this same treatment — see PROVIDERS/`load_login` above).

Two more real gaps identified and reasoned through (the phone unlocking a card is not the
end of the exposure — the backend still momentarily holds the plaintext to actually type it,
since something has to hold the value locally to drive Browserbase's CDP keystroke commands
at all; that part is structurally unavoidable given this architecture, not a bug):

- **Server ↔ Browserbase channel**: verified directly — `connectUrl` is `wss://` (TLS), the
  REST API (`sessions.create`) is `https://api.browserbase.com` by SDK default, and
  `connectUrl` is used exactly once inline in `tools.js`, never logged/persisted/returned to
  the model. Passive interception isn't a real risk here. Two things that remain true but
  aren't "fixed" by anything in this codebase: that URL is a bearer credential (whoever has
  it can join the live session — has to stay un-logged as the code evolves, not
  self-enforcing), and Browserbase's own infrastructure runs the actual browser process, so
  trusting them not to observe DOM/keystroke data inside hosted sessions is an inherent
  vendor-trust decision, not something engineerable away.
- **Card residency window in server memory**: this WAS a real bug, now fixed.
  `activeCard` (`agent.js`) previously only got cleared in `runTask`'s `finally` — meaning a
  card unlocked early in a task stayed in server memory for however long the *rest* of the
  task took, possibly many more turns/minutes, not just the few seconds needed to fill six
  fields. `setActiveCard`/`clearActiveCard` now bound this to a fixed `CARD_TTL_MS` (60s)
  regardless of what else the task does afterward — verified the timer mechanism directly
  (present immediately, still present before TTL, gone after). This bounds the exposure, it
  doesn't eliminate it — the only way to eliminate it entirely would be the phone (or a
  phone-controlled proxy) driving the CDP session directly for just the typing step, never
  handing plaintext to this backend at all; that's a real architectural option for later, not
  built. For the exposure that remains, a merchant-locked/spend-capped virtual card number
  (issuer-enforced, not app-enforced) is still the strongest available mitigant, discussed
  but not implemented.

Login flow: rebuilt around `load_login`/identities (see below). The wallet layer
(`saveIdentity`, `linkIdentityToSite`, `describeIdentity`, `listIdentitiesByType`) is
verified directly (same identity reused across two sites without retyping the secret,
per-site default resolves correctly). Two real live runs against Uber/Google surfaced three
bugs, all fixed since — none re-verified live yet, that's the next real test:

1. The model guessed provider type `"password"` off a page that only showed a single
   identity field + Continue, before any password field was actually visible — Uber's real
   flow decides password vs. OTP only on the next screen. `load_login`'s tool description
   now tells the model not to commit to `"password"` until a password field is actually on
   screen.
2. That same ambiguous field ("Enter phone number or email") was being forced into
   `email_otp` even when the value was a phone number — a real UX complaint (the picker
   showed "email code" for what might be a phone login). Added `phone_otp` as its own
   `PROVIDERS` entry, labeled plainly ("Email" / "Phone number", not the OTP mechanism).
   The full "don't guess password too early" paragraph was cut down to trust the model to
   pass every plausible option and let the picker sort it out — but that regressed live: the
   model (DeepSeek) went right back to guessing `"password"` for a bare "phone number or
   email" + Continue field with no password input anywhere on screen. Trusting it fully
   didn't hold up in practice, so one clause is back (not the paragraph): `"password"` means
   an actual password field is visible right now, a bare identity field with just a
   Continue/Next button isn't one yet.
3. Picking "Continue with Google" then typing the Google password/email typed them straight
   into the *original* site's own form instead of ever clicking through, because
   `load_login`'s confirmation message didn't say where those fields actually belonged.
   Fixed with a `clickThrough` flag on `PROVIDERS` (true for every OAuth-style + `sso`
   entry) and a branched message (`loginResultMessage` in `agent.js`) that explicitly
   sequences "click this button first, only type on the page it lands on" for those
   providers, vs. "type directly here" for `password`. This bug also had a root cause one
   layer down in `tools.js`: Google's sign-in opened a genuinely new browser tab/window, and
   the click-through fix above would have kept targeting the original, now-stale tab either
   way. `tools.js` tracked exactly one `Page` per task with no popup awareness at all —
   fixed with `page.on("popup", ...)` tracking (page-scoped deliberately, not
   context-level — the LOCAL_CDP_URL context is the real shared browser profile, and a
   context-level listener would reassign the task's active page for a popup opened by a
   totally unrelated tab), including reverting back to the opener when the popup closes
   itself (Google's common pattern on successful sign-in). This is also what makes "click
   whichever already-signed-in Google account" actually reachable — that click was always
   supposed to just work as plain browsing, but had nothing to click on since the popup
   wasn't tracked at all.

Needs `DEEPSEEK_API_KEY` (default provider) or `XAI_API_KEY` (if `MODEL_PROVIDER=grok`),
`WALLET_MASTER_KEY` (any long random string — encrypts the wallet), plus either
`BROWSERBASE_API_KEY`+`BROWSERBASE_PROJECT_ID` or `LOCAL_CDP_URL` (see below), in `.env`
(gitignored), plus `npm install`. Optional: `EXA_API_KEY` for the `search` tool (see Search
below — without it `search` just returns an error the agent routes around).

Three ways to get a browser, tried in this order (`resolvePage` in `tools.js`): `LOCAL_CHROME_PROFILE_DIR`
(local testing, the default now for running multiple tasks at once — see below), `LOCAL_CDP_URL`
(attach to one already-running Chrome), or Browserbase (production/cloud).

`LOCAL_CHROME_PROFILE_DIR=./chrome-profile-copy` gives every task its own real, separate Chrome
process — a throwaway copy of that seed profile directory (real logins/cookies/geolocation),
launched fresh via Playwright's `launchPersistentContext` rather than attaching to one shared
already-running browser. This is what makes "multiple agents work at once" actually true locally:
Chrome only allows one process per user-data-dir, so tasks sharing one `LOCAL_CDP_URL` browser were
really just N tabs in the same session, not independent ones. Each copy lives in a per-task temp
dir, deleted in `closePage`'s cleanup once the task ends — the seed directory itself is never
written to, so it stays a clean template across runs.

`LOCAL_CDP_URL` (e.g. `http://localhost:9223`) is the older path — attach to one Chrome instance
you started by hand against a fixed profile dir:
`Google Chrome --remote-debugging-port=9223 --user-data-dir=.../chrome-profile-copy --no-first-run --no-default-browser-check`.
Still useful for driving one already-open, already-logged-in browser directly, but that profile's
cookies persist across runs — a prior run's location/site-state can leak into the next one (seen
with Fandango's zip cookie carrying over between tasks) — and every task shares that one browser
process, so it's not the right choice for testing real concurrency.

Browserbase sessions are no longer one-shot — every session now runs against one persistent
Browserbase Context (`getOrCreateContextId` in `tools.js`), the cloud equivalent of
`chrome-profile-copy/`: cookies/localStorage/IndexedDB carry over between runs instead of
starting cold each time, so a login done once (e.g. Google) doesn't have to happen again on
a later session. Context ID is created lazily on first real Browserbase use and cached to
`data/browserbase/context.json` (gitignored) — single-user for now, same posture as
`WALLET_MASTER_KEY`; per-user context provisioning is the multi-tenant version of this,
same shape as the wallet's already-known single-user gap. `closePage` requests a clean
release (`sessions.update(id, {status: "REQUEST_RELEASE"})`) before disconnecting, not just
a raw CDP disconnect, specifically so Browserbase actually flushes state into the Context
rather than relying on idle-timeout cleanup — verified directly: two separate task runs
reused the exact same context ID (no new one created), and both sessions showed `COMPLETED`
via `bb.sessions.list()` right after, not left dangling.

Real login into this persistent context (e.g. signing into a Google account so future
sessions skip that step entirely) has to be done by a real terminal session, not this one —
`ask_user`/`load_login`'s email/password prompts need an actual human typing at a real TTY;
non-interactive invocations here just read empty piped input and auto-cancel any picker.
Run `LOCAL_CDP_URL= node --env-file=.env agent.js "go to accounts.google.com and sign in to
my Google account"` directly in your own terminal (the leading `LOCAL_CDP_URL=` override
forces this specific run onto Browserbase despite it being set in `.env` for local dev) —
whatever you log into that way persists in the Context for every future Browserbase session
without needing to log in again.

For `LOCAL_CDP_URL` specifically, every task always opens a fresh, dedicated tab
(`context.newPage()`), never `context.pages()[0]` — confirmed directly that a real,
already-busy profile (dozens of unrelated tabs open) makes `pages()[0]` grab whichever tab
happened to be first, not the intended one, silently hijacking it. `closePage` now closes its
task's tab explicitly (`page.close()`) before disconnecting Playwright's remote session — under
`LOCAL_CDP_URL` that `page.close()` is the only thing that removes the tab, since disconnecting
alone leaves it (and every `spawn_parallel` child's tab) open in the real browser. Other
unrelated tabs in the profile are of course untouched.

The wallet (`wallet.js`) is local-only, single-user right now (`WALLET_MASTER_KEY`
directly derives the encryption key — no per-user derivation yet). One encrypted file,
`data/wallet/wallet.enc.json` (gitignored), AES-256-GCM, scrypt-derived key. Three
namespaces: `identities` (global, keyed by `"type:identityValue"` — e.g.
`"google_oauth:name@gmail.com"` — not by domain, since a sign-in method is reused across
sites the same way a card is), `siteLogins` (keyed by domain, a thin pointer holding which
identity keys have been used at that site and which one is the default — no credential data
lives here), and `cards` (keyed by a label you choose, unchanged). This un-defers what used
to be a known gap: two Google accounts used to fight over one `accounts.google.com` slot;
now they're just two `identities` rows, and any site can point its default at either one.
New cards are validated at entry (Luhn checksum, expiry not already past, CVV length
matched to detected brand, zip format) the same way a password manager does —
typo-catching only, not proof the card is real/active/funded. No `type="password"` guard on
which fields `type_saved` will type into (removed by design — the risk direction is a page
faking a field as a credential target, not the tool typing into the wrong one; a redaction
pass in `takeSnapshot` still independently blanks any live `input[type="password"]`
regardless of which tool touched it, as defense in depth on top of the tracked-ref
redaction).

`PROVIDERS` (in `wallet.js`) is a small hardcoded table — logo, `identityFields`,
`secretFields` — for the handful of branded sign-in methods (`password`, `google_oauth`,
`apple_oauth`, `github_oauth`, `microsoft_oauth`) plus two generic-icon fallbacks that cover
everything else without needing per-institution knowledge: `sso` (identity = org email,
secrets = username + password — nearly all enterprise/school IdPs collapse to this
underneath their branding) and `email_otp` (identity = email, no secrets at all — a fresh
code every time, nothing to store). Adding a provider is never a page visit: it's exactly
`provider.identityFields.concat(provider.secretFields)` asked in order, same as
`collectNewCard`.

`load_login({providers})` replaces the old `sites`/`authMethod`/`list_saved_fields`
machinery in one tool, mirroring `load_saved_card` exactly — no separate discovery call,
the picker is the discovery mechanism. `providers` is whatever sign-in options the model
actually read off the current page (type + exact button label), so "add new X" only ever
offers methods the site actually supports. Flow: if the site has a saved default identity,
ask "use this?" (one yes/no, the common case) — otherwise, or on "no", show every identity
already used at this site *plus* any other wallet identity matching one of the site's
supported provider types (so a Google identity added on one site shows up unprompted on the
next site that also offers Google, no retyping — verified directly against `wallet.js`:
linking the same identity key to two different domains needs the secret typed exactly
once), plus one "Add new X" row per supported provider. Picking "add new" asks exactly that
provider's fields and saves+links it as a reusable identity; picking an existing one just
links it. Sets the task's active identity either way, consumed by `type_saved`'s
`email`/`username`/`password` fields the same way `load_saved_card` feeds its card fields.

Google/Apple/GitHub sign-in is **not** treated as unsupported — "Continue with Google" is
just one more provider row in `load_login`'s picker, clicked once selected/added like any
other UI element. The only real stop condition is something genuinely out-of-band that
can't be clicked or typed through at all — a CAPTCHA, or a passkey/biometric prompt. An
OTP code is not out-of-band in that sense: `email_otp` is a normal provider (identity =
email, no stored secret), and the code itself is collected each time via plain `ask_user`
— structurally unresolvable by `type_saved` since it has no field for it, so nothing has to
tell the model not to try.

The system prompt itself carries almost none of this — trimmed to one sentence (never type
a credential via exec_js, since a snapshot would leak it straight back) since the tool
descriptions already say the rest: which tool to call when, when to ask, what to do on a
payment/login page.

## File workspace — applying to jobs (`files.js`)
A per-user flat file store so the agent can carry a résumé/cover letter between sites: save
what it downloads, upload it into an application form, and edit it in place. Three model-facing
tools — `list_files` (also the discovery entry point; the system prompt only says "you have a
workspace, call list_files"), `upload_file({name, ref|selector})` (Playwright `setInputFiles`),
and `shell({cmd})`. Verified end to end against a live run: download a résumé from Google Docs
as `.docx`, then attach it to a real Lever posting — Lever showed "Success!" and auto-parsed
the file.

The store is deliberately dumb: the directory `data/files/<safe userId>/` **is** the file
list, a file's name is its key, and `_manifest.json` alongside is best-effort metadata only
(source URL, mime, savedAt) — a file a shell script drops in still shows up in `list_files`
with no manifest row, mime guessed from the extension. Per-user isolation is by construction,
same as `wallet.js`: every function takes `userId` first, no code path resolves one user's
workspace from another's request. At rest it's local disk — the same ephemeral-FS / "cloud is
a later swap" gap `wallet.js` and the Browserbase per-user context already carry; the three
functions that touch bytes (`workspaceDir`, `getFilePath`, `registerFile`) are the whole
surface an S3/R2 backend has to reimplement.

`upload_file` takes `selector` (a CSS selector) as well as `ref`, and `selector` is the one
that matters: real job-form file inputs are `opacity:0; tabindex=-1` behind a styled "Attach
résumé" button, and an invisible input never appears in the accessibility snapshot at all —
there's no ref to grab (confirmed directly against Lever's `#resume-upload-input`). The model
finds it with a one-line `exec_js` (`[...document.querySelectorAll('input[type=file]')]…`) and
passes the id/name; `setInputFiles` drives a hidden input without it being un-hidden or clicked.

Browser downloads are captured automatically: `trackPage` wires `page.on("download")` on every
tracked page (popups included), saving to the workspace under a sanitized version of the
suggested filename (it's attacker-influenced via Content-Disposition) and tagging it with the
download URL. `list_files` folds in whatever downloaded during the current task
(`recentDownloads`). Triggering the download can be a real click through a site's own menu, or
navigating straight to a file URL — `navigateTo` treats Playwright's "Download is starting"
rejection as success (the handler has already saved the file) and returns a "call list_files"
note instead of an error.

`shell` reintroduces general command execution — which the rest of the codebase avoids on
purpose — because editing a real PDF/DOCX résumé means an open-ended toolchain (`pip install
pdfplumber python-docx`, run a script, write the new file back) that no fixed tool set covers.
The blast radius is contained, not avoided: cwd is the workspace; the child env is rebuilt
from scratch (only PATH/LANG survive, plus HOME/TMPDIR pointed back inside the workspace — no
`WALLET_MASTER_KEY`, no `*_API_KEY`, no Browserbase creds); output is capped at 1MB and the
call is killed after 120s (same as `runGrep`); and on macOS the whole thing runs under
`sandbox-exec` with an allow-default profile that then denies reading file *contents*
(`file-read-data`) and all writes under `$HOME` **except** the workspace subtree
(last-match-wins in SBPL) — blocking the bytes of `.env`, `data/wallet/`, the source tree,
`~/.ssh`, `~/.aws`, while leaving `/usr`, `/System`, `/opt/homebrew` readable so python/node/java
run. The deny is `file-read-data`, not `file-read*`, on purpose: `realpath()` and other path
metadata must stay allowed everywhere. A live CSE 331 homework run proved why — a blanket
`file-read*` deny broke `java` outright (the JVM classloader `realpath()`s each classpath entry,
and the workspace's own ancestor dirs sit under `$HOME` outside the re-allowed subpath, so the
stat was denied and no app class loaded; `javac` doesn't canonicalize, so it worked, hiding the
cause). Blocking `open()` of a secret's contents is the point; being able to `stat` a path you
already know isn't a leak. Network is allowed (pip needs it). Verified directly (`test-files.js`):
the child can't echo `WALLET_MASTER_KEY`, `env` shows no key/secret vars, `cat`-ing the repo
`.env` / wallet files / any `$HOME` key file all fail — and `java` can now compile *and run* a
class from inside the workspace. Not covered: Linux has no `sandbox-exec`, so on Railway only the
cwd + stripped env apply — a real Linux jail is a container/nsjail boundary, not attempted here
(same posture as the ephemeral-FS note above). `test-file-tools.js` covers the browser side: a
real download is captured into the workspace, and `upload_file` attaches it both by ref and by
CSS selector to a hidden (`opacity:0; tabindex=-1`) input shaped like a job form's.

A full end-to-end run confirmed the shell path holds up under real load: given the CSE 331 26sp
"topics" page, the agent found HW1's coding part, captured its `hw01_code.zip` download, `unzip`ed
it, `pip install`ed `pdfplumber` (into the workspace) to read the 9-page PDF spec, wrote both
required Java implementations plus 18 JUnit tests, downloaded the JUnit jars with `curl`, and —
after hitting and diagnosing the `realpath` sandbox issue itself and routing the build through
`/tmp` — got 18/18 passing, then produced the submission `.zip`. ~6 min, no human input.

## Architecture
- `tools.js` — `navigateTo`, `takeSnapshot`, `diffSnapshots`, `runGrep`, `execJs`,
  `typeText`, `clickRef`, `typeSecret` (real-keystroke path for wallet-resolved values,
  marks the ref sensitive), `fileUpload` (`setInputFiles` from the workspace by ref or CSS
  selector), `runShell` (the jailed shell — see File workspace), `currentUrl`, and browser
  session lifecycle (one active Page per
  taskId, closed when the task finishes — `trackPage` follows popups/new-tabs via
  `page.on("popup", ...)`, recursively, and reverts to the opener page if a popup closes
  itself; it also wires `page.on("download", ...)` to save downloads into the user's file
  workspace). For Browserbase specifically: `getOrCreateContextId` creates/caches one
  persistent Context ID (`data/browserbase/context.json`), and every session is created
  against it with `persist: true`; `closePage` requests `REQUEST_RELEASE` on the Browserbase
  session before disconnecting so state actually flushes into the Context. `takeSnapshot`
  redacts before returning.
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
- `wallet.js` — the encrypted store described above (`identities`, `siteLogins`, `cards`,
  the `PROVIDERS` table), plus the Luhn/expiry/CVV/zip validators. Card secrets specifically
  use hybrid encryption to the phone's public key (`encryptCardSecret`/`decryptCardSecret`,
  going through `phone.js`) rather than `WALLET_MASTER_KEY` — see Current State for why this
  split exists and what it actually proves against a compromised backend.
- `files.js` — the per-user file workspace (`data/files/<safe userId>/`): `workspaceDir`,
  `listFiles`, `getFilePath`, `registerFile`, `deleteFile`, plus `guessMime`. No encryption
  (résumés aren't secrets the way cards are), no ids — the directory is the list, name is the
  key. See the File workspace section for the storage-swap surface and the `shell` jail.
- `phone.js` — owns the RSA keypair that gates card secrets. `getOrCreatePublicKey` generates
  it once (private key immediately wrapped with its own passphrase, never written unwrapped
  to disk); `phoneUnlockAesKey` is the only function anywhere that can unwrap a card's AES
  key, and it always prompts live (`askSecret`) — no cached unlock, no env var bypass. Stands
  in for a real mobile app; the keypair-custody model underneath doesn't change when that
  swap happens later, only the passphrase-prompt front-end does.
- `prompts.js` — terminal I/O for everything that needs a real human: `askPlain`,
  `askSecret` (plain visible input by default — `WALLET_MASK_SECRETS=1` opts back into
  masked/asterisk input), `askChoice` (numbered picker, always includes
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
- `agent.js` — two agents. `runTask` (the sub-agent) is the tool-call loop against the configured
  provider, with console logging of every tool call and result (never the resolved secret value
  itself) so a run can be watched live in the terminal (`node agent.js "<prompt>"`). Tracks which
  card and which sign-in identity are active per task (`load_saved_card`/`load_login` set them,
  `type_saved`'s card-field/identity-field branches consume them). Imports wallet's `PROVIDERS` as
  `LOGIN_PROVIDERS` — `agent.js` already has its own unrelated `PROVIDERS` const for the
  DeepSeek/Grok model config. The file tools (`list_files`/`upload_file`/`shell`) are thin
  wrappers over `files.js`/`tools.js` in `dispatch`, same shape as the rest. `mainAgentTurn` (the
  main agent) is the small conversational loop that fields every user turn and owns the
  `pendingItems` state described above — see that section for the full design.
- Snapshots write to `snapshots/*.txt` (gitignored, not persisted beyond local disk). The file
  workspace lives at `data/files/` (gitignored, same ephemeral-FS caveat).


## Mobile app (`ui/`)
A separate Capacitor project in the same repo (not a standalone project) — one codebase
targeting iOS and Android. Plain HTML/CSS/JS in `ui/www/`, no framework. iOS platform
added (`ui/ios/`, committed per Capacitor's own convention — native config like signing/
entitlements/URL schemes lives there and isn't reproducible from `cap sync` alone);
Android not added yet.

Design pulled directly from `~/Desktop/bromockup/` (not in the repo): light lavender
background (`#f1eefb`), deep indigo/violet accent (`#5b3fe5`), white rounded sheets with a
soft purple-tinted shadow — the same visual language as the account-picker/payment-picker
mockups, which map directly onto the already-working `load_login`/`load_saved_card`
backend tools. Font is the system font (`-apple-system` — real SF Pro on iOS, matching the
mockups; Roboto fallback on Android, an honest cross-platform choice rather than trying to
license/bundle SF Pro for a platform Apple doesn't intend it for).

Login screen (`ui/www/index.html`/`styles.css`/`app.js`) is the first real screen: Google
Sign-In only, via `@capawesome/capacitor-google-sign-in` (actively maintained, tracks
current Capacitor versions — the more common `@codetrix-studio/capacitor-google-auth` is
archived/unmaintained and pinned to Capacitor 5, confirmed via its own GitHub). Mascot
image cutout from the mockup's white-background product shot via a flood-fill background
removal (`PIL`, connected-component fill from the border inward so the character's own
white face — disconnected from the outer background — stays opaque) — verified directly
both numerically (corner alpha = 0) and visually (zoomed screenshot, no white halo), then
positioned sitting on the button's top-right edge, offset so it never covers the button's
own label.

Needs from a real Google Cloud project (not done — placeholder `REPLACE_ME.apps.googleusercontent.com`
in `app.js`): OAuth consent screen configured, plus iOS/Android/Web OAuth client IDs (the
Web client ID is required by this plugin on every platform, including native iOS/Android —
used as the "server client ID" so the resulting ID token is verifiable). Real Google OAuth
never yields the account's actual password — only an ID token/session
(`{idToken, email, displayName, ...}`, confirmed directly against the plugin's own type
definitions) — this is a real, not-yet-resolved mismatch with `wallet.js`'s current
`PROVIDERS.google_oauth` shape (`secretFields: ["password"]`), which assumes a typed
password exists to store. Saving this app login into the wallet should likely mean just
the email as the identity with no password, same as any first-time site login the backend
agent hasn't needed a password for yet.

Not built: any backend API for the app to actually reach the browser-agent backend at all
(`saveToWallet` in `app.js` is a logging stub, deliberately not guessing an endpoint shape
that doesn't exist yet), Android platform, and the phone-side pieces discussed for
zero-knowledge cards (Secure Enclave/Keystore-backed key custody, push-notification
approval) — this login screen is Google auth for the app itself, a separate concern from
that.

Also not built, both in service of the hands-free-wearable direction above, planned but
deliberately not started yet:
- When Bro asks a question and is waiting on a spoken answer, dictation should wait for a
  long pause (several seconds of silence) before treating the answer as finished, not
  Deepgram's normal `speech_final` (a much shorter pause — fine for a quick command, wrong
  for "let me think" mid-answer). Distinct from the always-listening dictation mic, which
  already waits for an explicit second tap to finish (see `ui/src/app.js`'s
  `finishListening()`) — this is specifically about the question-answering turn.
- Wake-word activation — say "Hey Bro" to start listening, the same interaction shape as
  "Hey Siri"/"Hey Google" — instead of requiring a tap to arm the mic. The obvious
  precondition for anything actually hands-free/screen-free. (A separate `wakeword` branch has
  this plus a full agent/subagent/communicator/tasks architecture on top of it, but that whole
  stack currently has real bugs — not merged.)

## `ui/conversation` — conversational turn-taking + wake word (branch `conversation-turntaking`, off `wakeword`)
Talk, stop talking, get a spoken reply back, repeat — continuously, no push-to-talk. Turn boundary
is Deepgram's `speech_final` (noisier but lower-latency than `UtteranceEnd`) reacted to directly via
a speculative-commit scheme: firing `/chat-test` immediately on speech_final without stopping the
mic, so a false "they're done" just gets discarded and folded into the growing sentence on the next
pause instead of cutting anyone off. Only a checkpoint still current when its reply arrives actually
commits (stops the mic, speaks, opens the next turn). A guard (`lastCheckpointedText`) skips
re-starting a checkpoint if the transcript hasn't actually grown since the last attempt — needed
because Deepgram can fire `speech_final` more than once for the same content, sometimes with an
empty transcript that renders nothing on screen, which used to silently abort the real in-flight
checkpoint and leave nothing to replace it (a real, confirmed bug — the turn stuck on
"thinking..." forever). One mic stream is opened once per conversation and reused across turns;
each turn gets its own `/stt` socket + `MediaRecorder`. Reuses `/tts` (Fish Audio) from server.js
as-is; `/chat-test` (plain `plainChat`, no tools) is used ONLY for the answer-window judgment gate
now (see below) — its `reply` text is never spoken. The mic is not being captured again until the
reply has finished playing, so the assistant can't hear its own voice.

Wake word: openWakeWord's "hey_jarvis" ONNX models via `onnxruntime-web`, fully on-device (no audio
leaves the browser for this part) — ported from the `wakeword` branch's own proven pipeline
(`ui/wakeword-test/main.js`/`WakeWordDetector.swift`: melspectrogram -> embedding -> wakeword score
per 80ms chunk). Its own separate `getUserMedia` stream and constraints
(`echoCancellation`/`noiseSuppression`/`autoGainControl` off, tuned for the model), completely
isolated from the conversation loop's own mic. On trigger it clicks the existing "Start
conversation" button (or, on any trigger after the first, calls `listenOneTurn()` directly, since
the conversation is already `live` by then and clicking again would do nothing).

Turn-taking gate — a command turn (opened by the wake word) always gets a real reply, no gating.
After ANY reply — not just one that happens to read as a question, and not gated on
`openItemPending` either anymore, per direct request — the next `ANSWER_WINDOW_MS` (20s) of speech
is heard without needing the wake word again ("answer window"): a real back-and-forth doesn't
require literally being asked something to keep going. The clock starts the moment
`sayAndWait`/`speak()`'s own playback actually finishes (not from whenever the reply text arrived
or started playing — `pendingQuestionAt` is set right after that `await` resolves). Directedness
during that window is judged by the main agent itself, folded into the same `mainAgentTurn` call as
everything else (`directednessCheckNeeded`) — a `NOT_FOR_ME` sentinel means silently discard, no
reply, no history entry, `pendingQuestion`/`pendingQuestionAt` left untouched so a real answer in a
later checkpoint still gets a fair shot at the original window. Biased toward declining when
uncertain (a wrongly-skipped reply costs nothing; answering into someone else's unrelated
conversation is the expensive, embarrassing failure) — confirmed live this bias had actually been
implemented backwards at one point ("answer rather than decline" when the comment
right next to it argued the opposite), which is exactly what let "is the dog travel ready?" get
answered as if it were a response to "what's on your mind?". A rearmable giveup timer
(`armGiveupTimer`, keyed off `checkpointGen` so a real new checkpoint cancels it cleanly) returns
to on-device wake-word listening if nothing new is said — re-armed for whatever's left of the
window on every `NOT_FOR_ME` discard too, not just at turn start, since a discard clears whatever
timer got the turn that far without anything left to recover it otherwise.

A `NOT_FOR_ME`-rejected utterance doesn't stay part of the growing transcript for later
checkpoints in the same turn — `consideredStart` (an offset into `transcript`, separate from
`segmentStart` which is purely a bubble-display concern) advances past it, specifically so a later,
genuinely new thing you say doesn't get sent to the model still concatenated with an old, already-
rejected tangent. Ordinary supersede-by-more-speech (still mid-thought, no judgment involved)
correctly leaves `consideredStart` alone and keeps accumulating — that's the core fold-in scheme.

Live user bubbles, one per checkpoint attempt (not one per full turn) — the growing text shows as a
delta bubble while still being spoken, and expands to the full text actually sent once a checkpoint
dispatches. A checkpoint that gets thrown away fades its bubble to ~32% opacity with a specific
reason label (`discardBubble()`): "not directed at the assistant" (`NOT_FOR_ME`), "superseded —
you kept talking" (a newer checkpoint took over), "gave up — nothing more was said" (giveup timer),
or a technical failure — instead of every discard looking identical or just vanishing.

## Main agent + sub-agent split — concurrent tasks, one always-free conversation

Talking to Bro and Bro actually doing something used to be mutually exclusive: a dispatched task
(`start_task`) occupied the whole pipeline until it finished, and a task's own question was
resolved by a rigid client-side string match against one fixed "pending question." Both are gone.

Two agents now: the **main agent** (`agent.js`'s `mainAgentTurn`) is what actually answers every
turn — small, fast, no browser/wallet tools at all, just three: `run_task(prompt)` (starts a
background task and returns immediately, never blocking this turn), `tell_task(task_id,
message)` (sends a message to one specific task — resolves whatever it's currently waiting on, or
just relays new context to a task that's still running on its own, for its next loop iteration to
see), and `finish_task(task_id)` (the only thing that closes a checkpoint's browser session). The
spoken reply
itself is plain response `content`, not a tool call — every main-agent completion can return
`content` alongside any of the three tool calls in the same response, in parallel, one round trip
(a `reply`-as-a-fourth-tool version was tried and reverted: the only reason to make it a tool would
be forcing it via `tool_choice: "required"`, and DeepSeek's model flatly rejects that combined with
its own "thinking" mode — not worth trading away the reasoning step on every turn to backstop an
already-rare miss; the model reliably calls out `content` on its own when prompted to). The
**sub-agent** (`runTask`, otherwise unchanged — the full browser/wallet tool loop) is what actually
does the work, one per task, any number running at once; for `LOCAL_STORAGE_STATE_FILE`
specifically, each gets its own real, separate, disposable Chrome process (see Architecture below),
so concurrent tasks are genuinely concurrent locally too, not just sharing one browser's tabs.

**Checkpoints, not unilateral endings.** `end_task` (the sub-agent's own tool) no longer ends
anything by itself — confirmed directly as a real bug, by request: a task would report back
("found these toilet paper options...") and then immediately close its own browser tab, so a
natural follow-up ("also add headphones to that Target cart", "now add this project to my resume
too") had nowhere to continue — a brand new task would have to start completely from scratch, on a
totally different page, with no memory of the one that just ran. `end_task` (and a bare
no-tool-call reply, treated the same) now just reports a checkpoint and blocks, going through the
same pending-items list as `ask_user`/`request_confirmation` (see below), with two possible
resolutions: `tell_task` just hands the sub-agent's own `end_task` call back a plain string as its
tool result and the loop keeps running (its browser session/page state fully intact) — nothing
about that call itself decides the task is over. Only `finish_task`, called by the main agent
based on how the actual conversation with the person goes ("anything else?" → no → *now* it
actually ends), resolves the checkpoint with a `__finish` signal that lets `runTask`'s loop really
break and `closePage` run. This mirrors hands-free reality directly: the person can't reach into
the browser themselves, so "added to cart" is never actually a finished state on its own — only a
completed purchase (or an explicit "that's enough, thanks") is, and deciding which one applies is a
conversational judgment, not something the sub-agent sitting alone in a browser tab can know.
`spawnTask` tracks whether a task ended via a real `finish_task` call (`finishedByMainAgent`) so its
own completion handler doesn't re-announce a result the person already heard delivered through the
checkpoint. The rare paths that never go through a checkpoint at all — hitting `MAX_TURNS`, or the
sub-agent throwing — are a known, deliberately unhandled edge case for now: just logged
server-side, not surfaced to the user at all. There used to be a separate "announcement"
pending-item kind for this (nothing to resolve, auto-clearing once mentioned) — deleted outright,
by request, for being a confusing second concept alongside real checkpoints for something that
barely ever fires; when this edge case actually gets handled, it should reuse the same checkpoint
machinery, not reintroduce a parallel one.

Confirmed live (via `test-prompt-sim.js`) that the main agent needed an explicit rule here, not just
the architecture: without it, a checkpoint like "chickpeas added to cart" got a reply that asked a
natural follow-up ("want anything else while I'm in there?") while calling `finish_task` in the
same turn — self-contradictory, since that closes the tab out from under the question it just
asked. The checkpoint's own prompt line now says so directly: default to keeping the tab open,
ask something concrete and specific to the actual task rather than a generic "anything else," and
never call `finish_task` in the same turn as asking that — only once there's an actual answer
confirming nothing more's needed.

Every judged, directed utterance goes to `mainAgentTurn` (`sendToMainAgent`, `{type:"user_message"}`
over `/bridge`) — it reasons over the whole conversation and decides everything itself: reply,
delegate, or resolve/redirect a running task. There's no more separate "is this even for me"
pre-check against one fixed question — `directednessCheckNeeded` (true only for an answer-window
turn with no fresh wake word) folds that into the same call, and a `NOT_FOR_ME` reply just means
stay silent.

**Pending items — one flat list, not a queue.** `ask_user`/`request_confirmation`/a checkpoint no
longer round-trip straight to the client, and there's no single "open slot" either (`pendingItems`
in `agent.js`: every user's array of `{taskId, kind, text, askedAt, resolve, needsResolution,
mentioned}`, one per live checkpoint/question across every task). Every item genuinely needs a real
resolution — there's no separate "announcement"/fire-and-forget kind exempt from that. An item
leaves the list only via `tell_task`/`finish_task` actually resolving it (splice-then-resolve, one
call) — there's no separate "check off" tool either.

Each item also carries `mentioned` (`false` until the first time it's actually shown to the model,
flipped right there in `describePendingItems`) — the fix for a real live bug: without it, an item
stayed described as "nothing has been said about this yet" forever, so every turn looked like the
first time and the model kept re-announcing the same finished task or open question.
`describePendingItems` splits into two groups: unmentioned items are what actually counts as a
"live notification" (`maybeSurfaceNow`'s proactive trigger only fires on this group);
already-mentioned-but-unresolved items get a single flat line of background fact, no framing
pushing toward repeating anything. Resolution still works normally on a stale item the moment the
conversation actually comes back around to it (`mentioned` gates re-announcing, not resolving).

**Only one item is ever shown to the model in a given turn — oldest first, FIFO, structurally, not
by prompt request.** Confirmed directly as a real bug, by request: with two genuinely live
question-bearing items, a turn asked about BOTH at once, and a soft "use your own judgment, don't
stack two questions" instruction wasn't enough to stop it — worse, since `mentioned` flips true the
moment an item is merely shown (not the moment it's actually voiced), simply hoping the model would
defer one still marked it stale forever, so it never got a real introduction on a later turn either.
The fix is structural: `describePendingItems` excludes every fresh item past the oldest one from
context entirely that turn — not shown, not marked mentioned, genuinely invisible — so a later turn
introduces it properly instead of it either piling on or silently going stale unheard. Verified via
`test-one-at-a-time.js`: two live checkpoints surface one at a time across two turns, in order;
a checkpoint the user directly resolves doesn't drag an unrelated question along with it.

What happens if an item gets genuinely stuck stale forever (mentioned, never resolved, nobody
follows up) is a real, deliberately deferred gap — no reminder/staleness mechanism exists for that
yet. Confirmed live (via `test-status-report.js`) that with several stale items at once and nothing
new to say, a proactive check-in can come back completely silent rather than nudging about any of
them — an honest side effect of that same deferral, not a new bug.

Confirmed live (via `test-multi-round-checkpoint.js`, a single task cycling through several real
checkpoint rounds before actually closing) that the reply can occasionally — roughly 1 in 3 runs —
falsely claim a real-world action completed ("checkout's done, you're all set") in the same turn it
only just told the sub-agent to start doing it (`tell_task(..., "go ahead and check out")`), even
though nothing has actually confirmed completion yet. `finish_task` correctly does NOT fire in that
same turn (right — checking out is real work the sub-agent still has to go do), but the spoken
claim is still wrong. Not yet fixed — a real, intermittent hallucination risk, worse than the
bugs fixed so far since it's specifically a false claim about a real-world action, not just a UX
annoyance.

A task that's still running (hasn't hit any checkpoint yet — nothing pending to resolve) can still
be redirected: `tell_task` for a task_id with no pending item just drops the message in that task's
inbox (`taskInboxes`), drained at the top of the sub-agent's own next loop iteration and injected as
fresh context — not a kill/interrupt, just new information the sub-agent reasons about itself, the
way a person could lean in and say something mid-task.

**Style.** Every reply is told to talk like a 20-year-old friend texting — a few lines, not a
paragraph, opinionated, casual without leaning gen-z — and, separately, to never expose the
internal machinery (tasks, tools, "running in the background," "I'll report back") the way a status
report would; a worked example (a Target board-game errand, texted turn by turn) ships in the
prompt itself rather than relying on abstract instructions alone. The reply/tool-call boundary gets
its own explicit rule too: a tool call's arguments are a technical document for the sub-agent, the
reply is a completely separate one for the person, and neither should leak into the other's wording
— tested against "would this reply make sense to someone with no idea a tool call is even
happening." An offline harness (`test-harness.js`, shared setup — real `mainAgentTurn`, real model,
fabricated `runningTasks`/`pendingItems` state and conversation history, no live voice session
needed) backs several scenario files, each `node --env-file=.env <file>.js`: `test-prompt-sim.js`
(general adversarial smoke cases), `test-one-at-a-time.js` (the FIFO one-item-per-turn cap),
`test-status-report.js` (checklist/"missions"-style phrasing when several items get referenced
together), and `test-multi-round-checkpoint.js` (one task cycling through several real checkpoint
rounds before actually closing). This is the fast iteration loop for tuning any of this — a
prompt-wording change gets checked against real adversarial scenarios in seconds.

A reactive `mainAgentTurn` call (answering something just said) IS speculated through, the same
trick this file always used for `/chat-test`: the mic stays open and listening while the call is in
flight (`pendingMainAgentCallbacks` in `ui/conversation/main.js`, keyed by a client-generated id
threaded through `"user_message"`/`"main_reply"`); if more speech arrives before it returns, the
newer checkpoint sends `"cancel_user_message"` for that id, server.js aborts the underlying
`AbortController`-backed LLM call, and — since the abort throws before the response resolves — no
tool ever dispatches for a call that gets cancelled, the same safety property `/chat-test`'s
judgment call always had. The one thing that isn't fully equivalent: if the abort loses the race
against the response already arriving and its tool dispatch already starting (a real, if narrow,
window — new speech has to land in the same tick a round trip finishes), a task can occasionally
get started from an utterance that's immediately revised a beat later. That's what `runningTasks`
being surfaced in `mainAgentTurn`'s own context is for (see above) — the very next checkpoint sees
`task abc123: "order me a pizza", started 2s ago` and can `tell_task` it "they meant sushi, not
pizza" instead of starting a third, unrelated task or losing the correction — turning a lost race
into a one-more-turn correction instead of a silent wrong action. A `NOT_FOR_ME` outcome doesn't
touch the mic at all — discarded exactly like a superseded checkpoint, since nothing about it ever
needed the recorder/socket to begin with.

Proactive pushes (a task's own question/result, or a 5-min idle reminder — no client-generated id,
since nothing on the client triggered them) aren't part of this speculative scheme at all — they
just arrive as `"main_reply"`/`proactive: true` whenever agent.js decides to send one, and get
spoken via the same `handleMainReplyMessage`. One arriving while the user is mid-turn (actively
speaking) is held (`pendingProactive`, one slot — only one thing is ever "live" waiting to be said)
and delivered the instant that turn ends, never cutting anyone off.

`load_saved_card`/`load_login`/`wallet_collect_*` still get fixed-phrase spoken announcements
("Hey, check your app and pick a card.") instead of resolving by voice at all — deliberately NOT
part of the pending-items list above, since picking a real saved credential is tap-only by design (the
phone-passphrase decrypt gate is the actual security boundary, not a UI convention) — the picker
itself stays a stub here (`#walletStub`, a manual "Cancel" button good enough to verify the
announce-and-hand-off flow locally); the real picker sheet already exists in `ui/ios`'s app.js and
is out of scope for this web-first pass. Mic drops straight back to wake-word listening after the
announcement (not an answer window — resolving these is a tap, not speech).

This is a deliberate breaking change to the older `start_task`/`ask_questions`/`confirm_action`
protocol the native apps (`ui/src`, `ui/ios`, `ui/android`, `ui/www`) still speak — not updated for
this yet.

`agent.js`'s `runTask` had a real, confirmed bug surfaced by this integration: `pauseAndWait` (the
old end_task-pauses-in-case-of-a-follow-up behavior) silently discarded the model's actual summary
and always returned the generic "Ended by the user." whenever the task wasn't registered in
`tasks.js`'s registry — which a `start_task`-spawned task never was. Rather than fix the
registration, the registry (and the whole communicator/judge-listening layer built on top of it —
`communicator.js`, `tasks.js`, server's `/judge-listening`) was deleted outright: `runTask` is a
plain single-task-flow now (see above) — `end_task`/a bare no-tool-call reply just finishes
immediately with the real summary, no pause, no registry, no kill/continue mechanism, since nothing
in this architecture can ever call continue anyway. Verified directly end-to-end against the funded
`deepinfra-deepseek` provider: `ask_questions` round-trips correctly over `/bridge`, and `task_done`
now carries the model's real spoken summary instead of the generic string.

`diag.log` (repo root, gitignored): server-side `[diag]` lines (per-request timing breakdowns for
`/chat-test` and `/tts`, including Fish Audio's own time-to-first-response, previously invisible,
and an explicit `NOT_FOR_ME` marker rather than requiring a `replyLen=10` inference) and
client-side lines forwarded through `/log`, both landing in one file readable directly without
terminal or browser-devtools access. This is what made diagnosing every real bug on this branch
possible instead of guessing blind — including a case of the tooling itself being broken: a
duplicate `/log` route (an older one already existed in `server.js`, pre-dating this work, for
Capacitor console forwarding) meant a second one added later was completely unreachable dead code,
so zero client-side lines ever actually reached the file despite looking like they should have,
until that got noticed and the two were merged into one handler.

Also fixed via the same log-driven diagnosis, not assumption: `server.js` never propagated a
client's aborted `/chat-test` fetch to the actual outbound LLM call, so a superseded checkpoint
kept running server-side for nothing — confirmed directly: one burst of rapid pauses produced five
overlapping, fully uncancelled LLM calls contending for the same provider concurrency, two of them
taking 18.8s/31.2s while an isolated call took 4.7s. Fixed by threading an `AbortSignal` from the
client fetch through `server.js` into `agent.js`'s `plainChat` (`llm.chat.completions.create(params,
{ signal })`) — wired to `res`'s (not `req`'s — confirmed directly as a second real bug: `req`'s
`"close"` fires once the small JSON body finishes being read, essentially instantly, cancelling
every call regardless of whether it was really superseded) `"close"` event, guarded by
`!res.writableEnded` so normal completions aren't affected. Earlier guesses in this session that
diag.log itself disproved: MediaRecorder/WebM container lag, and wake-word ONNX inference
contending for the main thread.

## Parallel workers (`spawn_parallel` / `tell_worker` / `close_tab`)

A task agent (`runTask` at `depth 0`) is to its parallel **workers** exactly what the
conversational main agent is to tasks. `spawn_parallel({ tasks: [{ task, label }, ...] })` (up to
`MAX_PARALLEL` = 6 per call, callable repeatedly to add more) starts a worker per chunk, each a
`runTask` at `depth + 1` with its own `taskId` — and since `tools.js` already keys the live `Page`
and every per-task map (snapshots, sensitive refs, `cleanups`, downloads) by `taskId`, a distinct
id is a distinct tab with zero extra plumbing. `activeCard`/`activeIdentity`/`taskInboxes` are
taskId-keyed too, so workers don't step on each other.

**Non-blocking.** `spawn_parallel` fires the workers and returns immediately (`{ started, workers }`).
The task agent keeps looping and can spawn more, do its own browsing, or wait. State
(`agent.js`): `workers` (parentTaskId → Map(childId → `{label, status, report, resolve}`)),
`workerReports` (a queue drained at the top of the parent's loop), `parentWaiters` (a parked
parent, woken by `wakeParent`), `workerParent`, `workerPromises` (for a clean shutdown await),
`workerKilled` (a running worker breaks on its next turn).

**Workers checkpoint, they don't die.** A worker's `end_task` / bare reply routes through
`endOrCheckpoint` → `reportToParent`: the summary goes on the parent's report queue, the worker is
marked `paused`, and its loop blocks on a promise — tab and full context intact. The parent sees
`(your worker [Regal] reported back and is now paused): …  Workers now: [Regal] paused, [AMC]
running` on its next turn, then resolves it:
- **`tell_worker({ label, message })`** — the task agent's own `tell_task`. Resolves a paused
  worker's promise with `message` as its next instruction (it resumes right where it left off:
  "that's the best option — book it"); if the worker is still running, the message goes to its
  inbox for its next step.
- **`close_tab({ label | labels | all })`** — the depth-0 analogue of the main agent's
  `finish_task`, same judgement (a worker *reporting back* isn't *done* — "form filled, ready to
  submit" still has a submit to go). Resolves a paused worker with `{ __finish: true }` (its loop
  breaks, its `finally` calls `closePage`); flags a still-running one to break on its next turn.

**Idle = a bare reply.** When the task agent has nothing to do but wait, it gives a short reply
with no tool call; `depth === 0 && hasOutstandingWorkers` → the loop discards that text and parks
on `waitForWorkerEvent` until the next report or worker exit. No `wait_for_workers` tool needed —
this mirrors the main agent's loop sitting idle between user turns. Cheap insurance on top: an
*explicit* `end_task` while workers are still outstanding is deflected with a note rather than
checkpointing up (which would kill live workers via the finally sweep).

**Still to the person, not the task agent:** a worker's `ask_user` / `request_confirmation` — it
can't invent a salary or approve a charge. Those park as `pendingItems` under the worker's own
`taskId`, `[label]`-prefixed, and the main agent answers with `tell_task(<childId>, …)` exactly as
before.

`spawn_parallel`, `tell_worker`, `close_tab` are all parent-only (`PARENT_ONLY` set → filtered out
of `toolsChild`), so nesting is capped at one level. The parent's `finally` `__finish`es any
stragglers, `await Promise.allSettled(workerPromises)` for a clean teardown, then clears all the
maps. `closePage` now does an explicit `page.close()` before disconnecting (see the `LOCAL_CDP_URL`
note in Architecture) — under CDP that's the only thing that actually removes a worker's tab.

Live-verified end to end (`LOCAL_CDP_URL`, user's signed-in Chrome): non-blocking spawn of 2
workers, both reported and paused, `tell_worker` resumed one for a follow-up leg, `close_tab` ended
the other, task agent ended cleanly once all were closed — 0 errors, tabs net-zero. Earlier: a
3-branch showtime fan-out and a real 3-company SWE-intern application run (resume from Google Docs).
Known unaddressed UX gap (by request): parallel workers interleave terminal output so a CLI
question mid-run is hard to answer.

## Search (`search.js`)

`search({ query, numResults })` — a plain sub-agent tool that returns web results (title, url,
publish date, query-relevant highlight snippet) straight into context, so the agent skips driving a
search-engine page: `search` to find, then `navigate` to the result worth opening. Pluggable
behind `SEARCH_PROVIDER` (default `"exa"`) — add an entry to `PROVIDERS` in `search.js` with the
same `(args) → {results: [{title, url, published, snippet}]}` shape to swap backends.

Exa backend uses the `exa-js` SDK (dependency, pinned in package.json), `type: "auto"` (balanced
relevance/speed) and `contents: { highlights: true }` — highlights over full page text on purpose:
token-efficient, and the agent can always `navigate` a result for the real page. Needs
`EXA_API_KEY`. A missing key isn't a crash: `search` returns `{ error: "EXA_API_KEY is not
set ..." }` and the model routes around it (navigate directly, ask the user). Verified live.
Not exposed to the main agent, not grep-gated, available to children.

## Answer reuse across parallel branches

`mainAgentTurn`'s prompt carries one rule for this: before putting a pending question to the user,
check whether the conversation already answers it (the user stated it earlier, or answered the
same thing for another task / parallel branch) and, if so, `tell_task` that answer straight to the
blocked task instead of re-asking. No storage — the Q&A is already in the `history` the main agent
receives in full every turn. Covers the "three parallel job applications all want work
authorization / expected salary / notice period" case: the user answers once, the main agent
forwards it to the rest.

## Voice isolation (branch `voice-isolation`, off `mvp-android`) — spatial mask, not a speaker model
Someone else talking near @Akshat used to get transcribed along with him. Two neural target-speaker-
extraction options were evaluated first and rejected on real evidence, not guesswork:
OpenSpeakerBeam-SS (only public checkpoint hard-clips 38% of samples, negative SI-SNR, confirmed by
running it directly against its own shipped demo pair) and WeSep (`wenet-e2e/wesep` — better toolkit,
causal BSRNN, but ships no pretrained weights at all, training-only). Both would've needed a real
training run before being trustworthy live. Went a different direction instead: `SharedMicInput.kt`
already captures genuine stereo (two distinct physical mics, confirmed via StereoProximityTest) and
already computes a live inter-channel level difference (ILD) for `ProximityGate`'s NEAR/FAR wake
trigger — the same raw ingredient Apple's Voice Isolation actually uses (mic-array beamforming, not
a per-speaker ML model, per its own patents). `SpatialVoiceMask` extends that into continuous,
per-frequency-band suppression instead of a binary gate: a small in-place FFT (self-contained, no
new dependency — 512-sample window, 256-sample hop, sqrt-Hann/COLA overlap-add) splits each ~16ms
hop into ~24 log-spaced bands, and for each band independently maps that instant's |L-R| level
difference (unsigned — deliberately: whichever mic reads louder counts as near, so it isolates
@Akshat's voice whether he's speaking closer to the bottom mic or the top one, not just one fixed
orientation the way ProximityGate's own signed ILD does for its single global trigger) through a
sigmoid into a 0-1 gain (clearly-one-mic-dominant → passed through; roughly-equal-loudness →
turned down) applied to the mono downmix's spectrum before inverse-FFT. No model, no enrollment, no
training, no per-speaker identity — it can't distinguish two voices arriving from the same direction
(e.g. someone right at @Akshat's ear), a known accepted gap, but otherwise adds zero inference
latency (pure arithmetic on channels already being captured). Verified directly, not just compiled:
a standalone JVM harness (same `.kt` file, run outside the Android build) confirms dominant-mic
signal passes at ~98% of its original amplitude regardless of which channel dominates, symmetric/far
signal is suppressed to ~8%, and a signal placed exactly at the sigmoid's center threshold comes out
at exactly 50% — the gain curve
behaves as designed, not just "compiles." Compute cost measured at ~0.21ms of desktop-JVM time per
80ms audio chunk (~0.3% of the real-time budget), leaving comfortable headroom even accounting for a
much slower on-device ARM CPU. Wired into `SharedMicInput`'s single recording thread in place of the
old flat `(L+R)/2` downmix, upstream of both `wakeWordSink` and `captureSink` — neither consumer
changed, they just receive cleaner mono. `ProximityGate` itself is untouched and still runs
unconditionally on the raw stereo feed for its own separate job (deciding WHEN to start listening);
`SpatialVoiceMask` is a second, independent consumer of the same two mics deciding WHAT gets sent
once listening has started.
