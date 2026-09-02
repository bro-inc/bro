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
form re-typed. `load_saved_card()` always shows a picker (even with one saved option, or
none) so a card can be selected, added, or the flow cancelled, before any field is used —
there's no separate discovery call, the picker itself is the discovery mechanism. Logins
have no picker at all right now (see the Login flow section) — `ask_user_login({title,
clickThrough, idField, secretFields})` is the one login tool, gated behind `unlock_wallet` the
same as `load_saved_card`, called once a secret field is visible. `ask_user({questions})` asks
a batch of plain-text questions over
`bridge.js`'s `/bridge` round trip — quantities, dates, which linked account, a one-time
code, which sign-in option to use, or anything else that isn't a payment method (those go
through `load_saved_card` instead); `ui/conversation` speaks these and answers them by voice
(see its own section below). `request_confirmation({summary})` is a general pre-commit gate
(Book/Pay/Submit/Confirm/Send, not just payments) — declining stops the task.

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
nobody present, so it can't get this same treatment — see `ask_user_login` above).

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

Login flow: fully dynamic now, no hardcoded provider table. There used to be a `PROVIDERS`
enum in `wallet.js` (`password`, `google_oauth`, `sso`, `email_otp`, ...) declaring each
provider's exact field list up front — deleted, because every new sign-in method (a new SSO
IdP, a new OAuth provider) needed a dev to add a table entry before the agent could handle
it. The model now reads each sign-in page live instead, governed by one principle rather
than a type enum: **there's always exactly one identifier field, and it's never a secret —
type it directly, in the open, the moment it's visible; only once an actual secret-shaped
field (password, one-time code, security answer) renders does this become a save-worthy
identity at all.** A one-time code is itself never saved even though it's secret-shaped (a
fresh one is always required) — decided live per field now, not by a fixed
`email_otp`/`phone_otp` type.

One tool implements a brand-new (or retried) login: `ask_user_login({title, clickThrough,
idField: {name, value?}, secretFields, context, last?})` — a human-in-the-loop gate, same
class as `ask_user`/`load_saved_card`. There's no separate discovery/picker tool for a new
credential — the model just reads the sign-in page itself: if it offers more than one option
(password, Google, SSO, ...), it asks which one via plain `ask_user`, out loud, before doing
anything else; with only one option, it just proceeds.

`idField.value` is what makes the same tool cover both real shapes a login can take, not two
separate tools:
- **Single-page** (identifier + a secret field both visible together, e.g. Instagram's
  username/email/phone + password): call `ask_user_login` with `idField: {name}` — no
  `value` — the moment the secret field is visible. The vault screen asks for *both* the
  identifier and the secret(s) together.
- **Multi-page** (identifier-only screen, then a redirect to where the secret actually is,
  e.g. SSO): `ask_user` the human for the identifier value out loud, type it directly onto
  the real page yourself (still not a secret, still done in the open, not through the vault),
  keep going until the secret field renders, THEN call `ask_user_login` with `idField: {name,
  value}` already filled in. The vault screen does NOT re-ask for the identifier in this case
  — only the secret field(s) — but the identifier is still folded into the saved identity
  either way, so it's there for `load_login` to reuse next time (see below).

`context` (required) is the exact text the main agent says, close to verbatim, before
releasing the `wallet_pending`/`unlock_wallet` gate — first-time collection ("logging into
Instagram") and a retry ("that didn't work, wrong password — pulling it back up") are just
different `context` strings on the same call, no branching anywhere for which case it is.
`last: true` pre-fills the form from whatever's currently active for this task (the fields
from the attempt that just failed), so a retry is a one-field fix rather than a full retype.

