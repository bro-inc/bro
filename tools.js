import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, createHmac } from "node:crypto";
import { chromium } from "playwright";
import Browserbase from "@browserbasehq/sdk";
import { workspaceDir, workspaceTmpDir, registerFile, getFilePath, guessMime } from "./files.js";

const execFileAsync = promisify(execFile);

const SNAPSHOT_DIR = new URL("./snapshots/", import.meta.url).pathname;
// Not committed to git (.gitignore excludes snapshots/*.txt and there's no placeholder
// file for the dir itself), so a fresh clone/deploy — e.g. Railway — has no snapshots/
// folder on disk until something creates it. Do that here at import time rather than
// assuming it already exists, or every write fails with ENOENT ("no file on device").
fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
const MAX_BUFFER = 1024 * 1024; // 1MB

const bb = (process.env.LOCAL_CDP_URL || process.env.LOCAL_STORAGE_STATE_FILE) ? null : new Browserbase({ apiKey: process.env.BROWSERBASE_API_KEY });

// One live page per task. Keyed by taskId so concurrent tasks don't fight over the same tab.
const pages = new Map();

// --- Browserbase Context: the cloud equivalent of LOCAL_CDP_URL's chrome-profile-copy/ —
// cookies/localStorage/IndexedDB persist across sessions tied to this one ID, so a session
// that logged into Google once doesn't have to do it again next time. One context per userId
// now, not one global context shared by everyone — that single shared file used to mean every
// task, regardless of who was running it, reused the exact same browser profile: one person's
// cookies/logins would have been directly visible to another person's session. Each user gets
// their own context file the first time they ever need one, and there is no code path that
// looks up or reuses another user's context id.
//
// Created lazily, once per user, the first time a Browserbase session is actually needed for
// them — not at import time — so LOCAL_CDP_URL-only runs (local dev) never touch the
// Browserbase API at all, and so BROWSERBASE_API_KEY being unset doesn't break local runs.
const BROWSERBASE_DIR = new URL("./data/browserbase/", import.meta.url).pathname;

