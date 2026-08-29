// Dead-simple long-term memory: which sites the user uses for what, and site-specific facts.
// One markdown file per user (data/memory/<safe userId>.md, gitignored) — same local-disk,
// per-user-by-construction posture as wallet.js (safeUserId first; no code path resolves one
// user's file from another's request). The file *is* the store — no db, no embeddings.
//
// Two sections:
//   ## Sites & tools  — task intent -> the site/app they do it on ("resume -> Overleaf",
//                       "pizza -> order on DoorDash", "CS homework -> edstem.org").
//   ## Site notes     — one "### <domain>" block per site holding whatever's worth keeping:
//                       usual/last orders, which doc holds what, events signed up for, a repo
//                       they work on and what they're building.
//
// Read path: the whole file goes into the system prompt at task start (it stays small).
// Write path: the task agent itself calls `update_memory` with the full rewritten file right
// before it finishes — it already has the full context of what just happened, so there's no
// separate summarization/curation LLM call.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";

const MEMORY_DIR = path.join(process.cwd(), "data", "memory");

const SITES_HEADING = "## Sites & tools";
const NOTES_HEADING = "## Site notes";

// Matches wallet.js — a user id only ever picks a file inside MEMORY_DIR, never escapes it.
function safeUserId(userId) {
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function memoryPath(userId) {
  return path.join(MEMORY_DIR, `${safeUserId(userId)}.md`);
}

function template() {
  return [
    "# Memory",
    "",
    SITES_HEADING,
    "<!-- task intent → site/app, e.g. \"resume → Overleaf\", \"pizza → order on DoorDash\" -->",
    "",
    NOTES_HEADING,
    "<!-- one \"### domain\" block per site: usual/last orders, which doc holds what, events signed up for, repos + what they're building -->",
    "",
  ].join("\n");
}

// Always returns something for the agent to read/edit — the on-disk file, or the empty
// template if this user has none yet.
export function readMemory(userId) {
  const p = memoryPath(userId);
  return existsSync(p) ? readFileSync(p, "utf8") : template();
}

// The `update_memory` tool. Takes the COMPLETE rewritten file from the agent, checks it still
// has both section headings (a cheap guard against a truncated / malformed write), and saves
// it. On any problem the existing file is left untouched and the agent gets an error back.
export function writeMemory(userId, markdown) {
  const md = String(markdown ?? "").trim();
  if (!md) return { error: "empty markdown — memory not updated" };
  for (const h of [SITES_HEADING, NOTES_HEADING]) {
    if (!md.includes(h)) return { error: `markdown is missing the "${h}" heading — memory not updated, resend the full file with both headings` };
  }
  mkdirSync(MEMORY_DIR, { recursive: true });
  writeFileSync(memoryPath(userId), md.endsWith("\n") ? md : md + "\n");
  return { result: "memory updated" };
}
