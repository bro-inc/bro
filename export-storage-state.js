// One-off (or run-whenever-cookies-need-refreshing) helper: connects to a real, already-running
// Chrome — the same manual `--remote-debugging-port` launch command project.md already documents
// for LOCAL_CDP_URL — and saves its current cookies/localStorage/IndexedDB to a small JSON file
// via Playwright's own context.storageState(). This is what tools.js's LOCAL_STORAGE_STATE_FILE
// path then seeds every task's own fresh, disposable browser context from, instead of copying the
// entire multi-GB profile directory per task — that was tried first and confirmed directly to fill
// the disk outright (ENOSPC) before any real work even started. See tools.js/project.md.
//
// Run with that Chrome instance actually open and signed into whatever sites you want covered:
//   node --env-file=.env export-storage-state.js
//
// Re-run any time you sign into something new in that browser and want later tasks to see it —
// this is a snapshot, not a live link; it doesn't update on its own.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";

const cdpUrl = process.env.LOCAL_CDP_URL;
if (!cdpUrl) {
  throw new Error(
    "Set LOCAL_CDP_URL to the running Chrome's CDP endpoint first (e.g. http://localhost:9223) — " +
    "start it with: Google Chrome --remote-debugging-port=9223 --user-data-dir=.../chrome-profile-copy",
  );
}

const outPath = process.env.LOCAL_STORAGE_STATE_FILE || "./data/local-storage-state.json";

const browser = await chromium.connectOverCDP(cdpUrl);
const context = browser.contexts()[0];
if (!context) throw new Error("No browser context found on that CDP endpoint — is the browser actually open?");

const state = await context.storageState();
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(state, null, 2));

console.log(`Saved ${state.cookies.length} cookies across ${state.origins.length} origins to ${outPath}`);

await browser.close(); // disconnects this CDP connection only — does not close the real browser
