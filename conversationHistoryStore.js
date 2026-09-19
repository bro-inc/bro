// Disk persistence for agent.js's mainAgentHistory — plain file I/O only, no trimming/business
// logic (that stays in agent.js, which already owns CONTEXT_WINDOW/trimMainAgentHistory). Exists
// because mainAgentHistory used to be an in-memory-only Map: it survived a sign-out/sign-in fine
// (same running process) but not a real server restart/redeploy, which silently wiped every
// user's conversation — confirmed directly as a real, live gap, by request, right after two
// ordinary code-deploy redeploys did exactly that. Same per-user-JSON-file shape as
// heartbeats.js/files.js/wallet.js (one flat store, not tucked into files.js's per-user workspace
// — this isn't a document the user ever sees or uploads), and the same known limitation: one
// process, one box, fine for now.
import fs from "node:fs";
import path from "node:path";

const HISTORY_ROOT = path.join(process.cwd(), "data", "main-agent-history");
fs.mkdirSync(HISTORY_ROOT, { recursive: true });

// Same sanitizer as heartbeats.js/files.js/wallet.js — userId isn't filesystem-safe as-is.
function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every history store operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function fileFor(userId) {
  return path.join(HISTORY_ROOT, `${safeUserId(userId)}.json`);
}

/** The messages array last saved for this user, or null if there's nothing on disk yet (a
 *  brand-new user, or one who's never had a turn since this store existed). Null, not [], so the
 *  caller (agent.js) can tell "nothing persisted" apart from "persisted as genuinely empty" —
 *  only the former should fall back to the client's own plain-text seed. */
export function loadHistory(userId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileFor(userId), "utf8"));
    return Array.isArray(parsed?.messages) ? parsed.messages : null;
  } catch {
    return null;
  }
}

/** Overwrites this user's persisted history — called every turn right after mainAgentHistory.set,
 *  with the exact same (already-trimmed) array, so what's on disk never drifts from what's in
 *  memory. The file holds { userId, messages } rather than a bare array for the same reason
 *  heartbeats.js's store does: safeUserId() is lossy (e.g. "google:123" and "google_123" collapse
 *  to the same filename), so anything that ever needs to enumerate files back into real userIds
 *  has one to read, even though nothing does yet. */
export function saveHistory(userId, messages) {
  fs.writeFileSync(fileFor(userId), JSON.stringify({ userId, messages }, null, 2));
}

export function deleteHistory(userId) {
  fs.rmSync(fileFor(userId), { force: true });
}

/** Every real (unsanitized) userId that has ever had a turn saved — i.e. every user who's actually
 *  been through onboarding, whether or not they've messaged since. The first real use of the
 *  {userId, messages} shape's own reason for existing (see saveHistory's comment): backfilling a
 *  standing pulse heartbeat for already-onboarded users at startup, without waiting for them to
 *  message again first. Corrupt/unreadable files are skipped, not thrown. */
export function listAllUserIds() {
  let files;
  try {
    files = fs.readdirSync(HISTORY_ROOT).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const ids = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(HISTORY_ROOT, file), "utf8"));
      if (parsed?.userId) ids.push(parsed.userId);
    } catch {
      // corrupt/partial file — skip it, same as sweep loops elsewhere in this codebase
    }
  }
  return ids;
}
