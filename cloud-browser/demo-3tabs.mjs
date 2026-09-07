// Proof: one Chrome in the Railway container, three tabs, three unrelated tasks, running
// concurrently over the token-checked CDP proxy.
//
//   REMOTE_CDP_URL=https://<your-service>.up.railway.app \
//   REMOTE_CDP_TOKEN=<the CDP_TOKEN you set on the service> \
//   node cloud-browser/demo-3tabs.mjs
//
// Run from the worktree root so it picks up ./node_modules/playwright.

import { chromium } from "playwright";

const URL = process.env.REMOTE_CDP_URL;
const TOKEN = process.env.REMOTE_CDP_TOKEN;
if (!URL || !TOKEN) {
  console.error("set REMOTE_CDP_URL and REMOTE_CDP_TOKEN");
  process.exit(1);
}

const t0 = Date.now();
const log = (tab, msg) =>
  console.log(`[+${String(Date.now() - t0).padStart(5)}ms] tab${tab}: ${msg}`);

const browser = await chromium.connectOverCDP(URL, {
  headers: { Authorization: `Bearer ${TOKEN}` },
});
const context = browser.contexts()[0];
console.log(`connected. existing tabs in container: ${context.pages().length}`);

// Three genuinely different jobs, each on its own tab.
async function task1() {
  const page = await context.newPage();
  log(1, "opened — task: get the <h1> from example.com");
  await page.goto("https://example.com", { waitUntil: "domcontentloaded" });
  const h1 = await page.locator("h1").first().innerText();
  log(1, `RESULT h1 = ${JSON.stringify(h1)}`);
  await page.close();
}

async function task2() {
  const page = await context.newPage();
  log(2, "opened — task: top Hacker News story title");
  await page.goto("https://news.ycombinator.com", { waitUntil: "domcontentloaded" });
  const title = await page.locator(".titleline > a").first().innerText();
  log(2, `RESULT top story = ${JSON.stringify(title)}`);
  await page.close();
}

async function task3() {
  const page = await context.newPage();
  log(3, "opened — task: count links on the Wikipedia 'Web browser' article");
  await page.goto("https://en.wikipedia.org/wiki/Web_browser", { waitUntil: "domcontentloaded" });
  const n = await page.locator("#bodyContent a").count();
  const first = await page.locator("#mw-content-text p b").first().innerText();
  log(3, `RESULT ${n} links, lead term = ${JSON.stringify(first)}`);
  await page.close();
}

await Promise.all([task1(), task2(), task3()]);
console.log(`\nall three finished in ${Date.now() - t0}ms`);
await browser.close(); // disconnects only — the container's Chrome keeps running
