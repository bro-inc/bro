// Dead-simple long-term memory: who the user is, which sites they use for what, and
// site-specific facts (including which login to use for which purpose on a site). One
// markdown file per user (data/memory/<safe userId>.md, gitignored) — same local-disk,
// per-user-by-construction posture as wallet.js (safeUserId first; no code path resolves one
// user's file from another's request). The file *is* the store — no db, no embeddings.
//
// Three sections:
//   ## About me     — name / preferred name / pronouns; emails (which context each is for);
//                     phone; location; links; job-application answers; internships/jobs
//                     applied to.
//   ## Sites & tools — task intent -> the site/app they do it on.
//   ## Site notes    — one "### <domain>" block per site: which login to use for which
//                      purpose (a site can have two, e.g. school vs personal email), last/
//                      usual order with the actual items, which doc holds what, events
//                      signed up for, a repo they work on and what they're building.
//
// Read path: readMemory() -> the whole file goes into the system prompt at task start.
//
// Write path: the agent calls update_memory({note}) in agent.js whenever it learns something
// durable, phrased with the task context it has ("uses their school email for the Overleaf
// resume", "picked their personal Google account here", "ordered a Large Cheese Garlic
// Pizza", "submitted the NVIDIA intern app"). The tool returns immediately; foldNote() runs
// in the background: it hands the model the WHOLE current file plus the note and asks for the
// whole file back, so a note can overwrite or correct an existing fact, not just append.
// Folds are serialised per user; runTask awaits drainMemory(userId) once at the end so a
// one-shot process doesn't exit mid-write.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";
import { llm, provider } from "./llm.js";

const MEMORY_DIR = path.join(process.cwd(), "data", "memory");

const ABOUT_HEADING = "## About me";
const SITES_HEADING = "## Sites & tools";
const NOTES_HEADING = "## Site notes";
const HEADINGS = [ABOUT_HEADING, SITES_HEADING, NOTES_HEADING];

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
    ABOUT_HEADING,
    "<!-- name / preferred name / pronouns; emails (and which context each is for); phone; location; links; job-app answers (work authorization, sponsorship, relocation, years of X, notice period, referral source, salary); companies applied to -->",
    "",
    SITES_HEADING,
    "<!-- task intent → site/app, e.g. \"resume → Overleaf\", \"pizza → order on DoorDash\" -->",
    "",
    NOTES_HEADING,
    "<!-- one \"### domain\" block per site: which login to use for which purpose, last/usual order with the actual items, which doc holds what, events signed up for, repos + what they're building -->",
    "",
  ].join("\n");
}

export function readMemory(userId) {
  const p = memoryPath(userId);
  return existsSync(p) ? readFileSync(p, "utf8") : template();
}

function writeMemory(userId, md) {
  mkdirSync(MEMORY_DIR, { recursive: true });
  writeFileSync(memoryPath(userId), md.endsWith("\n") ? md : md + "\n");
}

function foldPrompt(currentFile, note) {
  const today = new Date().toISOString().slice(0, 10);
  return `You keep a long-term memory file about ONE user for a browser agent that runs tasks for them. Below is the current file, then a note the agent just wrote about something it learned. Rewrite the file IN FULL, folding the note in. Output only the new file — no preamble, no code fence.

Where things go:
- ${ABOUT_HEADING}: facts about the user themselves — name, preferred name, pronouns, email addresses (note which context each is for), phone, location, links (GitHub/LinkedIn/portfolio), standard job-application answers (work authorization, sponsorship, relocation, years of experience with X, notice period, how they heard about a role, salary expectation), and a running list of internships/jobs they've applied to (company — role — date).
- ${SITES_HEADING}: "task intent → site/app" bullets — which site or app they use for a kind of task.
- ${NOTES_HEADING}: site-specific facts under "### <domain>" subsections — which login to use for which purpose on that site (a site can have more than one, e.g. a school email for coursework and a personal email for everything else — keep both, don't collapse them), their last or usual order *with the actual items*, which document holds what, an event they signed up for, a repo they work on and what they're building.

The note reflects what's true now: if it contradicts something already in the file, OVERWRITE the old fact — don't keep both. Keep everything else in the file that's still true. Keep all three headings. The file must read as true right now — no changelog, no "previously X, now Y". Today is ${today}.

Current file:
---
${currentFile}
---

The note:
---
${note}
---`;
}

async function runFold(userId, note) {
  const res = await llm.chat.completions.create({
    model: provider.model,
    messages: [{ role: "user", content: foldPrompt(readMemory(userId), note) }],
  });
  let out = res.choices[0].message.content?.trim();
  if (!out) return { error: "memory fold returned nothing — file left unchanged" };
  out = out.replace(/^```(?:markdown|md)?\s*\n/, "").replace(/\n```\s*$/, "").trim();
  for (const h of HEADINGS) {
    if (!out.includes(h)) return { error: `memory fold dropped "${h}" — file left unchanged` };
  }
  writeMemory(userId, out);
  return { result: "memory updated" };
}

// One promise chain per user so concurrent update_memory calls apply one after another
// instead of racing on the file write.
const chains = new Map();

// Fire-and-forget from the task's point of view: queues the fold and returns its promise.
// agent.js does NOT await this in the tool loop (so it adds no latency) — it awaits
// drainMemory(userId) once, at the end of runTask.
export function foldNote(userId, note) {
  const clean = String(note ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return Promise.resolve({ error: "empty note" });
  const next = (chains.get(userId) ?? Promise.resolve())
    .catch(() => {})
    .then(() => runFold(userId, clean));
  chains.set(userId, next);
  return next;
}

export function drainMemory(userId) {
  return (chains.get(userId) ?? Promise.resolve()).catch(() => {});
}
