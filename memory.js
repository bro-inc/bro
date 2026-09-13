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
// call runs against them (a fresh user may never have hit a read path yet).
export function ensureMemoryDir(userId) {
  memoryDir(userId);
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
