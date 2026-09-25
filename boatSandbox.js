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

async function boatJson(args) {
  const { stdout } = await execFileAsync("boat", [...args, "--json"], { timeout: 30000 });
  return JSON.parse(stdout);
}

// Docs only firmly commit to "stopped" as a real, stable state name (the rest of the state
// machine — "ready", "running", whatever a mid-resume state is called — isn't guaranteed enough
// to match exactly), so both directions here key off that one value rather than a specific
// "it's definitely ready" string: resume whenever we see "stopped", and after resuming, just wait
// until we stop seeing it. If the timeout below is hit anyway, this still returns rather than
// throwing — an actually-not-ready sandbox will fail the real CDP connect right after with a clear
// error, which is a fine fallback, better than hanging a thread's tool call forever on a guess.
async function getState() {
  const info = await boatJson(["info", SANDBOX_ID]);
  return info.state;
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
      if (state !== "stopped") return;
      console.log(`[boat-sandbox] ${SANDBOX_ID} is stopped — resuming`);
      await boatJson(["resume", SANDBOX_ID, "--no-auto-stop"]);
      const deadline = Date.now() + RESUME_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if ((await getState()) !== "stopped") {
          console.log(`[boat-sandbox] ${SANDBOX_ID} resumed`);
          return;
        }
        await new Promise((r) => setTimeout(r, RESUME_POLL_MS));
      }
      console.error(`[boat-sandbox] ${SANDBOX_ID} still reports stopped after ${RESUME_TIMEOUT_MS}ms — proceeding anyway, the CDP connect right after this will surface a real error if it's genuinely not up`);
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
    // "stopped" — nothing to do. "stopping" — a stop is ALREADY in flight (snapshotting the whole
    // disk, confirmed live to take multiple minutes) and boat.dev rejects a second concurrent stop
    // on the same sandbox; without this check, every sweep tick during that window re-issued one
    // anyway, logging a real, if harmless, error once a minute for as long as the stop took (seen
    // directly: 20 straight `Command failed: boat stop ... --json` lines for one stop cycle).
    if (state === "stopped" || state === "stopping") return;
    console.log(`[boat-sandbox] idle ${Math.round((Date.now() - lastActiveAt) / 60000)}m with no live browser — stopping ${SANDBOX_ID}`);
    await boatJson(["stop", SANDBOX_ID]);
  } catch (e) {
    // e.stderr/e.stdout (execFile's own rejection carries both) are what actually explains a
    // real failure — e.message alone is just "Command failed: boat stop ... --json", uninformative
    // on its own (confirmed directly: that's all the sweep ever logged before this).
    console.error(`[boat-sandbox] idle sweep error: ${e.message ?? e}${e.stderr ? ` — stderr: ${e.stderr}` : ""}`);
  }
}, SWEEP_INTERVAL_MS).unref();