function safeUserId(userId) {
  if (!userId) throw new Error("userId is required to resolve a Browserbase context.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

async function getOrCreateContextId(userId) {
  const contextPath = `${BROWSERBASE_DIR}${safeUserId(userId)}.json`;
  if (fs.existsSync(contextPath)) {
    return JSON.parse(fs.readFileSync(contextPath, "utf8")).id;
  }
  const context = await bb.contexts.create({ projectId: process.env.BROWSERBASE_PROJECT_ID });
  fs.mkdirSync(BROWSERBASE_DIR, { recursive: true });
  fs.writeFileSync(contextPath, JSON.stringify({ id: context.id, createdAt: new Date().toISOString() }, null, 2));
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

// The actual plaintext values typed via typeSecret this task — NOT just which refs held them.
// Hit directly: redactSnapshot below only ever blanked the single ariaSnapshot line carrying a
// tracked ref's own `[ref=...]:` tag, but a masked/formatted input (Stripe, VGS, any "MM / YY"-
// style field) commonly re-renders its value as a CHILD node in the same tree — e.g.
//   - textbox "Card expiration date" [ref=f77e3]: [ref line, correctly blanked]
//     - text: 07 / 20                              <- separate node, sailed straight through
// A full card number leaked the identical way. Line/ref-based redaction can't see this coming —
// there's no way to enumerate every shape a site might re-render a value in. Scrubbing every
// tool result for the literal secret VALUES themselves (this Map), regardless of where or how
// they show up in the output, is the only redaction that doesn't depend on guessing the DOM
// shape right. Cleared in closePage like sensitiveRefs.
const sensitiveValues = new Map();

export function markValueSensitive(taskId, value) {
  // A 2-digit expiry year is exactly as short as this gets and still needs to be caught — the
  // tradeoff is real (a short numeric secret can collide with an unrelated number elsewhere on
  // the page, e.g. an order total that happens to contain the same 2 digits, redacting more than
  // strictly necessary) but the alternative is a real secret slipping through unredacted, which
  // is the worse failure by far. Only skip genuinely unmatchable/empty values.
  if (value == null || String(value).length < 2) return;
  if (!sensitiveValues.has(taskId)) sensitiveValues.set(taskId, new Set());
  sensitiveValues.get(taskId).add(String(value));
}

// Scrubs literal occurrences of every secret value typed this task out of `text` — the backstop
// beneath redactSnapshot's ref-based pass, and the ONLY redaction exec_js results get at all
// (exec_js has no concept of "refs," it's arbitrary JS, so ref-based redaction can't apply to it
// to begin with — hit directly: the model queried `input.value` straight off a card field via
// exec_js and got the real number back, a completely separate leak path from the snapshot one).
// Digit-only secrets (card numbers, CVVs, zips) also match with whitespace/dashes between
// digits, since that's exactly how a page commonly re-renders a typed number ("4242424242424242"
// typed -> "4242 4242 4242 4242" shown).
function redactSecretValues(taskId, text) {
  const secrets = sensitiveValues.get(taskId);
  if (!secrets || secrets.size === 0 || !text) return text;
  let out = text;
  for (const secret of secrets) {
    out = out.split(secret).join("[hidden — credential]");
    if (/^\d+$/.test(secret)) {
      out = out.replace(new RegExp(secret.split("").join("[\\s-]*"), "g"), "[hidden — credential]");
    }
  }
  return out;
}

// --- card number / CVV: redaction by keyed-hash equality, never by holding the plaintext -----
// The two fields worth this extra step over markValueSensitive above: the card number and CVV
// never exist as plaintext anywhere in this module past the literal instant typeSecret hands
// them to Playwright's real-keystroke call. Only a per-task HMAC key (random, generated once,
// held only in memory, never logged/written/returned to anyone) and the HMAC digests of the
// values typed this task are kept — an HMAC is one-way: knowing the key lets you check "does
// this guess match," never invert a digest back into the number, unlike encryption which is
// reversible given its key. Redaction then works by re-deriving candidate digit sequences out of
// page text and hashing THOSE with the same key, comparing digests — no plaintext-to-plaintext
// comparison ever happens for these two fields.
const cardHashKeys = new Map(); // taskId -> Buffer, the per-task HMAC key
const cardSecretHashes = new Map(); // taskId -> Set of "digitLength:hexDigest"

function cardHashKey(taskId) {
  if (!cardHashKeys.has(taskId)) cardHashKeys.set(taskId, randomBytes(32));
  return cardHashKeys.get(taskId);
}

function hmacDigits(taskId, digits) {
  return createHmac("sha256", cardHashKey(taskId)).update(digits).digest("hex");
}

export function markCardValueSensitive(taskId, value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 3) return; // shorter than any real card number or CVV
  if (!cardSecretHashes.has(taskId)) cardSecretHashes.set(taskId, new Set());
  cardSecretHashes.get(taskId).add(`${digits.length}:${hmacDigits(taskId, digits)}`);
}

// Scans every maximal digit run in `text` (spaces/dashes tolerated between digits — the same
// re-render pattern seen directly: a typed "4242424242424242" showing up as "4242 4242 4242
// 4242"), slides a window of each tracked length across that run's normalized digits, and hashes
// each window with this task's key to test membership — replacing only the matched span, not the
// whole run, so an unrelated digit sequence immediately adjacent to a real match is left alone.
function redactCardValues(taskId, text) {
  const known = cardSecretHashes.get(taskId);
  if (!known || known.size === 0 || !text) return text;
  const lengths = [...new Set([...known].map((k) => Number(k.split(":")[0])))];

  return text.replace(/\d[\d\s-]*\d|\d/g, (run) => {
    const rawIndex = [];
    let normalized = "";
    for (let i = 0; i < run.length; i++) {
      if (/\d/.test(run[i])) {
        normalized += run[i];
        rawIndex.push(i);
      }
    }

    const spans = [];
    for (const len of lengths) {
      for (let start = 0; start + len <= normalized.length; start++) {
        const window = normalized.slice(start, start + len);
        if (known.has(`${len}:${hmacDigits(taskId, window)}`)) {
          spans.push([rawIndex[start], rawIndex[start + len - 1] + 1]);
        }
      }
    }
    if (spans.length === 0) return run;

    spans.sort((a, b) => a[0] - b[0]);
    const merged = [spans[0]];
    for (const [s, e] of spans.slice(1)) {
      const last = merged[merged.length - 1];
      if (s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }

    let out = run;
    for (let i = merged.length - 1; i >= 0; i--) {
      const [s, e] = merged[i];
      out = out.slice(0, s) + "[hidden — credential]" + out.slice(e);
    }
    return out;
  });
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
function trackPage(taskId, userId, page, parent) {
  pages.set(taskId, page);
  page.on("popup", (popup) => trackPage(taskId, userId, popup, page));
  // A "click Download" on a résumé / job-portal page fires a real browser download. Save it
  // straight into this user's file workspace under its suggested name (so `list_files` sees it
  // and `upload_file` can hand it to the next form) and tag it with where it came from. Wired
  // per tracked page — including OAuth/portal popups — so a download triggered from a popup
  // still lands. Best-effort: a cancelled/failed download is logged, not surfaced as a tool
  // error, since nothing asked for it synchronously. Over a CDP-connected browser (Browserbase)
  // `saveAs` streams the bytes back over the wire rather than reading a local path — slower for
  // a big file but works the same.
  page.on("download", async (download) => {
    try {
      const name = sanitizeDownloadName(download.suggestedFilename());
      const dest = path.join(workspaceDir(userId), name);
      await download.saveAs(dest);
      registerFile(userId, name, { sourceUrl: download.url(), mime: guessMime(name) });
      recentDownloads.set(taskId, [...(recentDownloads.get(taskId) ?? []), name]);
      console.log(`[tools] download saved to workspace: ${name}`);
    } catch (e) {
      console.log(`[tools] download failed: ${e.message ?? e}`);
    }
  });
  if (parent) {
    page.on("close", () => {
      if (!parent.isClosed()) pages.set(taskId, parent);
    });
  }
}

// Downloads captured this task, in order — surfaced by agent.js's list_files result so a turn
// that just clicked "Download" learns the filename without diffing the whole listing. Cleared
// in closePage like the other per-task maps.
const recentDownloads = new Map();

export function drainRecentDownloads(taskId) {
  const names = recentDownloads.get(taskId) ?? [];
  recentDownloads.delete(taskId);
  return names;
}

// A download's suggested filename is attacker-influenced (it can come from a Content-Disposition
// header on a page the model was told to visit) — collapse it to a single safe path segment
// before it's used to build a path. Keeps the extension so mime detection and the eventual
// upload still work.
function sanitizeDownloadName(suggested) {
  const base = path.basename(String(suggested || "download")).replace(/[^A-Za-z0-9._-]/g, "_");
  return base.replace(/^\.+/, "").slice(0, 120) || "download";
}

// Browserbase session ID per task, kept only so closePage can request a clean release (below)
// — not needed for LOCAL_CDP_URL, which never creates a Browserbase session at all.
const sessionIds = new Map();

async function resolvePage(taskId, userId) {
  if (pages.has(taskId)) return pages.get(taskId);

  // Three ways to get a browser, in priority order:
  //  1. LOCAL_STORAGE_STATE_FILE -> launch a fresh, disposable real-Chrome process with a
  //     brand-new profile seeded only from that cookies/localStorage JSON (see
  //     export-storage-state.js). No extensions, no other tabs, no shared state — the right
  //     choice for a clean, reproducible run against real logins (e.g. testing a job-apply
  //     flow without a browser autofill extension racing the agent). `chromium.launch()` with
  //     an explicit executablePath uses the installed Chrome, so it doesn't need Playwright's
  //     bundled Chromium fetched separately.
  //  2. LOCAL_CDP_URL -> attach to an already-running Chrome (a real profile, dozens of tabs);
  //     single-user, shares that one process.
  //  3. otherwise -> a fresh Browserbase session against THIS USER's own persistent Context
  //     (getOrCreateContextId) — persist: true makes it durable past this one session.
  // Local paths (1, 2) are inherently single-user (this Mac's own Chrome), so userId isn't
  // used by them — it only picks which Browserbase Context to attach in (3).
  let browser, context;
  if (process.env.LOCAL_STORAGE_STATE_FILE) {
    browser = await chromium.launch({
      headless: false,
      executablePath: process.env.CHROME_EXECUTABLE_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    context = await browser.newContext({ storageState: process.env.LOCAL_STORAGE_STATE_FILE, acceptDownloads: true });
  } else if (process.env.LOCAL_CDP_URL) {
    browser = await chromium.connectOverCDP(process.env.LOCAL_CDP_URL);
    context = browser.contexts()[0];
  } else {
    const session = await bb.sessions.create({
      projectId: process.env.BROWSERBASE_PROJECT_ID,
      browserSettings: { context: { id: await getOrCreateContextId(userId), persist: true } },
      timeout: Number(process.env.BROWSERBASE_SESSION_TIMEOUT || 300), // seconds; defaults to 5 min
    });
    sessionIds.set(taskId, session.id);
    browser = await chromium.connectOverCDP(session.connectUrl);
    context = browser.contexts()[0];
  }

  // Local paths: always a fresh, dedicated tab, never context.pages()[0] — a real personal
  // profile (LOCAL_CDP_URL) can have dozens of unrelated tabs already open (confirmed directly:
  // pages()[0] grabbed a random restaurant-menu tab instead of the intended checkout tab), and
  // a freshly-seeded context (LOCAL_STORAGE_STATE_FILE) just has its own blank page so opening
  // one is harmless. Browserbase sessions start from a single blank page, so pages()[0] there
  // is unambiguous and left as-is.
  const freshTab = process.env.LOCAL_CDP_URL || process.env.LOCAL_STORAGE_STATE_FILE;
  const page = freshTab ? await context.newPage() : context.pages()[0] ?? (await context.newPage());
  trackPage(taskId, userId, page);
  return page;
}

export async function currentUrl(taskId, userId) {
  const page = await resolvePage(taskId, userId);
  return page.url();
}

export async function closePage(taskId) {
  const page = pages.get(taskId);
  const sessionId = sessionIds.get(taskId);
  lastSnapshotPath.delete(taskId);
  sensitiveRefs.delete(taskId);
  sensitiveValues.delete(taskId);
  cardHashKeys.delete(taskId);
  cardSecretHashes.delete(taskId);
  recentDownloads.delete(taskId);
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
// separate root (FrameLocator) instead of a plain page.locator(...) chain. ---

function resolveRoot(page, frame) {
  return frame === undefined ? page : page.frameLocator("iframe").nth(frame);
}

// --- navigate: real Playwright goto, not exec_js's window.location.href = ... trick.
// The exec_js version fires-and-forgets (doesn't await load), which is the direct
// cause of the "page may still be loading, let me wait and retry" pattern seen
// throughout every run. page.goto() actually waits. ---

export async function navigateTo(taskId, userId, { url, timeout = 15000 } = {}) {
  const page = await resolvePage(taskId, userId);
  try {
    await page.goto(url, { waitUntil: "load", timeout });
    return { result: page.url() };
  } catch (e) {
    const msg = String(e.message ?? e);
    // Navigating straight to a file URL (a Google Docs `/export?format=docx`, a direct PDF
    // link, any Content-Disposition: attachment endpoint) makes Chrome start a download
    // instead of a page load, and Playwright rejects goto with "Download is starting". That's
    // not a failure — trackPage's `page.on("download")` handler has already saved the file
    // into the workspace by the time this returns. Report it as such so the model calls
    // list_files next instead of retrying the navigation.
    if (/Download is starting/i.test(msg)) {
      return { result: "download started", note: "The URL was a file download, not a page — it's being saved to the workspace. Call list_files to confirm the filename." };
    }
    return { error: msg };
  }
}

// --- snapshot: always persisted to disk (so `diff` always has a "before" file to
// compare against), but small results are also returned inline — no reason to force
// a snapshot+grep round trip for a 3-line scoped dialog. ---

// GREP_NEVER=1 forces every snapshot/diff inline regardless of size, no matter how large —
// a flag for deliberately re-running the grep-never experiment later (see agent.js, which uses
// this same env var to keep grep out of the tool list unconditionally too, as a second guarantee
// independent of this one). Confirmed directly that DeepSeek handles even a genuinely huge single
// inline snapshot fine (105K prompt tokens, 4.5s, correct answer) — the real risk with this flag
// isn't per-call size, it's that nothing ever gets dropped from `messages`, so a page that lands a
// snapshot this big early in a long task keeps re-billing/re-processing it on every turn after.
// Off by default for exactly that reason; on for testing.
const GREP_NEVER = process.env.GREP_NEVER === "1";

// 20000 chars (~5000 tokens) — was 1500, then 8000. Raised alongside the interactive-only filter
// below (default on): a filtered snapshot of a normal page is small enough to just read inline
// almost always now (confirmed directly: a DoorDash store page and its item-customization dialog
// both landed around 13-15KB filtered, comfortably under this), removing the separate grep-hunt
// round trip entirely for those cases — measured directly on a real task: with grep unavailable
// and everything forced inline, the same DoorDash add-to-cart task ran in 42% fewer LLM calls and
// 37% less total time than with grep in the loop, because most of grep's calls were blind search
// overhead (18 of 26 in one logged run came back empty-handed, off-target, or errored) rather than
// genuinely necessary. Grep is still here (see agent.js — it only becomes callable once a result
// actually lands over this threshold) as the fallback for whatever's still too big: a big
// list/table page, or a dialog with a very long topping/option list.
const INLINE_THRESHOLD = GREP_NEVER ? Infinity : 20000; // chars

// --- interactive-only filtering: keeps clickable/focusable elements (plus headings and merged
// text for context) and drops everything else — decorative wrapper divs, images, and the
// single-node-per-character junk some sites emit. Parses the indentation-based ariaSnapshot text
// into a tree (2 spaces/level, "- " per node) rather than trying to regex-filter it line by line,
// since deciding whether to keep a wrapper node depends on whether anything survives underneath
// it.
const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox",
  "option", "menuitem", "menuitemcheckbox", "menuitemradio", "slider", "spinbutton", "switch",
  "tab", "treeitem", "select",
]);
// Kept when they end up with at least one interactive descendant (or, for a few of these, their
// own text) — these are the ones that give the model structure/context (a dialog's title, which
// group a set of radios belongs to), not pure decoration.
const STRUCTURAL_ROLES = new Set([
  "dialog", "group", "list", "listitem", "radiogroup", "navigation", "banner", "main",
  "contentinfo", "article", "region", "tablist", "tabpanel", "table", "row", "rowgroup", "cell",
  "form", "heading",
]);

// An interactive-role node is only worth keeping on its own if it's something the model could
// actually act on (has a ref — usable with exec_js/aria-ref) or at least identify (has a
// non-empty accessible name). Confirmed directly against a real page: DoorDash renders its
// "Prices set directly by the Merchant" disclaimer as one `<a>` PER CHARACTER, and none of them
// get a ref from Playwright's ariaSnapshot at all — nameless, refless, unclickable through this
// tool no matter what. Auto-keeping every "link"/"button" node regardless would keep 50+ pure-
// noise lines per occurrence of this pattern; the actual character is already preserved via the
// adjacent text-merge path, nothing is lost by dropping the wrapper itself.
function hasUsefulIdentity(content) {
  if (/\[ref=/.test(content)) return true;
  const nameMatch = content.match(/"([^"]*)"/);
  return !!(nameMatch && nameMatch[1].trim().length > 0);
}

function parseSnapshotLine(line) {
  const indent = line.length - line.trimStart().length;
  const body = line.trim().replace(/^- /, "");
  const hasChildrenColon = body.endsWith(":");
  const content = hasChildrenColon ? body.slice(0, -1) : body;
  // role is the first bareword; everything else (quoted name, [ref=...], [attrs]) stays in
  // `content` untouched so the original line can be reconstructed exactly on output.
  const roleMatch = content.match(/^([a-zA-Z]+)/);
  const role = roleMatch ? roleMatch[1] : "";
  return { indent, content, role };
}

// Builds a tree from indentation, filters it, and reserializes — children are decided by actual
// indentation depth, not by the trailing colon (some leaf lines, e.g. `text: "..."`, also end in
// a colon-shaped `role: value` but never have indented children beneath them).
export function filterInteractive(text) {
  const rawLines = text.split("\n").filter((l) => l.trim().length > 0);
  if (rawLines.length === 0) return text;

  const root = { indent: -1, content: "", role: "", children: [] };
  const stack = [root];
  for (const line of rawLines) {
    const node = { ...parseSnapshotLine(line), children: [] };
    while (stack.length > 1 && stack.at(-1).indent >= node.indent) stack.pop();
    stack.at(-1).children.push(node);
    stack.push(node);
  }

  // Returns the filtered children of `node` (a flat array — a node that's dropped but has kept
  // descendants gets unwrapped, its children spliced into the parent's list directly, so pruning
  // one decorative `generic` layer never loses what's inside it).
  function filterChildren(children) {
    const out = [];
    let textRun = []; // buffers consecutive dropped/text leaves to merge into one line
    const flushText = () => {
      if (textRun.length === 0) return;
      const joined = textRun.join(" ").replace(/\s+/g, " ").trim();
      if (joined) out.push({ role: "text", content: `text: ${JSON.stringify(joined)}`, children: [], indent: 0 });
      textRun = [];
    };

    for (const child of children) {
      if (child.role === "img") continue; // decorative — never carries interactivity
      if (child.role === "iframe") {
        // Always kept, even with nothing interactive found inside — this bare marker is how the
        // model knows content exists inside a frame at all and to re-snapshot with { frame: N }
        // (see the snapshot tool's own description). Dropping it when the iframe's own content
        // has no interactive elements would silently hide that a frame is there.
        flushText();
        out.push({ ...child, children: filterChildren(child.children) });
        continue;
      }
      if (child.role === "text") {
        const m = child.content.match(/^text:\s*"?(.*?)"?$/s);
        textRun.push(m ? m[1] : child.content);
        continue;
      }

      const filteredKids = filterChildren(child.children);

      if (INTERACTIVE_ROLES.has(child.role)) {
        if (!hasUsefulIdentity(child.content) && filteredKids.length === 0) continue; // unclickable, unnamed, empty — see hasUsefulIdentity
        flushText();
        out.push({ ...child, children: filteredKids });
        continue;
      }
      if (STRUCTURAL_ROLES.has(child.role)) {
        if (filteredKids.length === 0) continue; // nothing interactive underneath — pure chrome
        flushText();
        out.push({ ...child, children: filteredKids });
        continue;
      }
      // Everything else (generic, and any role not explicitly classified above) is a wrapper:
      // unwrap it. 0 kept children and no name of its own -> drop entirely. Exactly 1 -> splice
      // that child up in its place (skip the pointless single-child layer). 2+ -> keep the
      // wrapper itself so the grouping (e.g. `[scrollable]`) is still visible, since collapsing
      // multiple distinct things onto one line would lose which ones went together.
      if (filteredKids.length === 0) continue;
      flushText();
      if (filteredKids.length === 1) out.push(filteredKids[0]);
      else out.push({ ...child, children: filteredKids });
    }
    flushText();
    return out;
  }

  function render(nodes, depth) {
    const pad = "  ".repeat(depth);
    return nodes.flatMap((n) => {
      const hasKids = n.children.length > 0;
      const line = `${pad}- ${n.content}${hasKids ? ":" : ""}`;
      return hasKids ? [line, ...render(n.children, depth + 1)] : [line];
    });
  }

  const filtered = filterChildren(root.children);
  return render(filtered, 0).join("\n");
}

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
  // Backstop beneath the ref-line pass above — see redactSecretValues/markValueSensitive. Catches
  // a masked field re-rendering its value as a child node (a different line, no ref of its own)
  // that the ref-line pass has no way to know is part of the same redacted subtree.
  out = redactSecretValues(taskId, out);
  // Card number / CVV: hash-equality redaction — see redactCardValues/markCardValueSensitive.
  return redactCardValues(taskId, out);
}

// Strips per-element `- /url: ...` lines out of an ariaSnapshot. Confirmed directly against a
// real site (DoorDash): its left-nav alone is ~24 links, and every one carries a base64
// pagination/tracking cursor 300-400 chars long as its href — repeated in full on every single
// snapshot for the life of the task, purely because ariaSnapshot's "ai" mode always includes it.
// The model never reads these — it reaches any link's destination by clicking the ref (a real
// navigation) or by constructing its own URL for `navigate`, never by parsing href text out of a
// snapshot — so this is close to pure token cost with nothing lost by removing it.
export function stripHrefLines(text) {
  return text.replace(/^[ \t]*- \/url: .*\n?/gm, "");
}

// --- [managed] annotation: mark form controls whose value the page owns in JS state, so a
// synthetic `exec_js` write (el.value = ..., el.checked = ...) sets the DOM but never reaches
// the framework — it looks filled, then submit reports it empty (hit directly on an Ashby form).
// The accessibility tree can't show this: a React-controlled <input> and a plain one are both
// just `textbox`. So we resolve each control line to its live DOM node and check for the generic
// tells — no per-framework or per-site logic, just "is a JS layer between me and this value":
//   * contentEditable            -> no .value to write at all
//   * el._valueTracker           -> React is rendering this input (controlled or not)
//   * __reactFiber$/__reactProps -> React-attached node
//   * __vue__ / Vue3 / Angular   -> other frameworks attached
//   * ARIA widget, non-native tag -> value lives in component state, only a real gesture moves it
// A `[managed]` tag means: use typeText / clickRef (real keystrokes/clicks), not a value-set.
// Over-tagging is safe — real gestures work on plain inputs too; the reverse is what fails.
//
// Second job of the same DOM pass: report what the FRAMEWORK thinks the value is, so a click
// or type that set the DOM but never reached the framework (React radio whose onChange never
// fired, etc.) is visible on the very next snapshot instead of only at submit. We read React's
// rendered prop (el[__reactProps$…].value/.checked), falling back to el._valueTracker — React's
// own "last value I synced" record — and compare it to the element's own DOM value/checked
// (read here in the same pass, NOT parsed out of the aria text, which renders some values as a
// child line rather than inline and would give false mismatches). Emitted as `[react: …]` ONLY
// on disagreement; a clean line means it registered. Sensitive refs (type_saved) never print
// the value — just `[react: differs]`.
const FIELD_STATE = (el) => {
  const out = { managed: false, kind: null, mismatch: false, reactShows: null };
  if (!el) return out;
  const own = Object.keys(el);
  const reactKey = own.find((k) => k.startsWith("__reactProps$"));
  out.managed =
    el.isContentEditable ||
    !!el._valueTracker ||
    !!reactKey ||
    own.some((k) => k.startsWith("__reactFiber$")) ||
    !!(el.__vue__ || el.__vueParentComponent) ||
    "__ngContext__" in el ||
    ((el.tagName !== "INPUT" && el.tagName !== "SELECT" && el.tagName !== "TEXTAREA") &&
      !!el.matches &&
      el.matches(
        "[role=combobox],[role=listbox],[role=checkbox],[role=radio],[role=switch],[role=spinbutton],[role=slider],[role=textbox],[role=searchbox]",
      ));

  const props = reactKey ? el[reactKey] : null;
  const type = el.getAttribute ? el.getAttribute("type") || "" : "";
  if (el.tagName === "INPUT" && (type === "checkbox" || type === "radio")) {
    let react = null;
    if (props && typeof props.checked === "boolean") react = props.checked;
    else if (el._valueTracker) react = el._valueTracker.getValue() === "true";
    if (react !== null && react !== el.checked) {
      out.kind = "toggle";
      out.mismatch = true;
      out.reactShows = react ? "checked" : "unchecked";
    }
  } else if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    let react = null;
    if (props && props.value != null) react = String(props.value);
    else if (el._valueTracker) react = el._valueTracker.getValue();
    if (react !== null && react.trim() !== String(el.value).trim()) {
      out.kind = "text";
      out.mismatch = true;
      out.reactShows = react.trim() === "" ? "empty" : react.trim().slice(0, 80);
    }
  }
  return out;
};
// Only worth the DOM round trip for lines that are actually a value-bearing control.
const CONTROL_LINE = /\b(textbox|searchbox|combobox|listbox|checkbox|radio|switch|spinbutton|slider)\b/;

async function annotateManaged(taskId, root, snap) {
  const tracked = sensitiveRefs.get(taskId) ?? new Set();
  const lines = [...snap.matchAll(/^[^\n]*\[ref=([a-z0-9]+)\][^\n]*$/gm)].filter((m) => CONTROL_LINE.test(m[0]));
  if (lines.length === 0) return snap;
  const states = await Promise.all(
    lines.map((m) => root.locator(`aria-ref=${m[1]}`).evaluate(FIELD_STATE).catch(() => ({ managed: false }))),
  );
  let out = snap;
  lines.forEach((m, i) => {
    const line = m[0];
    const ref = m[1];
    const st = states[i] || {};
    let add = "";
    if (st.managed && !line.includes("[managed]")) add += " [managed]";
    if (st.mismatch && !line.includes("[react:")) {
      add +=
        st.kind === "text" && tracked.has(ref)
          ? " [react: differs]"
          : st.kind === "text"
            ? ` [react: ${st.reactShows === "empty" ? "empty" : JSON.stringify(st.reactShows)}]`
            : ` [react: ${st.reactShows}]`;
    }
    if (add) out = out.replace(line, line.replace(`[ref=${ref}]`, `[ref=${ref}]${add}`));
  });
  return out;
}

export async function takeSnapshot(taskId, userId, { ref, selector, scope = "main", frame, interactive = true } = {}) {
  const page = await resolvePage(taskId, userId);
  const root = resolveRoot(page, frame);
  // Priority: ref (a specific element already known) > selector (jump straight to e.g. the
  // currently-open modal without a full-page snapshot+grep first) > scope (whole page).
  const locator = ref
    ? root.locator(`aria-ref=${ref}`)
    : selector
      ? root.locator(selector).first()
      : scope === "body"
        ? root.locator("body")
        : root.locator("main").first();

  const rawSnap = await locator.ariaSnapshot({ mode: "ai" }).catch(async () => {
    if (ref || selector || scope === "body") {
      throw new Error(`Could not snapshot ${ref ? `ref ${ref}` : selector ? `selector "${selector}"` : "body"}`);
    }
    return root.locator("body").ariaSnapshot({ mode: "ai" });
  });
  let snap = stripHrefLines(await redactSnapshot(root, taskId, rawSnap));
  // Redaction/href-stripping run on the full tree first — filtering only restructures/prunes
  // nodes afterward, it never needs to know about secrets, and a redacted textbox line is always
  // interactive (kept regardless) so nothing gets un-redacted by pruning around it.
  if (interactive) snap = filterInteractive(snap);
  // After filtering (fewer refs to resolve): tag [managed] controls (page owns the value in JS
  // state) and flag any [react: …] mismatch where a fill didn't reach the framework — see
  // annotateManaged.
  snap = await annotateManaged(taskId, root, snap);

  const path = `${SNAPSHOT_DIR}${Date.now()}.txt`;
  await fs.promises.writeFile(path, snap);
  lastSnapshotPath.set(taskId, path);

  // Aria snapshots show "- iframe" as an opaque leaf with no content. Report how many
  // exist on the main page so the model knows it can re-snapshot with { frame: N }
  // instead of assuming a stuck "iframe" line means the page is broken.
  const iframes = frame === undefined ? await page.locator("iframe").count().catch(() => 0) : undefined;

  const base = { path, bytes: Buffer.byteLength(snap), lines: snap.split("\n").length, ...(iframes ? { iframes } : {}) };
  const inline = Buffer.byteLength(snap) < INLINE_THRESHOLD;
  // `inline` is explicit (not just "does `content` exist") so agent.js can key the grep-unlock
  // guardrail off it reliably from diffSnapshots too, whose own return shape (below) never
  // includes `content` even when the underlying snapshot itself was small.
  return { ...base, inline, ...(inline ? { content: snap } : {}) };
}

// --- diff: take a fresh snapshot right now and compare it against whatever snapshot
// was most recently captured for this task (from a prior `snapshot` or `diff` call) —
// no file paths to track or pass. aria-ref numbers get reassigned on every snapshot
// even when nothing changed, so they're stripped before comparing — otherwise every
// line would show as "changed" purely from ref renumbering, drowning out the real diff. ---

function stripRefs(text) {
  return text.replace(/\[ref=[a-z0-9]+\]/g, "[ref]");
}

export async function diffSnapshots(taskId, userId, { ref, selector, scope, frame, interactive = true } = {}) {
  const prevPath = lastSnapshotPath.get(taskId);
  if (!prevPath) {
    const first = await takeSnapshot(taskId, userId, { ref, selector, scope, frame, interactive });
    return { note: "No prior snapshot for this task yet — this snapshot is now the baseline for future diffs.", ...first };
  }

  const after = await takeSnapshot(taskId, userId, { ref, selector, scope, frame, interactive });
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
      return { stdout, return_code: 0, path: newPath, inline: after.inline }; // identical
    } catch (e) {
      if (e.code === 1) return { stdout: e.stdout ?? "", return_code: 1, path: newPath, inline: after.inline }; // has differences — normal, not an error
      return { stdout: "", stderr: `diff failed: ${e.message ?? e}`, return_code: e.code ?? 1, path: newPath, inline: after.inline };
    } finally {
      await Promise.all([fs.promises.unlink(tmpA).catch(() => {}), fs.promises.unlink(tmpB).catch(() => {})]);
    }
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- grep: the only exploration primitive, execFile so there's no shell to inject through ---

const ALLOWED_FLAGS = new Set(["-n", "-i", "-A", "-B", "-C", "-E", "-c", "-v"]);

// Tolerates two real, repeatedly-observed model mistakes instead of erroring on them: flags sent
// as a single space-joined string ("-n -i") instead of an array, and a numbered flag split across
// two array elements (["-A", "5"]) instead of one token (["-A5"]). Confirmed directly across
// several logged runs that both shapes come from the model often enough to be worth absorbing
// here rather than burning a round trip on `Flag not allowed: 5` every time.
function normalizeGrepFlags(flags) {
  const arr = typeof flags === "string" ? flags.split(/\s+/).filter(Boolean) : Array.isArray(flags) ? flags : [];
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const f = arr[i];
    if ((f === "-A" || f === "-B" || f === "-C") && /^\d+$/.test(arr[i + 1] ?? "")) {
      out.push(f + arr[i + 1]);
      i++; // consumed the following bare number as this flag's argument
    } else {
      out.push(f);
    }
  }
  return out;
}

export async function runGrep({ pattern, file, flags = [] }) {
  flags = normalizeGrepFlags(flags);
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

export async function execJs(taskId, userId, { ref, js, frame, timeout = 5000 } = {}) {
  const page = await resolvePage(taskId, userId);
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
    return { result: redactSecretValuesDeep(taskId, result ?? null) };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// exec_js has no concept of "refs" — it's arbitrary JS, so redactSnapshot's ref-based pass
// can't apply here at all. This is the only redaction exec_js results get, and it's the one that
// matters most: hit directly, the model read `input.value` straight off a card-number field via
// exec_js (`el.value`, and separately a page-level query reading every input's `.value` in a
// frame) and got the real digits back — a completely different, unfiltered path back into its
// context than the snapshot leak above. `result` can be any JSON-shaped value, not just a
// string, so this round-trips it through JSON to scrub nested structures; if scrubbing somehow
// breaks the JSON (a redacted value happened to sit inside something unparseable), this fails
// CLOSED — a generic error, never the unredacted original — rather than silently letting a
// secret back through.
function redactSecretValuesDeep(taskId, result) {
  const hasPlain = (sensitiveValues.get(taskId)?.size ?? 0) > 0;
  const hasCard = (cardSecretHashes.get(taskId)?.size ?? 0) > 0;
  if (!hasPlain && !hasCard) return result;
  let text = JSON.stringify(result);
  if (hasPlain) text = redactSecretValues(taskId, text);
  if (hasCard) text = redactCardValues(taskId, text);
  try {
    return JSON.parse(text);
  } catch {
    return "[hidden — credential: could not safely return this result]";
  }
}

// --- type: real keystrokes via CDP, not JS-dispatched synthetic events.
// exec_js's el.dispatchEvent(...) always produces isTrusted:false events — some
// widgets (autocomplete/typeahead especially) only respond to genuine input.
// locator.pressSequentially / .press go through Input.dispatchKeyEvent, which is
// indistinguishable from real hardware at the browser level. ---
//
// No timeout on the typing itself (timeout: 0 — omitting it falls back to Playwright's 30s
// default, which is still a budget): at ~15ms/keystroke a long free-text answer (an
// essay-length "why this company") blows past any fixed budget and Playwright aborts
// mid-string, leaving a half-typed field. A partial type is worse than a slow one —
// the model then re-types and the leftover text lands wherever the caret stopped,
// scrambling the field. The focus click keeps a short timeout so a stale ref still
// fails fast; once we're actually typing we let it run to completion.
// Field is selected + cleared first so a re-call overwrites rather than appends.
export async function typeText(taskId, userId, { ref, text, pressEnter = false, frame } = {}) {
  const page = await resolvePage(taskId, userId);
  const root = resolveRoot(page, frame);
  try {
    const locator = root.locator(`aria-ref=${ref}`);
    await locator.click({ timeout: 5000 }); // real click to focus, same trust concern as typing
    await locator.press("ControlOrMeta+a", { timeout: 0 }).catch(() => {});
    await locator.press("Delete", { timeout: 0 }).catch(() => {});
    await locator.pressSequentially(text, { delay: 15, timeout: 0 });
    if (pressEnter) await locator.press("Enter", { timeout: 0 });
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

export async function typeSecret(taskId, userId, { ref, value, frame, timeout = 5000, hashOnly = false } = {}) {
  const page = await resolvePage(taskId, userId);
  const root = resolveRoot(page, frame);
  markRefSensitive(taskId, ref);
  // hashOnly (agent.js: card-number/CVV specifically) never puts the plaintext into
  // sensitiveValues at all — only its HMAC digest goes into cardSecretHashes. Everything else
  // (expiry, zip, name) keeps the plaintext-match path, which is fine for those.
  if (hashOnly) markCardValueSensitive(taskId, value);
  else markValueSensitive(taskId, value);
  try {
    const locator = root.locator(`aria-ref=${ref}`);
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

export async function clickRef(taskId, userId, { ref, frame, timeout = 5000 } = {}) {
  const page = await resolvePage(taskId, userId);
  const root = resolveRoot(page, frame);
  try {
    await root.locator(`aria-ref=${ref}`).click({ timeout });
    return { result: "clicked" };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

// --- upload: attach a file from this user's workspace to a file input on the page. ---
// Two ways to point at the input:
//   - `ref` — an <input type="file"> that showed up in a snapshot.
//   - `selector` — a CSS selector (e.g. "#resume-upload-input", "input[name=resume]"). This is
//     the one that actually matters for job applications: their file inputs are almost always
//     `opacity:0; tabindex=-1` behind a styled "Attach résumé" button, and an invisible input
//     never appears in the accessibility snapshot at all, so there's no ref to grab (confirmed
//     directly against Lever). Find the input with a one-line `exec_js`
//     (`[...document.querySelectorAll('input[type=file]')].map(i => ({id:i.id, name:i.name}))`)
//     and pass its id/name here. Playwright's setInputFiles drives a hidden input fine — it does
//     not require visibility — so nothing has to be un-hidden or clicked first.
// `name` is a plain filename in the workspace (getFilePath throws a clear, listing-included
// error if it's missing).
export async function fileUpload(taskId, userId, { ref, name, selector, frame, timeout = 10000 } = {}) {
  const page = await resolvePage(taskId, userId);
  const root = resolveRoot(page, frame);
  if (!ref && !selector) return { error: "Pass either `ref` (from a snapshot) or `selector` (a CSS selector for the file input)." };
  let filePath;
  try {
    filePath = getFilePath(userId, name);
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
  try {
    const locator = selector ? root.locator(selector) : root.locator(`aria-ref=${ref}`);
    await locator.setInputFiles(filePath, { timeout });
    return { result: `attached ${path.basename(filePath)}` };
  } catch (e) {
    const msg = String(e.message ?? e);
    // The classic case: the model passed the ref of the visible "Attach" button, not the input.
    const hint = /not an HTMLInputElement/i.test(msg)
      ? " — that ref isn't the file input itself. The input is a separate, usually hidden <input type=file>; find its id/name via exec_js and pass it as `selector`."
      : "";
    return { error: msg + hint };
  }
}

// --- shell: arbitrary commands, but jailed to this user's file workspace. ---
// This deliberately reintroduces general command execution, which the rest of this codebase
// avoids on purpose (grep is the only way to explore scraped page content — no general bash, to
// limit blast radius from prompt injection). The use case that justifies it: editing a real
// résumé means `pip install pdfplumber`, run a python script, write the new PDF back — an
// open-ended toolchain no fixed set of tools covers. The blast radius is contained instead of
// avoided:
//   - cwd is the user's workspace; nothing else is passed as a relative anchor.
//   - the child env is rebuilt from scratch — only PATH/LANG/LC_ALL survive from the parent,
//     plus HOME and TMPDIR pointed back inside the workspace. WALLET_MASTER_KEY, every *_API_KEY,
//     SESSION_SECRET, the Browserbase creds — none of it is visible to the child.
//   - on macOS the whole thing runs under `sandbox-exec` with a profile that denies reading file
//     *contents* and all writes under the user's home directory EXCEPT the workspace subtree
//     (last-match-wins in SBPL). That blocks the bytes of .env, data/wallet/, data/browserbase/,
//     the source tree, ~/.ssh, ~/.aws — while leaving /usr, /System, /opt/homebrew etc. readable
//     so python/node/java actually run. Network is allowed (pip needs it).
//   - the deny is `file-read-data`, NOT `file-read*`: path metadata / `realpath()` stays allowed
//     everywhere. Confirmed directly (a live CSE 331 homework run): denying `file-read*` broke
//     `java` outright — the JVM classloader `realpath()`s each classpath entry, and the
//     workspace's own ancestor dirs (`~/projects/...`, `data/files/`) sit under $HOME but outside
//     the re-allowed workspace subpath, so the stat was denied and no app class would load
//     (`javac` writes without canonicalizing, so it worked, which made it look like a classpath
//     bug). `file-read-data` still blocks every `cat`/`open()` of a secret's contents; being able
//     to `stat` a path you already know isn't a meaningful leak.
//   - output is capped (1MB) and the call is killed after `timeout` ms, same as runGrep.
// Not covered: Linux has no sandbox-exec, so on a Linux host (Railway) only the cwd + stripped
// env apply and a determined injection could still read world-readable paths outside the
// workspace. A real Linux jail is a container/nsjail boundary, not attempted here.
const SHELL_TIMEOUT_MS = 120_000;
const SHELL_MAX_BUFFER = 1024 * 1024;

function buildSandboxProfile(workspace) {
  const home = process.env.HOME || "/Users";
  // allow-default, then deny reading file contents (+ all writes) under $HOME, then carve the
  // workspace back in. `file-read-data` not `file-read*`, so `realpath()` and other metadata
  // lookups still work everywhere (the JVM classloader needs them — see the note above).
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-read-data file-write* (subpath ${JSON.stringify(home)}))`,
    `(allow file-read-data file-write* (subpath ${JSON.stringify(workspace)}))`,
  ].join("\n");
}

export async function runShell(taskId, userId, { cmd } = {}) {
  if (!cmd || !String(cmd).trim()) return { error: "cmd is required." };
  const workspace = workspaceDir(userId);
  const tmp = workspaceTmpDir(userId);

  // From-scratch env: the child sees nothing the parent didn't explicitly hand it.
  const env = {
    PATH: process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: workspace,
    TMPDIR: tmp,
    LANG: process.env.LANG || "en_US.UTF-8",
    LC_ALL: process.env.LC_ALL || "en_US.UTF-8",
  };

  const isMac = process.platform === "darwin";
  const file = isMac ? "sandbox-exec" : "/bin/bash";
  // `bash -c`, not `-lc` — a login shell would try to source ~/.bash_profile, which the sandbox
  // denies, spraying "Operation not permitted" into every result's stderr. PATH is already
  // inherited explicitly via `env` above, so nothing is lost.
  const args = isMac
    ? ["-p", buildSandboxProfile(workspace), "/bin/bash", "-c", String(cmd)]
    : ["-c", String(cmd)];

  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: workspace,
      env,
      timeout: SHELL_TIMEOUT_MS,
      maxBuffer: SHELL_MAX_BUFFER,
    });
    return { stdout: redactSecretValues(taskId, stdout), stderr: redactSecretValues(taskId, stderr), code: 0 };
  } catch (e) {
    if (e.killed && e.signal === "SIGTERM") {
      return { error: `Command timed out after ${SHELL_TIMEOUT_MS / 1000}s.`, code: 124 };
    }
    if (e.code === "ERR_CHILD_PROCESS_STDOUT_MAXBUFFER" || /maxBuffer/i.test(e.message ?? "")) {
      return { error: `Output exceeded ${SHELL_MAX_BUFFER / 1024}KB. Redirect to a file in the workspace and read it in pieces.`, code: 1 };
    }
    // A non-zero exit is normal shell behavior, not an infra error — hand back the streams and
    // the code so the model can react (e.g. a failed `pip install` it needs to retry differently).
    return {
      stdout: redactSecretValues(taskId, e.stdout ?? ""),
      stderr: redactSecretValues(taskId, e.stderr ?? String(e.message ?? e)),
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}
