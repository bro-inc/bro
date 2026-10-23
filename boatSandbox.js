// boat.dev sandboxes (see boat-browser/) as the self-hosted browser, resumed on demand and stopped
// whenever nobody's using them — the actual cost lever for that host: boat.dev bills a sandbox VM's
// wall-clock uptime regardless of what runs inside it (boat-browser/README's Cost section), so the
// only real saving is stopping the whole sandbox, not just Chrome.
//
// Two modes, both opt-in (every export is a no-op with neither set):
//   - BOAT_TEMPLATE_ID — one sandbox PER USER. The first time someone's thread needs a browser, the
//     template (a stopped boat-browser sandbox nobody has ever logged into) is forked into their
//     own sandbox and re-keyed (boat-browser/setup.sh's rekey.sh: its own CDP token and public
//     URL), and that { sandboxId, url, token } is remembered against their userId under data/. A
//     fork is up in seconds, so this happens lazily, on first use, rather than at signup. Each
//     sandbox is its own Chrome with its own profile — people never share cookies or logins.
//   - BOAT_SANDBOX_ID — the older single shared sandbox, addressed by REMOTE_CDP_URL/TOKEN.
//
// The `boat` CLI does the work. With BOAT_API_KEY set (a deployment with no `boat` installed) the
// Linux binary is downloaded once into data/bin/ and signed in with that key on first use;
// otherwise whatever `boat` is on PATH (a dev machine's own signed-in CLI) is used.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { hasAnyRemoteCdpBrowser, userHasLiveRemoteBrowser } from "./tools.js";

const execFileAsync = promisify(execFile);

const TEMPLATE_ID = process.env.BOAT_TEMPLATE_ID || null;
const SHARED_ID = process.env.BOAT_SANDBOX_ID || null;
const IDLE_STOP_MS = Number(process.env.BOAT_IDLE_STOP_MS) || 15 * 60 * 1000; // matches agent.js's PARK_IDLE_TIMEOUT_MS
const SWEEP_INTERVAL_MS = 60 * 1000;
const RESUME_POLL_MS = 3000;
const RESUME_TIMEOUT_MS = 90 * 1000;

const DATA_DIR = path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "boat-sandboxes.json");

/** True when every user gets their own sandbox (tools.js routes browsers through userBoatBrowser). */
export const boatPerUser = !!TEMPLATE_ID;

// ---- the boat CLI ------------------------------------------------------------------------------

let cliReady = null; // in-flight/finished setup promise, resolving to the binary's path

function boatBin() {
  if (!process.env.BOAT_API_KEY) return Promise.resolve("boat");
  if (cliReady) return cliReady;
  cliReady = (async () => {
    const bin = path.join(DATA_DIR, "bin", "boat");
    if (!fs.existsSync(bin)) {
      const arch = process.arch === "arm64" ? "arm64" : "x64";
      const os = process.platform === "darwin" ? "darwin" : "linux";
      const res = await fetch(`https://boat.dev/api/boat/cli/download?platform=${os}-${arch}&channel=prod`);
      if (!res.ok) throw new Error(`boat CLI download failed: ${res.status}`);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, Buffer.from(await res.arrayBuffer()), { mode: 0o755 });
      console.log(`[boat-sandbox] downloaded boat CLI to ${bin}`);
    }
    await new Promise((resolve, reject) => {
      const child = execFile(bin, ["login", "--key-stdin", "--no-update"], { timeout: 30000 }, (err) =>
        err ? reject(new Error(`boat login failed: ${err.message}${err.stderr ? ` — ${err.stderr}` : ""}`)) : resolve());
      child.stdin.end(process.env.BOAT_API_KEY);
    });
    console.log("[boat-sandbox] boat CLI signed in with BOAT_API_KEY");
    return bin;
  })().catch((e) => {
    cliReady = null; // let the next call retry rather than caching a failure forever
    throw e;
  });
  return cliReady;
}

