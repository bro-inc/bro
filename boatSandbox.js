// Keeps a single boat.dev sandbox (see boat-browser/) stopped whenever nobody's using it, and
// resumes it on demand — the actual cost lever for that host. boat-browser/proxy.mjs's own lazy
// Chrome launch/idle-kill only saves the sandbox's own RAM; boat.dev bills for the sandbox VM's
// wall-clock uptime regardless of what's running inside it (confirmed in boat-browser/README's own
// Cost section), so the only real saving comes from stopping the whole sandbox, not just Chrome.
//
// Entirely opt-in via BOAT_SANDBOX_ID — every export here is a no-op with it unset, so a
// cloud-browser (Railway) or Browser Use Cloud deployment that never sets it pays zero cost for
// this file existing. Scoped to the one shared box, same as REMOTE_CDP_URL/REMOTE_CDP_TOKEN today
// — not wired into browserAssignments.js's per-user dedicated boxes, which is a separate, bigger
// feature (real per-user sandbox provisioning) nobody's built yet.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hasAnyRemoteCdpBrowser } from "./tools.js";

const execFileAsync = promisify(execFile);

const SANDBOX_ID = process.env.BOAT_SANDBOX_ID || null;
const IDLE_STOP_MS = Number(process.env.BOAT_IDLE_STOP_MS) || 15 * 60 * 1000; // matches agent.js's PARK_IDLE_TIMEOUT_MS
const SWEEP_INTERVAL_MS = 60 * 1000;
const RESUME_POLL_MS = 3000;
const RESUME_TIMEOUT_MS = 90 * 1000;

let lastActiveAt = Date.now();
let ensuring = null; // in-flight ensureBoatSandboxRunning() promise — dedupes a burst of concurrent callers

// `boat info --json` prints exactly one JSON object, but `resume`/`stop`/`new` stream one JSON
// line per lifecycle event (created/state/ready/...) and only the LAST line is the final result —
// confirmed directly as a real, previously-untested bug: naively `JSON.parse`-ing the whole stdout
// blob threw on every resume/stop call ("Unexpected non-whitespace character after JSON"), so
// ensureBoatSandboxRunning's resume path had never actually completed successfully end to end
// before now (every earlier resume in this project was done by hand, never through this code).
// Splitting on newlines and parsing the last non-empty one handles both shapes the same way.
async function boatJson(args) {
  const { stdout } = await execFileAsync("boat", [...args, "--json"], { timeout: 30000 });
  const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

// Docs only firmly commit to "stopped" as a real, stable state name for the DOWN side — the full
// state enum isn't documented (confirmed directly: neither the CLI reference nor the hosting docs
// list it), and "archived" turned out to be a real state name too, not just wording on a fallback
// page (see ensureBoatSandboxRunning below — a sandbox can apparently go further dormant than
// plain "stopped", and the old code here never accounted for that, silently doing nothing for an
// archived sandbox and leaving connectOverCDP to fail as the only symptom). So rather than listing
// every DOWN state (a moving target this doesn't have visibility into), this keys off an allowlist
// of known-UP states instead — anything not in it (and not "stopping", handled separately) is
// treated as needing a resume attempt, whatever boat.dev happens to call it.
const UP_STATES = new Set(["ready", "running", "idle"]);

// `boat info --json`'s result nests everything under `.sandbox` (confirmed live:
// {"sandbox":{"state":"idle",...}}, no top-level `state` at all — this alone explains an earlier
// "is \"undefined\" — resuming" log line, a real bug, not a fluke). `resume`/`new`'s final event
// line instead has `state` at the top level with no `.sandbox` wrapper. Checking both covers every
// shape actually seen from this CLI so far.
async function getState() {
  const info = await boatJson(["info", SANDBOX_ID]);
  return info.state ?? info.sandbox?.state;
}

// Re-registers this sandbox's public preview route (boat-browser/setup.sh's own `boat host self
// 9223 --public` — run there exactly once, at first creation, and never since). Confirmed live:
// the sandbox's internal IP changes on every resume, and boat.dev's own hosting docs promise
// "calling it again for the same sandbox and port returns the same URL" — so this is safe and
// idempotent (REMOTE_CDP_URL in .env never needs to change), but re-running it is what actually
// points the route at wherever the sandbox landed THIS time. Run via `boat ssh` (the sandbox's own
// pre-authenticated `boat` CLI, same as setup.sh used originally) rather than assuming whatever
// registered the route at creation time is still good indefinitely.
async function reregisterHost() {
  try {
    await execFileAsync("boat", ["ssh", SANDBOX_ID, "--", "boat host self 9223 --public --json"], { timeout: 30000 });
    console.log(`[boat-sandbox] ${SANDBOX_ID} host route re-registered`);
  } catch (e) {
    console.error(`[boat-sandbox] host re-register failed: ${e.message ?? e}${e.stderr ? ` — stderr: ${e.stderr}` : ""}`);
  }
}

// Call this on every real use of the boat browser (tools.js's resolvePage) — marks it active NOW,
// separate from ensureBoatSandboxRunning below, so a burst of tool calls against an
// already-running sandbox still resets the idle clock without each one paying for a `boat info`
// round trip.
export function markBoatSandboxActive() {
  lastActiveAt = Date.now();
}

// Awaited from tools.js's resolvePage right before connecting, on every call — cheap (one `boat
// info`) when the sandbox is already running, which is the common case.
export async function ensureBoatSandboxRunning() {
  if (!SANDBOX_ID) return;
  markBoatSandboxActive();
  if (ensuring) return ensuring;
  ensuring = (async () => {
    try {
      let state = await getState();
      // "stopping" means the idle sweep's own stop is still mid-flight (snapshotting, can take a
      // few minutes) — resuming into that is a real race (confirmed as a plausible flakiness
      // source alongside the sweep's own bug above), so wait it out to "stopped" first rather than
      // firing `boat resume` at a sandbox still in the middle of shutting down.
      if (state === "stopping") {
        const stopDeadline = Date.now() + RESUME_TIMEOUT_MS;
        while (state === "stopping" && Date.now() < stopDeadline) {
          await new Promise((r) => setTimeout(r, RESUME_POLL_MS));
          state = await getState();
        }
      }
      if (UP_STATES.has(state)) return; // already up — nothing to do
      // Not up, not mid-stop — could be "stopped", "archived", or some other dormant state boat.dev
      // hasn't documented; try to resume it regardless of the exact name, same call either way.
      console.log(`[boat-sandbox] ${SANDBOX_ID} is "${state}" — resuming`);
      await boatJson(["resume", SANDBOX_ID, "--no-auto-stop"]);
      const deadline = Date.now() + RESUME_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (UP_STATES.has(await getState())) {
          console.log(`[boat-sandbox] ${SANDBOX_ID} resumed`);
          await reregisterHost();
          return;
        }
        await new Promise((r) => setTimeout(r, RESUME_POLL_MS));
      }
      console.error(`[boat-sandbox] ${SANDBOX_ID} still not up after ${RESUME_TIMEOUT_MS}ms — proceeding anyway, the CDP connect right after this will surface a real error if it's genuinely not up`);
      await reregisterHost(); // best-effort even on a timeout — the sandbox may be up despite getState() not confirming it yet
    } catch (e) {
      // Best-effort: a transient `boat info`/`resume` failure (CLI auth hiccup, API blip) shouldn't
      // block using a sandbox that may already be fine — the real connectOverCDP attempt right
      // after this is the actual source of truth.
      console.error(`[boat-sandbox] ensure failed: ${e.message ?? e}${e.stderr ? ` — stderr: ${e.stderr}` : ""}`);
    } finally {
      ensuring = null;
    }
  })();
  return ensuring;
}

