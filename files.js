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
// user's request. At rest this is just local disk — on Railway, data/ is a persistent volume,
// so files survive deploys. The three functions that actually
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

// Photos the person sends in chat. Each is held under `.chat-photos/<id>.<ext>` (hidden — not in
// list_files) the moment it arrives; it only becomes a real workspace file, one upload_file can
// attach, when the main agent saves it under a name of its own choosing (savePhotoAs, its
// save_photo tool). The chat's own copy (media.js) is just a short-lived display cache.
const PHOTO_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif", "image/heic": "heic" };

function chatPhotoDir(userId) {
  const dir = path.join(workspaceDir(userId), ".chat-photos");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Returns the held photo's id, or null if `dataUrl` isn't a base64 data URI.
export function stashChatPhoto(userId, dataUrl) {
  const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(String(dataUrl || ""));
  if (!m) return null;
  const id = Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(path.join(chatPhotoDir(userId), `${id}.${PHOTO_EXT[m[1]] || "jpg"}`), Buffer.from(m[2], "base64"));
  return id;
}

// Copies a held photo into the workspace as `name` (the photo's own extension added if `name` has
// none). Throws an agent-readable error for an unknown id or a name that's already taken.
export function savePhotoAs(userId, id, name) {
  const held = fs.readdirSync(chatPhotoDir(userId)).find((f) => f.startsWith(`${id}.`));
  if (!held) throw new Error(`No photo with id "${id}".`);
  const ext = path.extname(held);
  let n = assertPlainName(name);
  if (!path.extname(n)) n += ext;
  const dest = path.join(workspaceDir(userId), n);
  if (fs.existsSync(dest)) throw new Error(`A file named "${n}" already exists — pick another name.`);
  fs.copyFileSync(path.join(chatPhotoDir(userId), held), dest);
  registerFile(userId, n);
  return n;
}

// A file the person picks in the app (a resume PDF, a form to fill in). Saved straight into the
// workspace under its own name — path pieces stripped, and a " (2)" suffix if that name is taken —
// so list_files shows it and upload_file can attach it. Returns the name it ended up with.
export function saveUploadedFile(userId, name, buf) {
  const base = path.basename(String(name ?? "").replace(/\\/g, "/")).replace(/[\0\r\n]/g, "").trim();
  let n = !base || base.startsWith(".") ? `upload${path.extname(base)}` : base;
  const ext = path.extname(n);
  const stem = n.slice(0, n.length - ext.length);
  const dir = workspaceDir(userId);
  for (let i = 2; fs.existsSync(path.join(dir, n)); i++) n = `${stem} (${i})${ext}`;
  fs.writeFileSync(path.join(dir, n), buf);
  registerFile(userId, n);
  return n;
}

export function deleteFile(userId, name) {
  const n = assertPlainName(name);
  fs.rmSync(path.join(workspaceDir(userId), n), { recursive: true, force: true });
  const manifest = readManifest(userId);
  delete manifest[n];
  writeManifest(userId, manifest);
}

// Recursive listing of the ENTIRE workspace, dotfiles included — the phone app's Memory tab uses
// this so people can see everything actually built for them (the .memory/ notebook, but also
// whatever else a thread wrote directly into the workspace — a `README.md`/`degree-progress.md`
// style folder a context-gathering thread made, not just top-level files). Deliberately different
// from `listFiles` above, which stays flat/non-recursive and hides dotfiles — that one's for the
// MODEL's own use (list_files), this one's for a person actually looking. Excludes `.tmp` (shell
// scratch space), `_manifest.json`, and `onboarding.json` (internal bookkeeping, not something
// built for them).
// Directory names to skip anywhere in the tree — build/package-manager scratch, not anything
// built FOR the person. Confirmed directly as a real problem: `HOME` is set to the workspace
// itself for the shell sandbox (tools.js's runShell), so `pip install` leaves
// `Library/Caches/pip/...` (macOS) or `.cache/pip` (Linux/Railway) behind, and `npm install`
// leaves `.npm/...` — without this filter, either one alone was hundreds of opaque cache blobs
// burying the actual content. `.thread-notes` and `scratch` (below) are excluded for a different
// reason each — see their own comments; neither is junk in the same sense as the rest of this set.
const WORKSPACE_JUNK_DIRS = new Set(["Library", ".cache", ".npm", "__pycache__", "node_modules", ".git", ".thread-notes", "scratch"]);
export function listWorkspaceFilesRecursive(userId) {
  const root = workspaceDir(userId);
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".tmp" || entry.name === ".chat-photos" || entry.name === "_manifest.json" || entry.name === "onboarding.json") continue;
      if (entry.isDirectory() && WORKSPACE_JUNK_DIRS.has(entry.name)) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relPath);
      else out.push(relPath);
    }
  };
  walk(root, "");
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

