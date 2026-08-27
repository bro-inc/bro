// Unit checks for the per-user file workspace + the jailed shell. Run:
//   node --env-file=.env test-files.js
// The --env-file matters for the "secrets aren't visible to the child" check — it needs
// WALLET_MASTER_KEY actually set in THIS process so the test proves the shell child doesn't
// inherit it.

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { workspaceDir, listFiles, getFilePath, registerFile, deleteFile } from "./files.js";
import { runShell } from "./tools.js";

const USER = `test-files-${process.pid}`;
const dir = workspaceDir(USER);
let pass = 0;
const ok = (name) => {
  pass++;
  console.log(`  ok  ${name}`);
};

try {
  // --- files.js ---------------------------------------------------------------
  fs.writeFileSync(path.join(dir, "resume.pdf"), "%PDF-1.4 fake\n");
  registerFile(USER, "resume.pdf", { sourceUrl: "https://example.com/resume.pdf" });

  const files = listFiles(USER);
  assert.equal(files.length, 1, "one file listed");
  assert.equal(files[0].name, "resume.pdf");
  assert.equal(files[0].mime, "application/pdf");
  assert.equal(files[0].sourceUrl, "https://example.com/resume.pdf");
  ok("listFiles surfaces a registered file with metadata");

  assert.equal(getFilePath(USER, "resume.pdf"), path.join(dir, "resume.pdf"));
  ok("getFilePath resolves an existing file");

  assert.throws(() => getFilePath(USER, "nope.pdf"), /No file named "nope\.pdf"/);
  ok("getFilePath throws a listing-included error for a missing file");

  for (const bad of ["../x", "a/b", "..", ".", "x\0y"]) {
    assert.throws(() => getFilePath(USER, bad), /Invalid file name/, `rejects ${JSON.stringify(bad)}`);
  }
  ok("path-escape names are rejected before touching disk");

  // --- shell: basic behavior ----------------------------------------------------
  const pwd = await runShell(USER, USER, { cmd: "pwd" });
  assert.equal(pwd.code, 0);
  assert.equal(pwd.stdout.trim(), fs.realpathSync(dir), "cwd is the workspace");
  ok("shell runs with cwd pinned to the workspace");

  const wrote = await runShell(USER, USER, { cmd: "echo 'hello from shell' > note.txt" });
  assert.equal(wrote.code, 0);
  assert.ok(
    listFiles(USER).some((f) => f.name === "note.txt"),
    "shell-written file shows up in listFiles",
  );
  ok("a file created by shell appears in the workspace listing");

  const nonzero = await runShell(USER, USER, { cmd: "ls definitely-not-here" });
  assert.notEqual(nonzero.code, 0, "non-zero exit code preserved");
  assert.match(nonzero.stderr, /definitely-not-here/);
  ok("non-zero exit comes back with stderr instead of throwing");

  // --- shell: the jail --------------------------------------------------------
  assert.ok(process.env.WALLET_MASTER_KEY, "test must run with --env-file=.env so this check is meaningful");
  const secret = await runShell(USER, USER, { cmd: "echo \"[$WALLET_MASTER_KEY]\"" });
  assert.equal(secret.stdout.trim(), "[]", "WALLET_MASTER_KEY is not in the child env");
  ok("secrets from the parent env are not visible to the shell child");

  const envDump = await runShell(USER, USER, { cmd: "env | grep -iE 'API_KEY|SECRET|BROWSERBASE' || true" });
  assert.equal(envDump.stdout.trim(), "", "no *_API_KEY / *_SECRET / BROWSERBASE var leaked");
  ok("no API-key/secret env vars leak into the shell");

  if (process.platform === "darwin") {
    const repoEnv = path.join(process.cwd(), ".env");
    const readEnv = await runShell(USER, USER, { cmd: `cat ${JSON.stringify(repoEnv)}` });
    assert.notEqual(readEnv.code, 0, "reading the repo .env from the sandbox must fail");
    assert.equal((readEnv.stdout || "").trim(), "", "no bytes of .env came back");
    ok("sandbox denies reading the repo .env by absolute path");

    const readWallet = await runShell(USER, USER, { cmd: "cat ../wallet/*.enc.json 2>&1 | head -c 40; true" });
    assert.ok(!/ciphertext/.test(readWallet.stdout || ""), "wallet ciphertext not readable");
    ok("sandbox denies reading data/wallet from the sandbox");

    const readSsh = await runShell(USER, USER, { cmd: `ls ${JSON.stringify(path.join(process.env.HOME, ".ssh"))} 2>&1; true` });
    assert.match(readSsh.stdout + readSsh.stderr, /not permitted|No such file|cannot open|Operation not permitted/i);
    ok("sandbox denies listing ~/.ssh");
  } else {
    console.log("  --  (skipping sandbox-exec checks: not macOS)");
  }

  console.log(`\n${pass} checks passed`);
} finally {
  // Best-effort teardown — remove the throwaway workspace.
  try {
    deleteFile(USER, "resume.pdf");
  } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}
