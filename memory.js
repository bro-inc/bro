// Dead-simple long-term memory: who the user is, which sites they use for what, and
// site-specific facts. One markdown file per user (data/memory/<safe userId>.md, gitignored)
// — same local-disk, per-user-by-construction posture as wallet.js (safeUserId first; no code
// path resolves one user's file from another's request). The file *is* the store — no db, no
// embeddings.
//
// Three sections:
//   ## About me       — name / preferred name / pronouns, emails (and which context each is
//                       for), phone, location, links, and the standard job-application
//                       answers (work authorization, sponsorship, relocation, years of X,
//                       notice period, referral source, salary expectation).
//   ## Sites & tools   — task intent -> the site/app they do it on ("resume -> Overleaf",
//                       "pizza -> order on DoorDash", "CS homework -> edstem.org").
//   ## Site notes      — one "### <domain>" block per site: usual/last orders, which doc holds
//                       what, events signed up for, a repo they work on and what they build.
//
// Read path: the whole file goes into the system prompt at task start (it stays small).
// Write path: every time the user answers an ask_user question, agent.js calls updateFromQA
// with the Q&A pairs; one deepseek-v4-flash call folds anything durable into the right
// section and rewrites the file. Ephemeral answers (a quantity, a date, a one-time code) are
// dropped. There's no separate end-of-task pass and no model-facing memory tool.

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
    "<!-- name / preferred name / pronouns; emails (and which context each is for); phone; location; links; job-app answers: work authorization, sponsorship, relocation, years of X, notice period, referral source, salary -->",
    "",
    SITES_HEADING,
    "<!-- task intent → site/app, e.g. \"resume → Overleaf\", \"pizza → order on DoorDash\" -->",
    "",
    NOTES_HEADING,
    "<!-- one \"### domain\" block per site: usual/last orders, which doc holds what, events signed up for, repos + what they're building -->",
    "",
  ].join("\n");
}

// Always returns something for the task loop to inject — the on-disk file, or the empty
// template if this user has none yet.
export function readMemory(userId) {
  const p = memoryPath(userId);
  return existsSync(p) ? readFileSync(p, "utf8") : template();
}

function writeMemory(userId, md) {
  mkdirSync(MEMORY_DIR, { recursive: true });
  writeFileSync(memoryPath(userId), md.endsWith("\n") ? md : md + "\n");
}

function updatePrompt(currentFile, qa) {
  const today = new Date().toISOString().slice(0, 10);
  const pairs = qa.map(({ question, answer }) => `Q: ${question}\nA: ${answer}`).join("\n\n");
  return `You keep a long-term memory file about ONE user for a browser agent that runs tasks for them. Below is the current file, then some questions the user just answered during a task. Rewrite the file IN FULL, folding in anything durably useful. Output only the new file — no preamble, no code fence.

Where things go:
- ${ABOUT_HEADING}: facts about the user themselves — name, preferred name, pronouns, email addresses (note which context each is for), phone, location, links (GitHub/LinkedIn/portfolio), and standard job-application answers (work authorization, sponsorship, relocation, years of experience with X, notice period, how they heard about a role, salary expectation).
- ${SITES_HEADING}: "task intent → site/app" bullets — which site or app they use for a kind of task.
- ${NOTES_HEADING}: site-specific facts under "### <domain>" subsections — usual/last order on a site, which document holds what, an event they signed up for, a repo they work on and what they're building.

Ignore answers that only mattered for the task in hand (a quantity, a date, a seat choice, a one-time code) — don't record those. Keep everything already in the file that's still true; only change what these answers add or correct. Keep all three headings. The file must read as true right now (no changelog, no "previously X, now Y"). Today is ${today}.

Current file:
---
${currentFile}
---

Questions the user just answered:
---
${pairs}
---`;
}

// Called by agent.js right after ask_user resolves. Fire-and-forget from the task's point of
// view: on any failure the existing file is left untouched and the caller just logs it.
export async function updateFromQA(userId, qa) {
  const pairs = (qa || []).filter((p) => p && p.question && p.answer != null && String(p.answer).trim() !== "");
  if (!pairs.length) return { result: "no answers to record" };

  const res = await llm.chat.completions.create({
    model: provider.model,
    messages: [{ role: "user", content: updatePrompt(readMemory(userId), pairs) }],
  });
  let out = res.choices[0].message.content?.trim();
  if (!out) return { error: "memory update returned nothing — file left unchanged" };
  out = out.replace(/^```(?:markdown|md)?\s*\n/, "").replace(/\n```\s*$/, "").trim();
  for (const h of HEADINGS) {
    if (!out.includes(h)) return { error: `memory update dropped "${h}" — file left unchanged` };
  }
  writeMemory(userId, out);
  return { result: "memory updated" };
}
