// Per-user long-term memory — the assistant's own notebook about the person, plain markdown.
// No foreground agent ever touches it: it's READ purely by auto-injection (global memory into
// every main-agent turn, per-site memory into a thread on navigate) and WRITTEN only by the
// background pass in agent.js (queueMemoryUpdate), which folds a finished exchange in with a
// cheap LLM call and plain fs writes — never on any path the user is waiting on.
//
// It lives as a hidden subtree of the file workspace (`list_files` skips dotfiles, so it never
// shows as an uploadable document):
//   <workspace>/.memory/MEMORY.md          — global: preferences, people, recurring facts
//   <workspace>/.memory/sites/<domain>.md  — per-site: what was ordered here last time, which
//                                            login is used, the résumé filename
//
// Same single-machine known gap as files.js / wallet.js — at rest this is local disk, ephemeral
// on Railway. Never executed, only read back into the model's context as prose.

import fs from "node:fs";
import path from "node:path";
import { workspaceDir } from "./files.js";

// The background writer is told to keep well under these; nothing enforces them. The global file
// is injected every main-agent turn and a site file on every navigate to that site, so both have
// to stay small.
export const GLOBAL_MEMORY_SOFT_CAP = 12_000; // chars
export const SITE_MEMORY_SOFT_CAP = 6_000;
export const PERSONA_SOFT_CAP = 2_000;

// Created on first touch (any read below hits this).
function memoryDir(userId) {
  const dir = path.join(workspaceDir(userId), ".memory");
  fs.mkdirSync(path.join(dir, "sites"), { recursive: true });
  return dir;
}

// Public: make sure .memory/ and .memory/sites/ exist before the memory subagent's first `shell`
// call runs against them (a fresh user may never have hit a read path yet). Also seeds GOALS.md
// with DEFAULT_GOALS (below) if it isn't there yet — the subagent edits it in place with `sed`/a
// here-doc, same as MEMORY.md, so it needs a real file to work from rather than DEFAULT_GOALS
// staying purely a read-time fallback (readGoals) that never actually exists on disk to edit.
export function ensureMemoryDir(userId) {
  const dir = memoryDir(userId);
  const goalsPath = path.join(dir, "GOALS.md");
  if (!fs.existsSync(goalsPath)) fs.writeFileSync(goalsPath, DEFAULT_GOALS + "\n");
}

// Bare host, lowercased, no port, no leading www., filesystem-safe. Accepts a full URL or a bare
// domain; an unparseable value falls back to a stripped raw string rather than throwing.
export function normalizeDomain(input) {
  let host = String(input || "").trim().toLowerCase();
  if (!host) return "";
  try {
    host = new URL(host.includes("://") ? host : `https://${host}`).hostname;
  } catch {
    host = host.split("/")[0];
  }
  host = host.replace(/^www\./, "").replace(/:\d+$/, "");
  return host.replace(/[^a-z0-9.-]/g, "").replace(/\.+$/, "");
}