**Saved-login reuse.** `load_login` is the reuse mechanism: `list_saved_logins()` (no args)
returns every reusable identity — every global (click-through) identity, since an OAuth/SSO
login redirects to the same real IdP no matter which site sent you there, plus every identity
already used specifically at the current site before (this also covers a plain, non-portable
username+password pair) — as plain `{title, id, clickThrough, usedAtThisSite}` data, never a
secret, safe for the model to read directly. There's no matching/classification logic
deciding whether a global identity applies to what the current page is offering (no icon/type
bucket exists to match on) — the model reads `title` itself and reasons about it (e.g.
matching a saved "GitHub" identity to a button worded "Sign in with GitHub" even though the
phrasing differs). If one clearly applies, the model can ask the human out loud, or just
decide for itself and call `load_login(title, id)` silently, no announcement either way —
reusing an already-trusted credential isn't treated as a new trust decision. `load_login`
resolves the exact `(title, id)` pair against the wallet (`findIdentitiesByTitleAndId` in
`wallet.js`), errors back to the model on zero or multiple matches rather than guessing, and
— unlike `ask_user_login`/`load_saved_card` — is NOT routed through the `wallet_pending`/
`unlock_wallet` gate at all: no phone interaction, no pause, straight server-side decrypt and
activate, the same trust level `WALLET_MASTER_KEY` already implies for the rest of the wallet
file. `ask_user_login`'s tool description says explicitly to check `list_saved_logins` first
— it's only for a genuinely new credential (or a retry of one).

`add_to_wallet({kind: "login" | "card"})` is the only thing that persists a freshly-collected
credential — called once sign-in/payment is confirmed to have actually worked. There's no
failure counterpart: if it didn't work, nothing gets called at all — the model just tells the
user what happened and calls `ask_user_login`/`load_saved_card` again to retry. A credential
earns a spot in the wallet by working, not by being typed once.

Wallet identities are keyed on `credentialDomain:identifierValue` (`identityKey`/
`saveIdentity` in `wallet.js`), not on provider type or on the site that first linked to
it — this is what makes the same identity reusable across every site that redirects through
the same place (two different UW sites both hitting `weblogin.washington.edu` resolving to
one saved identity, not two), and what keeps two different model-generated titles for the
same real credential from ever forking into two rows. One known approximation: `ask_user_login`
links `siteLogins` to whatever domain it's actually standing on when it fires, which for a
click-through/redirect login is the credential domain, not necessarily the original site the
sign-in started on — there's no discovery call to have captured that distinction.

Field-level redaction (`redactSnapshot` in `tools.js`) works on two layers, because ref
numbers get reassigned on every snapshot even when nothing changed (so a ref alone can't be
trusted to still identify the same field on a later snapshot): a tracked-ref pass blanks any
line whose ref was typed into via `type_saved` this task, plus a live check for any untracked
`type="password"` field; underneath that, an unconditional plaintext pass
(`redactSecretValues`) scans the whole snapshot text for the literal typed value and blanks it
wherever it appears, regardless of which ref currently carries it. That second pass is what
actually makes reassignment safe — it doesn't depend on ref tracking at all. `type_saved` does
not clear a field before typing into it; the model is expected to know from context (e.g. a
retry) whether a field needs clearing first and do it itself.

`exec_js`'s only protection against reading a tracked field's real content is
`redactSecretValuesDeep` (`tools.js`) — an exact-substring match against the known plaintext,
scrubbing whatever the JS returns. That's a backstop against a literal, untransformed read, not
a guarantee: a transform (reversed, encoded, hashed) or a comparison query (length, a
char-by-char guess) returns something that was never the tracked string itself, so there's
nothing for the substring match to catch. This is accepted as a structural limit, not something
considered closed — the actual boundary is the model never having a legitimate reason to
attempt it, reinforced directly on both `exec_js`'s and `type_saved`'s own tool descriptions as
a hard rule, not a soft suggestion.

Not yet re-verified live against a real SSO flow.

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
`ask_user`/`ask_user_login`'s email/password prompts need an actual human typing at a real TTY;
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

The wallet (`wallet.js`) is per-user: one encrypted file per user
(`data/wallet/<safe userId>.enc.json`, gitignored), AES-256-GCM, key scrypt-derived from
`WALLET_MASTER_KEY` combined with the userId — see the Login flow section above for the
`identities`/`siteLogins` namespace shapes and current identity keying. `cards` may still
exist as an inert leftover key in an old wallet file — nothing server-side reads or writes
it any more, card storage moved fully on-device (`CardVaultPlugin.kt`, see Card/payment flow
above). New cards are validated at entry (Luhn checksum, expiry not already past, CVV
length matched to detected brand, zip format) the same way a password manager does —
typo-catching only, not proof the card is real/active/funded. No `type="password"` guard on
which fields `type_saved` will type into (removed by design — the risk direction is a page
faking a field as a credential target, not the tool typing into the wrong one; a redaction
pass in `takeSnapshot` still independently blanks any live `input[type="password"]`
regardless of which tool touched it, as defense in depth on top of the tracked-ref
redaction).

