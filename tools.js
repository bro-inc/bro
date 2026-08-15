import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { chromium } from "playwright";
import Browserbase from "@browserbasehq/sdk";

const execFileAsync = promisify(execFile);

const SNAPSHOT_DIR = new URL("./snapshots/", import.meta.url).pathname;
const MAX_BUFFER = 1024 * 1024; // 1MB

const bb = process.env.LOCAL_CDP_URL ? null : new Browserbase({ apiKey: process.env.BROWSERBASE_API_KEY });

// One live page per task. Keyed by taskId so concurrent tasks don't fight over the same tab.
const pages = new Map();

// --- Browserbase Context: the cloud equivalent of LOCAL_CDP_URL's chrome-profile-copy/ —
// cookies/localStorage/IndexedDB persist across sessions tied to this one ID, so a session
// that logged into Google once doesn't have to do it again next time. Single-user for now
// (same posture as WALLET_MASTER_KEY, wallet.js) — one context ID cached to disk and reused
// on every future Browserbase run; per-user context provisioning is the multi-tenant version
// of this later, same shape as the wallet's already-known single-user gap.
//
// Created lazily, once, the first time a Browserbase session is actually needed — not at
// import time — so LOCAL_CDP_URL-only runs (most local dev so far) never touch the
// Browserbase API at all, and so BROWSERBASE_API_KEY being unset doesn't break local runs.
const BROWSERBASE_DIR = new URL("./data/browserbase/", import.meta.url).pathname;
const CONTEXT_PATH = `${BROWSERBASE_DIR}context.json`;

async function getOrCreateContextId() {
  if (fs.existsSync(CONTEXT_PATH)) {
    return JSON.parse(fs.readFileSync(CONTEXT_PATH, "utf8")).id;
  }
  const context = await bb.contexts.create({ projectId: process.env.BROWSERBASE_PROJECT_ID });
  fs.mkdirSync(BROWSERBASE_DIR, { recursive: true });
  fs.writeFileSync(CONTEXT_PATH, JSON.stringify({ id: context.id, createdAt: new Date().toISOString() }, null, 2));
  return context.id;
}

// Refs the wallet has typed a secret into this task, e.g. after type_saved({ ref: "e6",
// field: "password" }). takeSnapshot strips these on every future read — see the redaction
// pass below. Never cleared mid-task (a ref that held a secret once stays redacted even if
// the page's own JS mutates that field later) and dropped entirely when the task's page closes.
const sensitiveRefs = new Map();

export function markRefSensitive(taskId, ref) {
  if (!sensitiveRefs.has(taskId)) sensitiveRefs.set(taskId, new Set());
  sensitiveRefs.get(taskId).add(ref);
}

// Same idea as sensitiveRefs, for typeSecretBySelector (siteMaps.js's deterministic fills)
// below — those never go through a snapshot at all, so there's no ref to mark at fill time.
// Tracked by CSS selector instead, and checked live against the DOM at redaction time (same
// trust model as the type==="password" backstop already in redactSnapshot: never trusted from
// snapshot text, always re-checked against the real element).
const sensitiveSelectors = new Map();

export function markSelectorSensitive(taskId, selector) {
  if (!sensitiveSelectors.has(taskId)) sensitiveSelectors.set(taskId, new Set());
  sensitiveSelectors.get(taskId).add(selector);
}

// A click can open a new tab/window instead of navigating the current one — OAuth flows
// (Google especially) do this routinely. Without tracking that, every action after the click
// keeps hitting the original, now-stale page, and the popup (where the actual login UI lives)
// is invisible to the model — confirmed directly: a live Google sign-in click opened a new
// window, and every following snapshot/click kept silently targeting the empty original tab.
// `page.on("popup", ...)` is page-scoped (fires only for popups spawned FROM that specific
// page's own actions), unlike a context-level "page" event, which matters specifically for
// LOCAL_CDP_URL — that context is the user's real shared browser profile, and listening at
// the context level would reassign this task's active page for a popup opened by a totally
// unrelated tab/task sharing the same profile. Recurses so a popup that itself opens another
// popup (nested OAuth redirects) stays tracked too. Also reverts back to `parent` when a
// popup closes itself — the common OAuth pattern (Google's popup closes on success, handing
// control back to the original tab) would otherwise leave the task pointed at a dead Page,
// throwing "Target closed" on the next action instead of just continuing on the tab that's
// actually still alive and now signed in.
function trackPage(taskId, page, parent) {
  pages.set(taskId, page);
  page.on("popup", (popup) => trackPage(taskId, popup, page));
  if (parent) {
    page.on("close", () => {
      if (!parent.isClosed()) pages.set(taskId, parent);
    });
  }
}