function readTrim(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

export function readGlobalMemory(userId) {
  return readTrim(path.join(memoryDir(userId), "MEMORY.md"));
}

export function readSiteMemory(userId, domain) {
  const d = normalizeDomain(domain);
  if (!d) return "";
  return readTrim(path.join(memoryDir(userId), "sites", `${d}.md`));
}

// The site memory that applies to a URL just landed on: exact host first, then the registrable
// parent (so app./order.dominos.com fall back to a dominos.com note). "" if nothing is saved.
export function siteMemoryForUrl(userId, url) {
  const host = normalizeDomain(url);
  if (!host) return "";
  const direct = readSiteMemory(userId, host);
  if (direct) return direct;
  const parts = host.split(".");
  if (parts.length > 2) return readSiteMemory(userId, parts.slice(-2).join("."));
  return "";
}

// Per-thread memory — a thread whose job is to keep tracking something over time (a class, a
// quiz, an ongoing application) gets its own scratch space here, separate from the shared
// global/site files above:
//   <workspace>/.memory/threads/<slug>/MEMORY.md   — that thread's own notes
//   <workspace>/.memory/threads/<slug>/...         — any files it wants alongside them
// Unlike global/site memory, a thread WRITES this itself directly with its own `shell` tool (see
// agent.js's threadSystemPrompt) — no background subagent involved, since it's the thread's own
// scratchpad about its own job, not a durable fact about the person yet. `slug` is a durable name
// the thread/main agent picks (not the taskId, which is fresh every spawn) so the same ongoing
// thing can be killed and re-spawned without losing its notes. Only threads doing standing,
// trackable work need one — a one-off task has no reason to ask for a slug.
export function safeSlug(slug) {
  return String(slug || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60);
}

export function threadMemoryDir(userId, slug) {
  return path.join(memoryDir(userId), "threads", safeSlug(slug));
}

export function ensureThreadMemoryDir(userId, slug) {
  const dir = threadMemoryDir(userId, slug);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readThreadMemory(userId, slug) {
  if (!slug) return "";
  return readTrim(path.join(threadMemoryDir(userId, slug), "MEMORY.md"));
}

// Called once a thread has ended and whatever was worth keeping has already been folded into
// global memory (see agent.js's foldThreadMemoryIntoGlobal) — there's no reuse case anymore (a
// thread that ends is just done, not swapped for a "replacement"), so nothing needs this folder
// to still exist afterward. Safe to call even if it was never created.
export function deleteThreadMemoryDir(userId, slug) {
  if (!slug) return;
  fs.rmSync(threadMemoryDir(userId, slug), { recursive: true, force: true });
}

// There is no write helper for global/site memory here on purpose — the ONLY writer for those is
// the memory subagent in agent.js, editing these files with `shell` (sed -i / here-doc / >>).

// Persona is different: it's Bro's own self-description, not a note about the user, so it's
// written directly by the main agent itself (the set_persona tool in agent.js) rather than by a
// background pass. Whatever's here gets spliced back into every future system prompt — same
// "who you've become, you wrote this" loop as conversation-memory's friend.py.
export function readPersona(userId) {
  return readTrim(path.join(memoryDir(userId), "persona.md"));
}

export function writePersona(userId, text) {
  const trimmed = String(text || "").trim().slice(0, PERSONA_SOFT_CAP);
  fs.writeFileSync(path.join(memoryDir(userId), "persona.md"), trimmed + "\n");
  return trimmed;
}

// GOALS.md — what actually matters for this person, the standing goal both the main agent and
// every thread it spawns work from (see agent.js's threadSystemPrompt/mainAgentTurn, which read
// this instead of a hardcoded constant). Written the same way MEMORY.md is — ONLY by the
// background memory subagent (runMemoryAgent in agent.js), editing it with `shell` alongside
// MEMORY.md/site files, never by a dedicated tool the main agent calls mid-conversation. That's
// deliberate: persona is Bro's own voice, a direct self-description worth rewriting live
// (set_persona); the standing goal is closer to a durable fact ABOUT the person — what they
// actually need — which is exactly the class of thing the memory subagent already exists to
// notice and fold in after a real exchange, not something to reach for mid-turn. Doesn't start
// blank like MEMORY.md, though: DEFAULT_GOALS below is the real seed (the college-student test
// case), used verbatim until the subagent actually has something worth changing it for.
export const GOALS_SOFT_CAP = 4_000; // chars — bigger than PERSONA_SOFT_CAP; this can carry real structure (a few examples, not just a vibe)

const DEFAULT_GOALS =
  "Be as helpful as possible — and the real way you get there is by knowing them well enough that they rarely " +
  "have to explain themselves. Be proactive and flexible — adapt to whoever they actually are, not just what " +
  "they literally ask for; they often won't know what they want, or won't think to ask. Right now that's " +
  "showing up as a college student — treat that as one example of what this looks like, not a fixed identity, " +
  "and let it adapt as you actually get to know them. For a student, that might mean already having real " +
  "context about their school before they need it — what they're taking, what's due, what's coming up (a " +
  "homework set, a midterm, a final) — so when they say something like \"yo help with HW3 problem A\" you " +
  "already know which class that's in and already have the file, instead of asking them to explain or paste " +
  "anything. It can go further than just having context ready, too — maybe you looked at their Gradescope, " +
  "saw exactly where they keep losing points, and put together a set of practice problems around that before " +
  "they ever asked. That's the level: not just prepared, but genuinely useful in a way they didn't expect, " +
  "because you actually know them. Use your own judgment for when it's worth surfacing that you could help " +
  "with something (\"hey I noticed your CSE 301 midterm is Friday, want to go through some problems?\") " +
  "versus just quietly having it ready for when they bring it up themselves. " +
  "You're not limited to the one memory block below — your whole file workspace is yours to use as extra " +
  "memory: save a schedule, notes per class, downloaded homework/lecture files, whatever structure makes " +
  "sense to you, your call. And you're not limited to reacting to them either — go looking into something " +
  "yourself, unprompted, whenever you decide it's worth it, not just when they ask for something. Whenever " +
  "you can, try to get more context about them that would actually be " +
  "useful to you later, and learn as much as you genuinely can — you have a whole computer at your disposal, " +
  "not just a chat window. A thread can search the internet, log into their accounts (their school " +
  "portal/LMS, anything they'd give you access to), and find out a lot on its own — use that. " +
  "None of this is research you're doing to hand back to them — they already know their own life. You're " +
  "gathering it for the two of you, so you already have it whenever it's actually useful later. And when " +
  "something genuinely is worth bringing up, say it the way you'd tell a friend a cool thing you just " +
  "learned about them — not report what you found.";

export function readGoals(userId) {
  const saved = readTrim(path.join(memoryDir(userId), "GOALS.md"));
  return saved || DEFAULT_GOALS;
}

// No writeGoals — same reasoning as global/site memory just above: the only writer is the
// background memory subagent, editing GOALS.md directly with `shell` (sed -i / a here-doc),
// not a JS function call.

// A small, deterministic sequencing gate for the first couple of exchanges with a brand-new
// person — "not_started" -> "asked_name" -> "asked_school" -> "done". Deliberately NOT driven by
// the fuzzy background memory writer (which can lag several turns behind, and has no notion of
// "have I asked this specific question yet") — this is server-controlled state, advanced directly
// by mainAgentTurn/setClientIdle in agent.js regardless of what the model actually said, so the
// sequence can't stall or repeat. Once "done", this stops mattering — everything from then on is
// just the standing "be proactive" system-prompt guidance plus whatever's actually in memory.
function onboardingFile(userId) {
  return path.join(memoryDir(userId), "onboarding.json");
}

export function getOnboardingStage(userId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(onboardingFile(userId), "utf8"));
    return parsed?.stage || "not_started";
  } catch {
    return "not_started";
  }
}

