#!/usr/bin/env node
// Rebuild thread-logs/<taskId>.txt from every thread-logs/<taskId>.log using the shared
// formatThreadLine. Run this after changing thread-log-format.js, or to backfill .txt files for
// threads that ran before the readable output existed:  node render-thread-logs.mjs

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatThreadLine } from "./thread-log-format.js";

const dir = "thread-logs";
let n = 0;
for (const file of readdirSync(dir)) {
  if (!file.endsWith(".log")) continue;
  const lines = readFileSync(join(dir, file), "utf8").split("\n");
  const out = lines.map(formatThreadLine).join("");
  writeFileSync(join(dir, file.replace(/\.log$/, ".txt")), out);
  console.log(`${file} -> ${file.replace(/\.log$/, ".txt")}`);
  n++;
}
console.log(`\n${n} file(s) rendered.`);