// Browserbase session ID per task, kept only so closePage can request a clean release (below)
// — not needed for LOCAL_CDP_URL, which never creates a Browserbase session at all.
const sessionIds = new Map();

async function resolvePage(taskId) {
  if (pages.has(taskId)) return pages.get(taskId);

  // LOCAL_CDP_URL set -> connect to a locally-launched Chrome (e.g. a copy of a real
  // profile, for real geolocation/cookies/logins) instead of a fresh Browserbase session.
  // Otherwise, every Browserbase session is created against the one persistent Context (see
  // getOrCreateContextId above) — persist: true is what makes it durable past this single
  // session, not just shared within it.
  let browser;
  if (process.env.LOCAL_CDP_URL) {
    browser = await chromium.connectOverCDP(process.env.LOCAL_CDP_URL);
  } else {
    const session = await bb.sessions.create({
      projectId: process.env.BROWSERBASE_PROJECT_ID,
      browserSettings: { context: { id: await getOrCreateContextId(), persist: true } },
    });
    sessionIds.set(taskId, session.id);
    browser = await chromium.connectOverCDP(session.connectUrl);
  }

  const context = browser.contexts()[0];
  // LOCAL_CDP_URL specifically: always a fresh, dedicated tab, never context.pages()[0] —
  // a real personal profile can have dozens of unrelated tabs already open (confirmed
  // directly: pages()[0] grabbed a random restaurant-menu tab instead of the intended
  // checkout tab), and reusing whichever happened to be first would silently hijack
  // whatever that tab was showing. Browserbase sessions start from a single blank page
  // already, so pages()[0] there is unambiguous and left as-is.
  const page = process.env.LOCAL_CDP_URL ? await context.newPage() : context.pages()[0] ?? (await context.newPage());
  trackPage(taskId, page);
  return page;
}

export async function currentUrl(taskId) {
  const page = await resolvePage(taskId);
  return page.url();
}

export async function closePage(taskId) {
  const page = pages.get(taskId);
  const sessionId = sessionIds.get(taskId);
  lastSnapshotPath.delete(taskId);
  sensitiveRefs.delete(taskId);
  sensitiveSelectors.delete(taskId);
  sessionIds.delete(taskId);
  if (!page) return;
  // For Browserbase specifically: request a clean release before disconnecting, not just a
  // raw CDP disconnect — this is what actually flushes cookies/localStorage back into the
  // persistent Context (see getOrCreateContextId), rather than leaving that to whatever
  // Browserbase's own idle-timeout cleanup happens to do.
  if (sessionId) {
    await bb.sessions.update(sessionId, { status: "REQUEST_RELEASE", projectId: process.env.BROWSERBASE_PROJECT_ID }).catch(() => {});
  }
  await page.context().browser()?.close().catch(() => {});
  pages.delete(taskId);
}

// --- iframes: aria snapshots don't descend into them, so scoping into one needs a
// separate root (FrameLocator) instead of a plain page.locator(...) chain.
//
// `frame` accepts three shapes:
//   - a number: positional index into ALL <iframe> elements on the page (original
//     behavior). Fragile on any page with third-party iframes (ads, trackers, payment
//     SDKs) that load in nondeterministic order/count — confirmed directly on
//     DoorDash's checkout page, which has 15+ iframes (Stripe, PayPal, Venmo, reCAPTCHA,
//     hCaptcha, ad pixels...) alongside the 4 that actually matter. Positional index is
//     not safe to use there.
//   - a string: a CSS selector for the iframe element itself, passed straight to
//     Playwright's page.frameLocator(selector) — matches by a stable attribute (e.g.
//     `iframe[title="Secure card number input frame"]`) instead of position. This is
//     what curated site-map entries (siteMaps.js) use for iframe-hosted payment fields
//     (VGS Collect, etc.) since those never render a same-origin <input> on the host
//     page at all — the iframe itself has to be the target.
//   - an array of strings: a CHAIN of frame selectors, each resolved inside the previous
//     one — for a field nested two (or more) iframes deep. Confirmed live on Uber Eats:
//     the payment form is Braintree Hosted Fields wrapped inside Uber's own first-party
//     iframe, so reaching e.g. the card-number field is page -> "Uber - Payment
//     Selection" iframe -> "Secure Credit Card Frame - Credit Card Number" iframe -> the
//     actual <input>. A single frameLocator can't express that; chaining
//     .frameLocator(a).frameLocator(b) can, and Playwright/CDP crosses each origin
//     boundary in the chain the same way it crosses one. ---