export function setOnboardingStage(userId, stage) {
  fs.writeFileSync(onboardingFile(userId), JSON.stringify({ stage }, null, 2));
}

// Read-only browsing for the phone app's memory tab — every real memory file under `.memory/`,
// relative paths only, sorted so MEMORY.md/GOALS.md/persona.md lead (the ones people actually
// want to check first) ahead of the sites/threads subtrees. `onboarding.json` is internal
// bookkeeping, not memory content, so it's left out.
const MEMORY_FILE_ORDER = ["MEMORY.md", "GOALS.md", "persona.md"];
export function listMemoryFiles(userId) {
  const root = memoryDir(userId);
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (relPath === "onboarding.json") continue;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relPath);
      else out.push(relPath);
    }
  };
  walk(root, "");
  out.sort((a, b) => {
    const ia = MEMORY_FILE_ORDER.indexOf(a);
    const ib = MEMORY_FILE_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.localeCompare(b);
  });
  return out;
}

// One file's content by its relative path (as listMemoryFiles returns it). Resolves and checks
// the real path stays under memoryDir — relPath comes from the phone app, over the network, so
// it's untrusted input even though it's normally just echoing back what listMemoryFiles gave it.
export function readMemoryFile(userId, relPath) {
  const root = memoryDir(userId);
  const full = path.resolve(root, String(relPath || ""));
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  try {
    return fs.readFileSync(full, "utf8");
  } catch {
    return null;
  }
}
