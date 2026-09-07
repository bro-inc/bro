// Per-user long-term memory — the assistant's own notebook about the person, plain markdown.
// There are NO memory tools: the agent reads it because it's always injected into context (global
// memory every main-agent turn, per-site memory on navigate), and writes it with the ordinary
// jailed `shell` — append a line, rewrite one, merge duplicates, reorganize.
//
// It lives as a hidden subtree of the file workspace so the shell (cwd = workspace) reaches it by
// plain relative path and `list_files` (skips dotfiles) never shows it as an uploadable document:
//   <workspace>/.memory/MEMORY.md          — global: preferences, people, recurring facts
//   <workspace>/.memory/sites/<domain>.md  — per-site: what was ordered here last time, which
//                                            login is used, the résumé filename
//
// Same single-machine known gap as files.js / wallet.js — at rest this is local disk, ephemeral
// on Railway. Never executed, only read back into the model's context as prose.

import fs from "node:fs";
import path from "node:path";
import { workspaceDir } from "./files.js";

// Soft guidance only (surfaced in the prompt, not enforced here) — the global file is injected
// every main-agent turn and a site file on every navigate to that site, so it has to stay small.
export const GLOBAL_MEMORY_SOFT_CAP = 12_000; // chars
export const SITE_MEMORY_SOFT_CAP = 6_000;

// Relative paths the agent uses from inside a `shell` call (cwd is the workspace).
export const GLOBAL_MEMORY_PATH = ".memory/MEMORY.md";
export const siteMemoryPath = (domain) => `.memory/sites/${normalizeDomain(domain)}.md`;

// Created on first touch (any read below hits this) so the shell always finds the dir there.
function memoryDir(userId) {
  const dir = path.join(workspaceDir(userId), ".memory");
  fs.mkdirSync(path.join(dir, "sites"), { recursive: true });
  return dir;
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