Google/Apple/GitHub sign-in is **not** treated as unsupported — "Continue with Google" is
just one more sign-in option, clicked once the model decides (or the user says) to use it,
like any other UI element. The only real stop condition is something genuinely out-of-band
that can't be clicked or typed through at all — a CAPTCHA, or a passkey/biometric prompt. A
one-time code is not out-of-band in that sense: it's collected each time via plain
`ask_user`, never a `ask_user_login` secretField, so nothing has to tell the model not to try
saving it.

The system prompt itself carries almost none of the login logic — trimmed to one sentence
(never type a credential via exec_js, since a snapshot would leak it straight back) since
the tool description (`ask_user_login`) already says the rest: which tool to call when, when to
ask, what to do on a payment/login page.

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

The default `python3`/`pip` on this Mac (a miniconda install on PATH ahead of the system one) is
currently broken — a real init-time failure (`sys.prefix`/`sys.base_prefix` point at
`~/miniconda3`, but the actual stdlib files it needs aren't resolving), not something this codebase
caused. A task hitting it reliably routes around it by calling `/usr/bin/python3` directly and
`pip install --user`ing whatever it needs there instead — works, costs a handful of extra turns
each time. Not fixed at the root since it's this machine's own environment, not a code bug — and
it becomes moot once task execution moves off this local Mac onto whatever hosted/cloud compute
runs it eventually (not built yet).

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
- `wallet.js` — the encrypted store described above (`identities`, `siteLogins`, `cards` —
  the last an inert leftover key, see Current State), plus the Luhn/expiry/CVV/zip
  validators. No provider table any more — see the Login flow section. Card secrets specifically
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
  card and which sign-in identity are active per task (`load_saved_card`/`ask_user_login`
  set them, `type_saved`'s card-field/identity-field branches consume them). `agent.js` has its
  own unrelated `PROVIDERS` const for the DeepSeek/Grok model config — nothing to do with logins.
  The file tools (`list_files`/`upload_file`/`shell`) are thin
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
soft purple-tinted shadow — the same visual language as the original payment-picker mockups,
which maps onto the still-working `load_saved_card` backend tool (the account-picker sheet
these mockups also covered no longer has a backend counterpart — see the Login flow section).
Font is the system font (`-apple-system` — real SF Pro on iOS, matching the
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
definitions) — this is a real, not-yet-resolved mismatch: saving this app login into the
wallet as a `ask_user_login`-style identity would mean just the email, no secretFields at all,
which the current flow never triggers on its own (nothing gates it — see the Login flow
section — since it only ever fires once an actual secret-shaped field is visible, and this
sign-in never shows one). Whether/how this app-identity sign-in should land in the wallet
at all, distinct from a site login the backend agent performs, is still an open question.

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

Two agents. The **main agent** (`agent.js`'s `mainAgentTurn`) is what actually answers every turn
— small, fast, no browser/wallet tools at all, five tools total: `run_task(prompt)` (starts a
background task, returns immediately, never blocks this turn), `tell_task(task_id, message)`
(resolves whatever a task is currently waiting on, or just relays new context to one still running
on its own), `finish_task(task_id)` (the only thing that closes a checkpoint's browser session),
`unlock_wallet(task_id)` (releases an already-blocked task's login/payment request to the phone —
see Wallet below), and `flag_question(question)` (registers a genuinely-needs-an-answer question
the main agent asks out of its own judgment, not one relayed from a task — see Pending items). The
**sub-agent** (`runTask`, the full browser/wallet tool loop) is what actually does the work, one
per task, any number running at once, each with its own real Chrome process/tab.

**Every real completion — both agents, plus `plainChat` — goes through one shared `callLlm`
helper**, which logs each call's own timing (`main_agent_llm_call_attempt`/`task_llm_call_attempt`,
one line per attempt, into `diag.log`/`tasks.log` respectively) so a slow turn is diagnosable
instead of showing up as an unexplained gap. It does NOT impose a timeout — one was tried after a
task sat silent for 6+ minutes with nothing logged, but the root cause was never actually confirmed
to be an unbounded LLM call, and the timeout later killed a real, still-progressing task (fighting
a large tool-result payload, not actually hung) — removed again once that cost outweighed an
unconfirmed benefit. If a genuine hang recurs, the per-call timing logging now makes it directly
diagnosable; that's the intended safety net, not a blanket timeout on a guess.

**The tool-calling loop never trusts `content` from the same completion that made a tool call.**
Both agents' loops always continue to a fresh completion after any tool call and only take
`content` as the final reply once a completion comes back with zero tool calls — mirroring how
`runTask`'s loop has always worked, and fixing a real, repeatedly-reproduced failure in the main
agent's old shortcut (trusting same-turn content as final): content generated alongside a tool call
is written blind to that call's actual result, so a real, confirmed case had it announce
"releasing your login" in the same breath as a dropped `unlock_wallet` call, and a separate case had
it speak a stale "pushing it through" over an `unlock_wallet` call that came back with a real error.
Always looping back costs at most one extra round trip per tool-calling turn (there are only 4-5
tools total, so in practice this is 1 round when nothing needs doing, 2 when one tool call does).

**`mainAgentHistory` (`agent.js`) is the main agent's real conversation memory — raw API message
objects, not a plain-text reconstruction.** Assistant messages keep their actual `tool_calls`
array, `role: "tool"` results are kept verbatim, persisted per user across both reactive and
proactive calls and trimmed at 60 messages (only ever cut at a `role: "user"` boundary, so a `tool`
result is never severed from its matching `tool_calls` message — the API rejects that shape
outright). This replaced an earlier plain-text-only history that stripped every past tool call down
to `{role, content}` — confirmed directly as the actual cause of a real, repeated failure: even in a
conversation where the model had genuinely called `unlock_wallet` minutes earlier, the array handed
back to it next call contained zero evidence it had ever used a tool at all, which measurably biased
it toward treating the whole exchange as plain chat and narrating actions instead of calling them.
The client's own plain-text log is now only a one-time seed, used solely when this map has nothing
yet for a user (a fresh process, before their first turn since the last restart).

**Checkpoints, not unilateral endings.** `end_task` (the sub-agent's own tool) doesn't end anything
by itself — it reports a checkpoint and blocks, going through the same pending-items list as
`ask_user`/`request_confirmation`. `tell_task` hands the sub-agent's own `end_task` call back a
plain string and the loop keeps running (browser session/page state fully intact); only
`finish_task`, called by the main agent based on how the actual conversation goes, resolves the
checkpoint with a `__finish` signal that lets `runTask`'s loop really end and `closePage` run. This
mirrors hands-free reality: the person can't reach into the browser themselves, so "added to cart"
is never actually a finished state on its own, and deciding which one applies is a conversational
judgment the sub-agent alone in a tab can't make. `spawnTask` tracks whether a task ended via a real
`finish_task` call (`finishedByMainAgent`) so its own completion handler doesn't re-announce a
result already delivered through the checkpoint.

**Pending items — one flat list, not a queue.** `pendingItems` (`agent.js`): every user's array of
`{taskId, kind, text, askedAt, resolve, needsResolution, mentioned}`. Four kinds: `checkpoint`
(a task reported back and is waiting), `ask_user` (a task is genuinely blocked on a question),
`wallet_pending` (a task's `load_saved_card`/`ask_user_login` call is waiting for
`unlock_wallet` to actually release it to the phone), and `self_ask` (the main agent's own
`flag_question` call — no
`taskId`, no real `Promise` behind it, pure gating; see below). An item leaves the list via
`tell_task`/`finish_task`/`unlock_wallet` actually resolving it — except `self_ask`, which clears
itself unconditionally the moment the next reactive turn arrives, since nothing's actually paused
waiting on it.

**`describePendingItems` is resolution-mode only now — it never tells the model to say anything.**
It flips `mentioned` on at most one item per turn (the single oldest not-yet-shown one, still
structurally invisible past that so a later turn introduces it properly rather than piling on), and
every visible item — freshly flipped or already-mentioned — renders the same way: what it's still
waiting on and which tool resolves it. The actual "say this now" instruction lives entirely in a
separate, one-time nudge (`buildFreshItemNudge`, built fresh from whichever item was just marked
this turn) — attached as the whole final message on a proactive call, or appended to the real
message on a reactive one ("answer that first, then fold this in naturally in the same reply").
This split fixed a real, twice-reproduced bug: a `describePendingItems` call triggered by an
unrelated reactive turn would silently flip an item's `mentioned` flag as a side effect of ordinary
context-building, with nothing anywhere actually telling the model to voice it — so a real question
(once about a Duo push, once about which internship cohort/location/visa) got marked "already
asked" without ever being asked, which then permanently blocked every future proactive check-in too
(`maybeSurfaceNow`'s `hasActiveUnresolvedAsk` gate never clears on an item that's mentioned but
unresolved). There is no more generic silence placeholder for a proactive turn with nothing
pending — deleted outright, since `maybeSurfaceNow` never invokes a proactive turn unless a fresh
item is already confirmed to exist, so that case was structurally impossible on the real call path.

**`flag_question` closes the matching gap for the main agent's own questions.** A task's own
question already blocks further proactive pushes via `hasActiveUnresolvedAsk` — the main agent's
own direct questions (asking which of several ambiguous things the user meant, say) didn't, so a
proactive nudge could barrel in moments later with zero pause for the user to actually answer
(confirmed directly: a 295-character clarifying question and a login nudge landed back-to-back with
no real gap, timed against each TTS request's own start). `flag_question(question)`, called in the
same response as any such question, registers a `self_ask` item that plugs into the exact same gate
task questions already use — resolving automatically, unconditionally, on the next reactive turn.

**One item shown per turn, oldest first, structurally.** Only the single oldest not-yet-mentioned
item is ever visible in a given turn's context — everything behind it stays genuinely invisible
(not shown, not marked) until its own real turn, rather than either piling multiple asks into one
turn or silently going stale unheard.

Not yet addressed (known, deliberately deferred): a stale, already-mentioned-but-unresolved item can
still get spontaneously re-mentioned by the model's own judgment (pulling it back in from
conversation history, not from any nudge mechanism) — the original "asked about the same thing
multiple times" complaint this whole system exists to prevent, now only possible via the model's
own initiative rather than a mechanism bug.

A task that's still running (hasn't hit any checkpoint yet) can still be redirected: `tell_task` for
a task_id with no pending item just drops the message in that task's inbox (`taskInboxes`), drained
at the top of the sub-agent's own next loop iteration — not a kill/interrupt, just new context the
sub-agent reasons about itself, the way a person could lean in and say something mid-task.

**Logging is split by concern.** `diag.log` is the main conversational agent only —
`main_agent_turn` (one line per completion: ms, reasoning, content, every tool call + its result —
replaced what used to be 2-3 separate log lines per turn), and `main_agent_pending_context` (logged
every turn, reactive or proactive, before the LLM call — the literal `pendingLine` text and raw
item list the model was actually shown, ground truth for "did it really see this or hallucinate
'nothing pending'," not an inference from its own claims). `tasks.log` is every background task's
own internals, same per-turn shape, tagged by taskId — kept separate so debugging the main agent
never means scrolling past a task's own dozens of browsing steps. A genuinely blocking task call
(`ask_user`/`request_confirmation`/`ask_user_login`/`load_saved_card`) also logs
`tool_call_blocking_start` immediately, before `dispatch()` awaits it — otherwise a turn that calls
one of these had no log line at all documenting the call even happened until it resolved, which
could be never.

**Style.** Every reply is told to talk like a 20-year-old friend texting — a few lines, not a
paragraph, opinionated, casual without leaning gen-z — and never to expose internal machinery
(tasks, tools, "running in the background") the way a status report would. The reply/tool-call
boundary gets its own explicit rule: a tool call's arguments are a technical document for the
sub-agent, the reply is a separate one for the person, and neither should leak into the other's
wording.

The live voice client is the native background service (`BroBackgroundService.kt`/`.swift`), not
the browser-based `ui/conversation` prototype — it drives the same `/bridge` protocol
(`user_message`/`main_reply`, proactive pushes) directly from the phone, wake-word-armed,
always-listening. `handleWalletMessage` no longer unconditionally speaks a canned announcement for
every wallet event — that used to fire even when the app was already open and the main agent's own
reply already covered it in the same breath, producing two overlapping spoken lines; it now only
speaks as a genuine fallback when the app isn't open to receive the message at all. Both
`handleCheckpointReply` and `handleProactivePush` also no longer speak a literal "…" for a
genuinely empty reply (the main agent correctly saying nothing when nothing's pending) — that used
to get spoken as an audible blip; now an empty reply just ends the turn silently.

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