// True for anything worth showing as text in the Memory tab's viewer — everything else (a PDF, an
// image, a saved-page .html dump) gets a "can't preview" message instead of raw/garbled bytes.
function isTextPreviewable(name) {
  const mime = guessMime(name);
  return mime.startsWith("text/") || mime === "application/json" || /\.(md|html|htm|log|js|css|csv)$/i.test(name);
}

// One workspace file's content by its relative path (as listWorkspaceFilesRecursive returns it).
// Resolves and checks the real path stays under the workspace root — relPath comes from the phone
// app, over the network, so it's untrusted even though it's normally just echoing back what
// listWorkspaceFilesRecursive gave it. Returns { binary: true } instead of content for anything
// not text-previewable, rather than dumping raw bytes as mangled "text".
export function readWorkspaceFileForDisplay(userId, relPath) {
  const root = workspaceDir(userId);
  const full = path.resolve(root, String(relPath || ""));
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  if (!isTextPreviewable(relPath)) return { binary: true };
  try {
    return { content: fs.readFileSync(full, "utf8") };
  } catch {
    return null;
  }
}

// A thread's own compact "current state" note — where it's at, what's done, what's next — kept
// short and rewritten from scratch each time (see agent.js's compactThreadHistory), not a log.
// Exists purely so a long-running thread (tracking something over many turns, e.g. "help me
// prepare for my robotics quiz") doesn't have to keep its entire growing message history live in
// context forever; this is what gets checked instead once older turns are trimmed out. Scoped to
// one taskId and never reused after that thread ends (no "pick this back up later" case) — deleted
// outright when it does (`deleteThreadNote`, called from agent.js's runTask). Not for a person to
// read (excluded from the Memory tab's listing, above) — it's the thread's own working note to
// itself, not a record of anything.
function threadNoteFile(userId, taskId) {
  const dir = path.join(workspaceDir(userId), ".thread-notes");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${assertPlainName(taskId)}.md`);
}

export function readThreadNote(userId, taskId) {
  try {
    return fs.readFileSync(threadNoteFile(userId, taskId), "utf8").trim();
  } catch {
    return "";
  }
}

export function writeThreadNote(userId, taskId, text) {
  fs.writeFileSync(threadNoteFile(userId, taskId), String(text || "").trim() + "\n");
}

export function deleteThreadNote(userId, taskId) {
  fs.rmSync(threadNoteFile(userId, taskId), { force: true });
}

// A thread's own scratch space — for a file it's only saving to read/grep back TODAY (a page's
// text dumped out to search through, a batch of scraped listings), not because it's actually worth
// keeping. Confirmed directly as a real problem otherwise: a shopping thread's own "polo-shirts.txt"/
// "shirts.txt" working files had nowhere else to go, so they landed straight in the workspace root
// and sat there forever — clutter in the Memory tab, with zero chance of being useful again once
// that one task was done. `scratch/<taskId>/` keeps that separate (and per-thread, since several
// threads share one workspace) and `deleteThreadScratch` (called when the thread ends, agent.js's
// runTask) actually cleans it up, unlike a workspace file saved anywhere else, which is presumed
// worth keeping unless a thread explicitly deletes it itself.
export function threadScratchDir(userId, taskId) {
  const dir = path.join(workspaceDir(userId), "scratch", assertPlainName(taskId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function deleteThreadScratch(userId, taskId) {
  fs.rmSync(path.join(workspaceDir(userId), "scratch", assertPlainName(taskId)), { recursive: true, force: true });
}
