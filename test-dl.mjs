// Direct download-path test — no agent LLM. Boots a Browser Use Cloud page, navigates to a
// file URL, then pulls via syncCloudDownloads and prints what landed.
//   node --env-file=.env test-dl.mjs [url]
import { navigateTo, syncCloudDownloads, closePage } from "./tools.js";
import { listFiles } from "./files.js";
import { randomUUID } from "node:crypto";

const url = process.argv[2] || "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf";
const userId = "scratch-test";
const taskId = randomUUID();

console.log("navigate ->", url);
const nav = await navigateTo(taskId, userId, { url });
console.log("navigate result:", JSON.stringify(nav));

for (let i = 0; i < 10; i++) {
  await new Promise((r) => setTimeout(r, 1500));
  const pulled = await syncCloudDownloads(taskId, userId);
  console.log(`poll ${i}: pulled =`, pulled);
  if (pulled.length) break;
}

console.log("workspace now:", listFiles(userId).map((f) => `${f.name} (${f.size}b)`));
await closePage(taskId);
process.exit(0);
