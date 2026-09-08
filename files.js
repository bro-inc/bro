// Per-user file workspace — a flat directory of real files the agent can save into (browser
// downloads land here automatically), upload from (into a job application's file input), and
// edit in place (via the jailed `shell` tool — install pdfplumber/docx, run a python script,
// write resume_v2.pdf back out). Deliberately dumb: the directory IS the file list. There's no
// database, no ids, no content-addressing — a file's name is its key, `data/files/<safe
// userId>/<name>`. `_manifest.json` alongside them is best-effort metadata only (where a
// download came from, its mime, when it landed); the directory listing is always the source of
// truth, so a file a shell script drops in still shows up in list_files with no manifest entry.
//
// Per-user isolation is by construction, same as wallet.js: every exported function takes
// `userId` first and there is no code path that resolves one user's workspace from another
// user's request. At rest this is just local disk — Railway's filesystem is ephemeral per
// deploy, so this is the single-machine version of the feature, exactly the same known gap
// wallet.js and the Browser Use Cloud per-user profile carry. The three functions that actually
// touch bytes (`workspaceDir`, `getFilePath`, `registerFile` + the fs calls in listFiles) are
// the whole surface a later S3/R2 backend has to reimplement — nothing above them knows or
// cares where the bytes live.

import fs from "node:fs";
import path from "node:path";

const FILES_ROOT = path.join(process.cwd(), "data", "files");

// userId (e.g. "google:1234567890") isn't filesystem-safe as-is — same sanitizer as wallet.js
// and tools.js's Browser Use Cloud profile. Only affects the directory name; nothing security-
// relevant is keyed off it.
function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every file-workspace operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

// Absolute path to this user's workspace, created on first use so it self-heals after a fresh
// deploy (same reasoning as tools.js's SNAPSHOT_DIR). This is also the cwd every `shell` call
// runs in and the directory browser downloads are saved into.
export function workspaceDir(userId) {
  const dir = path.join(FILES_ROOT, safeUserId(userId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// A scratch dir for the shell's TMPDIR/pip build files, kept inside the workspace so the
// sandbox profile (which only grants write access under the workspace) doesn't have to poke a
// hole for the system temp dir.
export function workspaceTmpDir(userId) {
  const dir = path.join(workspaceDir(userId), ".tmp");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Reject anything that could escape the workspace — a name is a single path segment, nothing
// else. The agent never has a reason to pass a slash here (it's a flat store), and a
// prompt-injected page trying to get upload_file to read /etc/passwd dies right here rather
// than at the sandbox layer.
function assertPlainName(name) {
  const n = String(name ?? "").trim();
  if (!n || n === "." || n === ".." || n.includes("/") || n.includes("\\") || n.includes("\0")) {
    throw new Error(`Invalid file name: ${JSON.stringify(name)}. Use a plain file name with no path.`);
  }
  return n;
}

function manifestPath(userId) {
  return path.join(workspaceDir(userId), "_manifest.json");
}

function readManifest(userId) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(userId), "utf8"));
  } catch {
    return {};
  }
}

function writeManifest(userId, manifest) {
  fs.writeFileSync(manifestPath(userId), JSON.stringify(manifest, null, 2));
}

const MIME_BY_EXT = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".rtf": "application/rtf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
};

export function guessMime(name) {
  return MIME_BY_EXT[path.extname(String(name)).toLowerCase()] || "application/octet-stream";
}

// Everything in the workspace, newest first. Reads the directory (the source of truth) and
// layers manifest metadata on top where it exists — a file dropped in by a shell script has no
// manifest row and still appears, just with mime guessed from its extension and no sourceUrl.
// Hidden files, the manifest itself, and the .tmp scratch dir are excluded. Subdirectories
// (e.g. a pip --target install) are listed as a single entry marked isDir so the agent knows
// they're there without the listing exploding.
export function listFiles(userId) {
  const dir = workspaceDir(userId);
  const manifest = readManifest(userId);
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  const files = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "_manifest.json") continue;
    const full = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    const meta = manifest[entry.name] || {};
    files.push({
      name: entry.name,
      isDir: entry.isDirectory(),
      size: stat.size,
      mime: entry.isDirectory() ? "inode/directory" : meta.mime || guessMime(entry.name),
      savedAt: meta.savedAt || stat.mtime.toISOString(),
      ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
    });
  }
  files.sort((a, b) => (a.savedAt < b.savedAt ? 1 : -1));
  return files;
}

// Absolute path for a file that must already exist — used by upload_file (to hand Playwright a
// real path) and anywhere else that needs to read bytes. Throws a clear, agent-readable error
// if the name is bogus or the file isn't there.
export function getFilePath(userId, name) {
  const n = assertPlainName(name);
  const full = path.join(workspaceDir(userId), n);
  if (!fs.existsSync(full)) {
    const have = listFiles(userId).map((f) => f.name);
    throw new Error(`No file named "${n}" in the workspace. Files present: ${have.length ? have.join(", ") : "(none)"}.`);
  }
  return full;
}

// Record/refresh metadata for a file that is ALREADY on disk in the workspace (a browser
// download that Playwright just saved, or a file the agent wrote via shell and wants tagged
// with where it came from). Never writes file bytes itself — that's the caller's job — so it
// stays trivial to swap when the bytes move to object storage.
export function registerFile(userId, name, { sourceUrl, mime } = {}) {
  const n = assertPlainName(name);
  const manifest = readManifest(userId);
  manifest[n] = {
    mime: mime || guessMime(n),
    savedAt: new Date().toISOString(),
    ...(sourceUrl ? { sourceUrl } : {}),
  };
  writeManifest(userId, manifest);
  return { name: n, ...manifest[n] };
}

export function deleteFile(userId, name) {
  const n = assertPlainName(name);
  fs.rmSync(path.join(workspaceDir(userId), n), { recursive: true, force: true });
  const manifest = readManifest(userId);
  delete manifest[n];
  writeManifest(userId, manifest);
}