// `info --json` prints one JSON object, but `new`/`fork`/`resume`/`stop` stream one JSON line per
// lifecycle event and only the LAST line is the final result — so parse the last non-empty line.
async function boatJson(args, { timeout = 30000 } = {}) {
  const bin = await boatBin();
  const { stdout } = await execFileAsync(bin, ["--json", "--no-update", ...args], { timeout });
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

// With --json, boat reports its own errors as a JSON line on stdout ({"code","error"}), not stderr —
// so a failed command's real reason is in e.stdout.
const errText = (e) => {
  const out = String(e.stdout ?? "").trim().split("\n").filter(Boolean).pop();
  return `${e.message ?? e}${e.stderr ? ` — stderr: ${e.stderr}` : ""}${out ? ` — ${out.slice(0, 300)}` : ""}`;
};

// ---- one sandbox's lifecycle ---------------------------------------------------------------------

// boat.dev doesn't document its full state enum ("archived" turned up as a real down state), so
// this keys off known-UP states: anything else (bar "stopping") gets a resume attempt.
const UP_STATES = new Set(["ready", "running", "idle"]);

// `info` nests everything under `.sandbox`; `resume`/`fork`'s final line has `state` at top level.
async function getState(id) {
  const info = await boatJson(["info", id]);
  return info.state ?? info.sandbox?.state;
}

// The sandbox's internal IP changes on every resume; re-running `boat host self` points its public
// route back at it. Idempotent — the same sandbox+port always gets the same URL, so a stored
// REMOTE_CDP_URL / per-user url never changes.
async function reregisterHost(id) {
  try {
    await boatJson(["exec", "--timeout", "60", id, "boat host self 9223 --public --json"], { timeout: 70000 });
  } catch (e) {
    console.error(`[boat-sandbox] ${id} host re-register failed: ${errText(e)}`);
  }
}

async function waitUntilUp(id) {
  const deadline = Date.now() + RESUME_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (UP_STATES.has(await getState(id))) return true;
    await new Promise((r) => setTimeout(r, RESUME_POLL_MS));
  }
  return false;
}

const lastActiveAt = new Map(); // sandboxId -> ms
const ensuring = new Map(); // sandboxId -> in-flight ensureRunning promise (dedupes a burst of callers)

function ensureRunning(id) {
  lastActiveAt.set(id, Date.now());
  if (ensuring.has(id)) return ensuring.get(id);
  const p = (async () => {
    let state = await getState(id);
    // "stopping" = the idle sweep's own stop is mid-flight (snapshotting, can take minutes) —
    // resuming into that races it, so wait it out first.
    const stopDeadline = Date.now() + RESUME_TIMEOUT_MS;
    while (state === "stopping" && Date.now() < stopDeadline) {
      await new Promise((r) => setTimeout(r, RESUME_POLL_MS));
      state = await getState(id);
    }
    if (UP_STATES.has(state)) return;
    console.log(`[boat-sandbox] ${id} is "${state}" — resuming`);
    await boatJson(["resume", id, "--no-auto-stop"], { timeout: 120000 });
    if (!(await waitUntilUp(id))) console.error(`[boat-sandbox] ${id} still not up after ${RESUME_TIMEOUT_MS}ms — trying anyway`);
    await reregisterHost(id);
    console.log(`[boat-sandbox] ${id} resumed`);
  })().finally(() => ensuring.delete(id));
  ensuring.set(id, p);
  return p;
}

// ---- per-user sandboxes ------------------------------------------------------------------------

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
}

// A fork comes from the template's latest snapshot. boat.dev can archive a sandbox that's sat
// stopped a while, and whether an archived one forks isn't documented — so if a fork fails, wake
// the template, stop it again (a fresh snapshot), and retry once.
async function forkTemplate() {
  try {
    return await boatJson(["fork", TEMPLATE_ID, "--no-auto-stop"], { timeout: 120000 });
  } catch (e) {
    console.error(`[boat-sandbox] fork of template ${TEMPLATE_ID} failed (${errText(e)}) — refreshing its snapshot and retrying`);
    await ensureRunning(TEMPLATE_ID);
    await boatJson(["stop", TEMPLATE_ID], { timeout: 120000 });
    const deadline = Date.now() + 5 * 60 * 1000;
    while ((await getState(TEMPLATE_ID)) !== "stopped" && Date.now() < deadline) await new Promise((r) => setTimeout(r, RESUME_POLL_MS));
    return await boatJson(["fork", TEMPLATE_ID, "--no-auto-stop"], { timeout: 120000 });
  }
}

// Give a forked sandbox its own token and URL (rekey.sh) and record them. Retried: a fork that
// reports itself up can still refuse `exec` for a few seconds (seen in production). Recording the
// sandbox the moment it's forked, before this runs, means a failure here never orphans it — the
// next call finishes setting up the same sandbox instead of forking another.
async function finishSetup(userId, id) {
  if (!(await waitUntilUp(id))) throw new Error(`sandbox ${id} never came up`);
  let lastErr;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const ran = await boatJson(["exec", "--timeout", "120", id, "~/boat-browser/rekey.sh"], { timeout: 130000 });
      if (ran.exitCode !== 0) throw new Error(`rekey.sh exited ${ran.exitCode}: ${String(ran.stderr).slice(-300)}`);
      const out = String(ran.stdout).trim().split("\n").filter(Boolean);
      const { url, token } = JSON.parse(out[out.length - 1]);
      const store = loadStore();
      store[userId] = { ...store[userId], sandboxId: id, url, token };
      saveStore(store);
      console.log(`[boat-sandbox] ${userId} -> ${id} (${url})`);
      return store[userId];
    } catch (e) {
      lastErr = e;
      console.error(`[boat-sandbox] rekey on ${id} failed (attempt ${attempt}/5): ${errText(e)}`);
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  throw lastErr;
}