function resolveRoot(page, frame) {
  if (frame === undefined) return page;
  if (Array.isArray(frame)) return frame.reduce((root, selector) => root.frameLocator(selector), page);
  if (typeof frame === "string") return page.frameLocator(frame);
  return page.frameLocator("iframe").nth(frame);
}

// --- navigate: real Playwright goto, not exec_js's window.location.href = ... trick.
// The exec_js version fires-and-forgets (doesn't await load), which is the direct
// cause of the "page may still be loading, let me wait and retry" pattern seen
// throughout every run. page.goto() actually waits. ---

export async function navigateTo(taskId, { url, timeout = 15000 } = {}) {
  const page = await resolvePage(taskId);
  try {
    await page.goto(url, { waitUntil: "load", timeout });
    return { result: page.url() };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- snapshot: always persisted to disk (so `diff` always has a "before" file to
// compare against), but small results are also returned inline — no reason to force
// a snapshot+grep round trip for a 3-line scoped dialog. ---

const INLINE_THRESHOLD = 1500; // chars

// Last snapshot path per task, so `diff` can compare "now" against "whatever was last
// captured" without the model having to track and pass two file paths itself.
const lastSnapshotPath = new Map();

// Strips the value off any line showing `[ref=eN]: value` where eN is either (a) tracked as
// sensitive for this task — the wallet typed a secret into it via type_saved, see
// markRefSensitive — or (b) resolves right now to a real <input type="password">, checked
// live off the DOM rather than trusted from the snapshot text itself (a page can't fake
// type="password", only the browser grants it).
//
// (a) is the primary path and matches on ref alone, not on the line's accessible role —
// every field type_saved has ever typed into (username, password, card-number, cvv,
// expiry, name, zip) gets caught here regardless of what role the page happens to expose it
// under. (b) is only a backstop for whatever the wallet never touched — browser autofill, a
// password the model guessed itself against instructions — so it's fine for that check to
// stay scoped to textbox/searchbox-shaped lines, since nothing else is a plausible password
// input anyway. Confirmed directly against ariaSnapshot: it returns live input values
// verbatim, dots/masking are a rendering-only browser affordance the accessibility tree
// ignores, so without this a wallet-typed credential would round-trip straight back into
// the model's context on the very next snapshot/diff call.
async function redactSnapshot(root, taskId, snap) {
  const tracked = sensitiveRefs.get(taskId) ?? new Set();
  const trackedSelectors = [...(sensitiveSelectors.get(taskId) ?? [])];
  // [^\n]* everywhere, and [ \t]* (not \s*) after the colon — \s matches newlines too, which
  // let a parent line with no value of its own (e.g. "- generic [ref=f1e1]:", just a
  // container marker) swallow the *entire next line*, including its [ref=...], into what
  // this regex thought was line 1's "value". That silently skipped the next ref from ever
  // being checked at all — caught by testing a field rendered under a role other than
  // textbox/searchbox next to another field, not by inspection.
  const allRefLines = [...snap.matchAll(/^([^\n]*)\[ref=([a-z0-9]+)\](:[ \t]*[^\n]*)?$/gm)];
  if (allRefLines.length === 0) return snap;

  const checks = await Promise.all(
    allRefLines.map(async ([fullLine, , ref, valuePart]) => {
      if (!valuePart) return false; // nothing shown for this ref — nothing to redact
      if (tracked.has(ref)) return true;
      // (c) siteMaps.js's deterministic fills (typeSecretBySelector) never get a ref marked at
      // fill time — no snapshot was ever taken for them. Re-checked live against the real DOM,
      // same trust model as (b) below: never trusted from anything the page itself could fake.
      if (trackedSelectors.length > 0) {
        const matchesTrackedSelector = await root
          .locator(`aria-ref=${ref}`)
          .evaluate((el, sels) => sels.some((s) => el.matches(s)), trackedSelectors)
          .catch(() => false);
        if (matchesTrackedSelector) return true;
      }
      if (!/\btextbox\b|\bsearchbox\b/.test(fullLine)) return false; // (b) only makes sense for input-shaped lines
      return root
        .locator(`aria-ref=${ref}`)
        .evaluate((el) => el.type === "password")
        .catch(() => false);
    }),
  );

  let out = snap;
  allRefLines.forEach(([fullLine, prefix, ref], i) => {
    if (!checks[i]) return;
    out = out.replace(fullLine, `${prefix}[ref=${ref}]: [hidden — credential]`);
  });
  return out;
}

export async function takeSnapshot(taskId, { ref, scope = "main", frame } = {}) {
  const page = await resolvePage(taskId);
  const root = resolveRoot(page, frame);
  const locator = ref
    ? root.locator(`aria-ref=${ref}`)
    : scope === "body"
      ? root.locator("body")
      : root.locator("main").first();

  const rawSnap = await locator.ariaSnapshot({ mode: "ai" }).catch(async () => {
    if (ref || scope === "body") throw new Error(`Could not snapshot ${ref ? `ref ${ref}` : "body"}`);
    return root.locator("body").ariaSnapshot({ mode: "ai" });
  });
  const snap = await redactSnapshot(root, taskId, rawSnap);

  const path = `${SNAPSHOT_DIR}${Date.now()}.txt`;
  await fs.promises.writeFile(path, snap);
  lastSnapshotPath.set(taskId, path);

  // Aria snapshots show "- iframe" as an opaque leaf with no content. Report how many
  // exist on the main page so the model knows it can re-snapshot with { frame: N }
  // instead of assuming a stuck "iframe" line means the page is broken.
  const iframes = frame === undefined ? await page.locator("iframe").count().catch(() => 0) : undefined;

  const base = { path, bytes: Buffer.byteLength(snap), lines: snap.split("\n").length, ...(iframes ? { iframes } : {}) };
  return Buffer.byteLength(snap) < INLINE_THRESHOLD ? { ...base, content: snap } : base;
}

// --- diff: take a fresh snapshot right now and compare it against whatever snapshot
// was most recently captured for this task (from a prior `snapshot` or `diff` call) —
// no file paths to track or pass. aria-ref numbers get reassigned on every snapshot
// even when nothing changed, so they're stripped before comparing — otherwise every
// line would show as "changed" purely from ref renumbering, drowning out the real diff. ---

function stripRefs(text) {
  return text.replace(/\[ref=[a-z0-9]+\]/g, "[ref]");
}

export async function diffSnapshots(taskId, { ref, scope, frame } = {}) {
  const prevPath = lastSnapshotPath.get(taskId);
  if (!prevPath) {
    const first = await takeSnapshot(taskId, { ref, scope, frame });
    return { note: "No prior snapshot for this task yet — this snapshot is now the baseline for future diffs.", ...first };
  }

  const after = await takeSnapshot(taskId, { ref, scope, frame });
  const newPath = after.path;

  try {
    const [a, b] = await Promise.all([
      fs.promises.readFile(prevPath, "utf8"),
      fs.promises.readFile(newPath, "utf8"),
    ]);
    const tmpA = `${prevPath}.stripped.tmp`;
    const tmpB = `${newPath}.stripped.tmp`;
    await Promise.all([
      fs.promises.writeFile(tmpA, stripRefs(a)),
      fs.promises.writeFile(tmpB, stripRefs(b)),
    ]);
    try {
      const { stdout } = await execFileAsync("diff", ["-u", tmpA, tmpB], { timeout: 5_000, maxBuffer: MAX_BUFFER });
      return { stdout, return_code: 0, path: newPath }; // identical
    } catch (e) {
      if (e.code === 1) return { stdout: e.stdout ?? "", return_code: 1, path: newPath }; // has differences — normal, not an error
      return { stdout: "", stderr: `diff failed: ${e.message ?? e}`, return_code: e.code ?? 1, path: newPath };
    } finally {
      await Promise.all([fs.promises.unlink(tmpA).catch(() => {}), fs.promises.unlink(tmpB).catch(() => {})]);
    }
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- grep: the only exploration primitive, execFile so there's no shell to inject through ---

const ALLOWED_FLAGS = new Set(["-n", "-i", "-A", "-B", "-C", "-E", "-c", "-v"]);

export async function runGrep({ pattern, file, flags = [] }) {
  const badFlag = flags.find((f) => !ALLOWED_FLAGS.has(f.replace(/\d+$/, "")));
  if (badFlag) return { stdout: "", stderr: `Flag not allowed: ${badFlag}`, return_code: 2 };

  // Always extended regex — without -E, | + ? ( ) are literal chars (basic regex),
  // which silently "finds nothing" instead of erroring, and is not what most patterns intend.
  const grepFlags = flags.includes("-E") ? flags : ["-E", ...flags];

  try {
    const { stdout, stderr } = await execFileAsync("grep", [...grepFlags, pattern, file], {
      cwd: SNAPSHOT_DIR,
      timeout: 5_000,
      maxBuffer: MAX_BUFFER,
    });
    return { stdout, stderr, return_code: 0 };
  } catch (e) {
    if (e.code === 1) return { stdout: "", stderr: "", return_code: 1 }; // no matches, not an error
    return classifyError(e);
  }
}

function classifyError(e) {
  if (e.killed && e.signal === "SIGTERM") {
    return { stdout: "", stderr: "grep timed out after 5s. Narrow the pattern or target a smaller file.", return_code: 124 };
  }
  if (e.code === "ERR_CHILD_PROCESS_STDOUT_MAXBUFFER" || /maxBuffer/i.test(e.message ?? "")) {
    return {
      stdout: "",
      stderr: `Output exceeded ${MAX_BUFFER / 1024}KB and was discarded. Narrow the pattern.`,
      return_code: 1,
    };
  }
  if (e.code === "ENOENT") {
    return { stdout: "", stderr: `File not found, or grep isn't installed.`, return_code: 127 };
  }
  if (e.signal) {
    const SIGNUM = { SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGTERM: 15 };
    const n = SIGNUM[e.signal];
    return { stdout: "", stderr: `grep was killed by signal ${e.signal}.`, return_code: n ? 128 + n : 1 };
  }
  return { stdout: "", stderr: `Unexpected error: ${e.message ?? String(e)}`, return_code: 1 };
}

// --- exec_js: act on a ref via arbitrary JS, or page-level if no ref ---

// `js` becomes a function body verbatim, and a function body never auto-returns its
// last expression's value (unlike arrow-shorthand or a REPL). If the model wrote an
// explicit `return`, trust it as-is. Otherwise, if it looks like a single bare
// expression, auto-wrap it so reads like `document.cookie` or an IIFE's own result
// come back instead of silently returning null.
const STATEMENT_LEADING = /^(let|const|var|if|for|while|do|function|class|switch|try)\b/;

// A naive `.includes(";")`/`.test(/\breturn\b/)` check misfires on a single IIFE call
// like `(() => { ...; return x; })()` — that's one expression from the outer function's
// point of view, but its body is full of semicolons and a nested `return` that never
// escapes the inner closure. So scan for a semicolon or `return` at bracket depth 0
// only (ignoring string/template contents), not anywhere in the string.
function hasTopLevelSemicolonOrReturn(s) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (depth === 0 && c === ";") return true;
    else if (depth === 0 && s.slice(i, i + 6) === "return" && !/[\w$]/.test(s[i - 1] ?? "") && !/[\w$]/.test(s[i + 6] ?? "")) {
      return true;
    }
  }
  return false;
}

// Async so the model can write `await` directly instead of hand-rolling
// setTimeout/Promise chains. evaluate() already unwraps a returned Promise
// either way, so this doesn't change return-value behavior for sync bodies.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function buildFn(js, ...params) {
  const trimmed = js.trim().replace(/;\s*$/, "");
  const looksLikeSingleExpr = !hasTopLevelSemicolonOrReturn(trimmed) && !STATEMENT_LEADING.test(trimmed);
  const body = looksLikeSingleExpr ? `return (${trimmed})` : js;
  return new AsyncFunction(...params, body);
}

export async function execJs(taskId, { ref, js, frame, timeout = 5000 } = {}) {
  const page = await resolvePage(taskId);
  const root = resolveRoot(page, frame);
  try {
    // Even for "page-level" JS (no ref), a FrameLocator has no bare .evaluate() —
    // only element-scoped evaluate. Anchoring on :root still runs the code in that
    // frame's own execution context, so document/window inside `js` resolve correctly.
    const result = ref
      ? await root.locator(`aria-ref=${ref}`).evaluate(buildFn(js, "el"), null, { timeout })
      : frame === undefined
        ? await page.evaluate(buildFn(js))
        : await root.locator(":root").evaluate(buildFn(js, "el"), null, { timeout });
    return { result: result ?? null };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- type: real keystrokes via CDP, not JS-dispatched synthetic events.
// exec_js's el.dispatchEvent(...) always produces isTrusted:false events — some
// widgets (autocomplete/typeahead especially) only respond to genuine input.
// locator.pressSequentially / .press go through Input.dispatchKeyEvent, which is
// indistinguishable from real hardware at the browser level. ---

export async function typeText(taskId, { ref, text, pressEnter = false, frame, timeout = 5000 } = {}) {
  const page = await resolvePage(taskId);
  const root = resolveRoot(page, frame);
  try {
    const locator = root.locator(`aria-ref=${ref}`);
    await locator.click({ timeout }); // real click to focus, same trust concern as typing
    await locator.pressSequentially(text, { delay: 30, timeout });
    if (pressEnter) await locator.press("Enter", { timeout });
    return { result: "typed" };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- typeSecret: same real-CDP-keystroke path as typeText, but for wallet-resolved values.
// Called from agent.js's type_saved handler with a value pulled straight out of wallet.js —
// this function's caller is the only place that value ever exists as a string; it's not
// logged, not put in a tool result, and the ref gets marked sensitive so every later
// snapshot/diff redacts it even after this call returns. ---

export async function typeSecret(taskId, { ref, value, frame, timeout = 5000 } = {}) {
  const page = await resolvePage(taskId);
  const root = resolveRoot(page, frame);
  markRefSensitive(taskId, ref);
  try {
    const locator = root.locator(`aria-ref=${ref}`);
    await locator.click({ timeout });
    await locator.pressSequentially(value, { delay: 30, timeout });
    return { result: "typed" };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- typeSecretBySelector: same real-CDP-keystroke path as typeSecret, but resolves the
// target via a plain CSS selector (siteMaps.js's curated per-site field maps) instead of an
// aria-ref from a snapshot the model took. This is the actual point of siteMaps.js: for a
// known-mapped site, the field to type into is looked up deterministically — the model never
// sees the page content that would otherwise decide it, so there's nothing for injected
// content (a malicious ad, a poisoned review) to influence. markSelectorSensitive (not
// markRefSensitive — no ref exists here, no snapshot was taken) is what makes redactSnapshot
// still catch this value if a later snapshot/diff call happens to include this field. ---
export async function typeSecretBySelector(taskId, { selector, value, frame, timeout = 5000 } = {}) {
  const page = await resolvePage(taskId);
  const root = resolveRoot(page, frame);
  markSelectorSensitive(taskId, selector);
  try {
    const locator = root.locator(selector);
    await locator.click({ timeout });
    await locator.pressSequentially(value, { delay: 30, timeout });
    return { result: "typed" };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- click: same rationale as `type` — el.click() in exec_js is JS-dispatched
// (isTrusted:false). locator.click() goes through CDP's real mouse-event path.
// Use this for anything that gates on trusted input: purchase/submit/confirm
// buttons are the highest-risk case, even though most plain UI clicks work fine
// either way. ---

export async function clickRef(taskId, { ref, frame, timeout = 5000 } = {}) {
  const page = await resolvePage(taskId);
  const root = resolveRoot(page, frame);
  try {
    await root.locator(`aria-ref=${ref}`).click({ timeout });
    return { result: "clicked" };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}
