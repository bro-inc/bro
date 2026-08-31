// Browser-level integration check for the file-workspace tools: a real Playwright page (the
// same resolvePage path a task uses), a page with a download link and a file input, and the
// actual download-capture + fileUpload code. No LLM, no network. Launches Chrome briefly.
//   node --env-file=.env test-file-tools.js

import fs from "node:fs";
import assert from "node:assert";
import { navigateTo, execJs, closePage, fileUpload } from "./tools.js";
import { workspaceDir, listFiles } from "./files.js";

const ID = `test-file-tools-${process.pid}`;
const dir = workspaceDir(ID);

const PAGE = `data:text/html,${encodeURIComponent(`
  <!doctype html><meta charset=utf-8><title>t</title>
  <a id=dl href="data:text/plain;base64,${Buffer.from("hello resume").toString("base64")}" download="from_page.txt">download</a>
  <input id=up type=file>
  <!-- how a real job form hides its file input: opacity 0, tabindex -1, off behind a button -->
  <button type=button>Attach résumé</button>
  <input id=resume-upload-input name=resume type=file tabindex=-1 style="opacity:0;position:absolute">
`)}`;

try {
  await navigateTo(ID, ID, { url: PAGE });

  // Click the download link, then wait for trackPage's page.on("download") handler to save it.
  await execJs(ID, ID, { js: "document.getElementById('dl').click()" });
  let saved = null;
  for (let i = 0; i < 40 && !saved; i++) {
    await new Promise((r) => setTimeout(r, 100));
    saved = listFiles(ID).find((f) => f.name === "from_page.txt");
  }
  assert.ok(saved, "download auto-saved into the workspace");
  assert.equal(fs.readFileSync(`${dir}/from_page.txt`, "utf8"), "hello resume");
  assert.equal(saved.sourceUrl?.slice(0, 5), "data:", "sourceUrl recorded");
  console.log("  ok  browser download is captured into the workspace with metadata");

  // Upload it back into the file input by ref. Grab a ref from a snapshot first.
  const snap = await execJs(ID, ID, {
    js: "(() => { const el = document.getElementById('up'); return el.getAttribute('aria-ref') || el.id; })()",
  });
  // The tools resolve refs via Playwright's aria-ref engine; for this hand-built page just
  // target by a fresh snapshot ref through the same locator path fileUpload uses.
  const up = await fileUpload(ID, ID, { ref: await refFor(ID), name: "from_page.txt" });
  assert.equal(up.result, "attached from_page.txt", `upload failed: ${JSON.stringify(up)}`);
  const uploadedName = await execJs(ID, ID, { js: "document.getElementById('up').files[0]?.name" });
  assert.equal(uploadedName.result, "from_page.txt", "file input received the workspace file");
  console.log("  ok  upload_file attaches a workspace file to a file input by ref");

  // Hidden job-form input: no ref in the snapshot, attach by CSS selector instead.
  const bySel = await fileUpload(ID, ID, { selector: "#resume-upload-input", name: "from_page.txt" });
  assert.equal(bySel.result, "attached from_page.txt", `selector upload failed: ${JSON.stringify(bySel)}`);
  const hiddenName = await execJs(ID, ID, { js: "document.getElementById('resume-upload-input').files[0]?.name" });
  assert.equal(hiddenName.result, "from_page.txt", "hidden input received the workspace file");
  console.log("  ok  upload_file attaches to a hidden input by CSS selector");

  // Missing file -> clean, listing-included error, no throw.
  const missing = await fileUpload(ID, ID, { ref: await refFor(ID), name: "nope.pdf" });
  assert.match(missing.error || "", /No file named "nope\.pdf"/);
  console.log("  ok  upload_file returns a clean error for a missing file");

  console.log("\n4 checks passed");
} finally {
  await closePage(ID);
  fs.rmSync(dir, { recursive: true, force: true });
}

// Take a real aria snapshot and pull the file input's ref out of it — mirrors how a task would
// get the ref (from a `snapshot` result) before calling upload_file.
async function refFor(id) {
  const { takeSnapshot } = await import("./tools.js");
  const s = await takeSnapshot(id, id, { scope: "body" });
  const hay = s.content ?? fs.readFileSync(s.path, "utf8");
  // The file input renders as a button ("Choose File …") in the a11y tree — pick that line's
  // ref, not the <body> container's.
  const line = hay.split("\n").find((l) => /\bbutton\b/i.test(l) && /\[ref=/.test(l));
  const m = line?.match(/\[ref=([a-z0-9]+)\]/i);
  if (!m) throw new Error(`no control ref in snapshot:\n${hay}`);
  return m[1];
}