// Fork the template into this user's own sandbox, record it right away, then set it up.
async function provision(userId) {
  console.log(`[boat-sandbox] provisioning a sandbox for ${userId} from template ${TEMPLATE_ID}`);
  const forked = await forkTemplate();
  const id = forked.id ?? forked.sandbox?.id;
  if (!id) throw new Error(`boat fork returned no sandbox id: ${JSON.stringify(forked).slice(0, 300)}`);
  const store = loadStore();
  store[userId] = { sandboxId: id, createdAt: new Date().toISOString() };
  saveStore(store);
  return finishSetup(userId, id);
}

const userEnsuring = new Map(); // userId -> in-flight userBoatBrowser promise

/** tools.js's resolvePage, per-user mode: this user's own sandbox, created on first use and resumed
 *  if stopped — resolves to { url, token } to connect to. */
export function userBoatBrowser(userId) {
  if (userEnsuring.has(userId)) return userEnsuring.get(userId);
  const p = (async () => {
    let record = loadStore()[userId];
    if (record) {
      try {
        await ensureRunning(record.sandboxId);
      } catch (e) {
        // A sandbox deleted out from under us (by hand, or by boat.dev — including its data expiring
        // after 14 days stopped) — give them a fresh one.
        if (!/not.?found|404|no such|snapshot_data_expired/i.test(errText(e))) throw e;
        console.error(`[boat-sandbox] ${userId}'s sandbox ${record.sandboxId} is gone — reprovisioning`);
        record = null;
      }
    }
    if (!record) record = await provision(userId);
    else if (!record.url) record = await finishSetup(userId, record.sandboxId); // a setup that failed partway
    lastActiveAt.set(record.sandboxId, Date.now());
    return { url: record.url, token: record.token };
  })()
    .catch((e) => {
      console.error(`[boat-sandbox] couldn't get ${userId} a browser: ${errText(e)}`);
      throw e;
    })
    .finally(() => userEnsuring.delete(userId));
  userEnsuring.set(userId, p);
  return p;
}

// ---- the shared sandbox (BOAT_SANDBOX_ID) ----------------------------------------------------------

/** Called on every real use of a remote browser (tools.js's resolvePage) — keeps the idle clock
 *  honest without a `boat info` round trip each time. */
export function markBoatSandboxActive(userId) {
  if (SHARED_ID) lastActiveAt.set(SHARED_ID, Date.now());
  if (TEMPLATE_ID && userId) {
    const record = loadStore()[userId];
    if (record) lastActiveAt.set(record.sandboxId, Date.now());
  }
}

/** Shared mode only: resume the one sandbox before connecting. Best-effort — the CDP connect right
 *  after is the real source of truth. */
export async function ensureBoatSandboxRunning() {
  if (!SHARED_ID) return;
  try {
    await ensureRunning(SHARED_ID);
  } catch (e) {
    console.error(`[boat-sandbox] ensure failed: ${errText(e)}`);
  }
}

// ---- idle sweep --------------------------------------------------------------------------------------

async function stopIfIdle(id, inUse) {
  if (inUse) { lastActiveAt.set(id, Date.now()); return; }
  // Never seen active since this process started (e.g. right after a deploy): start its clock now
  // rather than stopping something that may be about to get used.
  if (!lastActiveAt.has(id)) { lastActiveAt.set(id, Date.now()); return; }
  if (Date.now() - lastActiveAt.get(id) < IDLE_STOP_MS) return;
  // Already down, or "stopping" (a stop in flight — boat.dev rejects a second one): nothing to do.
  if (!UP_STATES.has(await getState(id))) return;
  console.log(`[boat-sandbox] ${id} idle ${Math.round((Date.now() - lastActiveAt.get(id)) / 60000)}m — stopping`);
  await boatJson(["stop", id], { timeout: 120000 });
}

setInterval(async () => {
  const work = [];
  if (SHARED_ID) work.push([SHARED_ID, hasAnyRemoteCdpBrowser()]);
  if (TEMPLATE_ID) for (const [userId, r] of Object.entries(loadStore())) work.push([r.sandboxId, userHasLiveRemoteBrowser(userId)]);
  for (const [id, inUse] of work) {
    try {
      await stopIfIdle(id, inUse);
    } catch (e) {
      console.error(`[boat-sandbox] idle sweep error on ${id}: ${errText(e)}`);
    }
  }
}, SWEEP_INTERVAL_MS).unref();