// Self-starting, like heartbeats.js's own sweep loop — no explicit wiring needed from server.js.
// No-op forever if BOAT_SANDBOX_ID was never set.
setInterval(async () => {
  if (!SANDBOX_ID) return;
  try {
    if (hasAnyRemoteCdpBrowser()) { lastActiveAt = Date.now(); return; }
    if (Date.now() - lastActiveAt < IDLE_STOP_MS) return;
    const state = await getState();
    // Not up (see UP_STATES's own comment — covers "stopped"/"archived"/whatever else boat.dev
    // calls a down state) — nothing to stop. "stopping" specifically: a stop is ALREADY in flight
    // (snapshotting the whole disk, confirmed live to take multiple minutes) and boat.dev rejects a
    // second concurrent stop on the same sandbox; without this check, every sweep tick during that
    // window re-issued one anyway, logging a real, if harmless, error once a minute for as long as
    // the stop took (seen directly: 20 straight `Command failed: boat stop ... --json` lines for
    // one stop cycle).
    if (!UP_STATES.has(state)) return; // "stopping" is also not in UP_STATES, so this covers it too
    console.log(`[boat-sandbox] idle ${Math.round((Date.now() - lastActiveAt) / 60000)}m with no live browser — stopping ${SANDBOX_ID}`);
    await boatJson(["stop", SANDBOX_ID]);
  } catch (e) {
    // e.stderr/e.stdout (execFile's own rejection carries both) are what actually explains a
    // real failure — e.message alone is just "Command failed: boat stop ... --json", uninformative
    // on its own (confirmed directly: that's all the sweep ever logged before this).
    console.error(`[boat-sandbox] idle sweep error: ${e.message ?? e}${e.stderr ? ` — stderr: ${e.stderr}` : ""}`);
  }
}, SWEEP_INTERVAL_MS).unref();
