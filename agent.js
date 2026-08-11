import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage } from "./tools.js";

const PROVIDERS = {
  grok: {
    apiKey: process.env.XAI_API_KEY,
    baseURL: "https://api.x.ai/v1",
    model: "grok-4.5",
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY,
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-v4-flash",
  },
};

const providerName = process.env.MODEL_PROVIDER || "deepseek";
const provider = PROVIDERS[providerName];
if (!provider) {
  throw new Error(`Unknown MODEL_PROVIDER "${providerName}" — expected one of: ${Object.keys(PROVIDERS).join(", ")}`);
}
if (!provider.apiKey) {
  throw new Error(`MODEL_PROVIDER=${providerName} but its API key is missing from .env`);
}

const llm = new OpenAI({
  apiKey: provider.apiKey,
  baseURL: provider.baseURL,
});

const tools = [
  {
    type: "function",
    function: {
      name: "navigate",
      description: "Go directly to a URL. Prefer this over guessing your way there via search when you already know or can construct the target URL (e.g. a site's own domain) — it actually waits for the page to load, unlike doing it via exec_js.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "snapshot",
      description: "Take an accessibility-tree snapshot of the live page (or a scoped ref) and save it to disk. Small results (a scoped ref, a short dialog) come back with the content directly in `content` — read it, don't grep it. Large results only return a `path` — use grep for those. A line reading just \"- iframe\" means content is nested inside an iframe and invisible to this snapshot — the result includes an `iframes` count when that happens; re-snapshot with { frame: 0 }, { frame: 1 }, etc. to look inside one.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional aria-ref to scope the snapshot to a subtree" },
          scope: { type: "string", enum: ["main", "body"], description: "Defaults to 'main'" },
          frame: { type: "number", description: "Index into the page's iframes (0-based) to snapshot inside one instead of the main page" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "diff",
      description: "Take a fresh snapshot right now and see exactly what changed since the last snapshot you took — use this after an action (click/type/navigate) instead of re-snapshotting and grepping blind to figure out what happened. No file paths to pass; it automatically diffs against whatever you last snapshotted. Ref numbers are ignored (they change on every snapshot regardless of real content changes), so the diff reflects actual content/state changes only. Same optional scoping params as snapshot.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Optional aria-ref to scope the new snapshot to a subtree" },
          scope: { type: "string", enum: ["main", "body"], description: "Defaults to 'main'" },
          frame: { type: "number", description: "Index into the page's iframes (0-based)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description: "Search a saved snapshot file for a pattern. The only way to explore snapshot content — reference lines will show [ref=eNN] tags usable with exec_js.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          file: { type: "string", description: "Path returned by a prior snapshot call" },
          flags: {
            type: "array",
            items: { type: "string" },
            description: "grep flags, e.g. -n, -i, -A3, -B2, -C2, -E, -c, -v",
          },
        },
        required: ["pattern", "file"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "exec_js",
      description: "Run JavaScript against the live page. Pass a ref (from a grep match) to scope to that element (available as `el`), or omit ref for page-level JS. Pass frame (matching a prior snapshot's frame index) to run inside an iframe instead of the main page. To type: native value setter (Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set) + dispatch 'input'/'change'.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string" },
          js: { type: "string", description: "JS body, e.g. \"el.click()\" or \"el.value = 'x'\"" },
          frame: { type: "number", description: "Index into the page's iframes (0-based), matching a snapshot's frame index" },
        },
        required: ["js"],
      },
    },
  },
];

function log(event, data) {
  const ts = new Date().toISOString().split("T")[1].slice(0, 8);
  const line = typeof data === "string" ? data : JSON.stringify(data);
  console.log(`[${ts}] ${event}: ${line.slice(0, 500)}`);
}

async function dispatch(taskId, name, args) {
  if (name === "navigate") return navigateTo(taskId, args);
  if (name === "snapshot") return takeSnapshot(taskId, args);
  if (name === "diff") return diffSnapshots(taskId, args);
  if (name === "grep") return runGrep(args);
  if (name === "exec_js") return execJs(taskId, args);
  return { error: `unknown tool: ${name}` };
}

export async function runTask(userPrompt) {
  const taskId = randomUUID();
  const messages = [
    {
      role: "system",
      content:
        "You control a live browser via five tools: navigate (go to a URL directly, actually waits for load), snapshot (dump the a11y tree — small results come back inline as `content`, large ones as a `path` to grep), diff (take a fresh snapshot now and see exactly what changed since your last snapshot — no paths to pass, it remembers), grep (search a large snapshot file, matches show [ref=eNN]), exec_js (run JS against a ref or the page). " +
        "Prefer navigate over guessing through a search engine when you already know the target site's URL. After any action that should change the page, prefer diff over re-snapshotting and grepping blind — it directly shows what changed instead of making you search for it. " +
        "Always snapshot before grepping, and re-snapshot if a ref stops resolving (the page changed). " +
        "When reading exec_js results with many similar items (e.g. seat availability), batch the query into one call (map/filter/join) rather than querying one item per tool call — that wastes turns fast.",
    },
    { role: "user", content: userPrompt },
  ];

  const MAX_TURNS = 100;
  let turn = 0;

  try {
    while (turn++ < MAX_TURNS) {
      const res = await llm.chat.completions.create({
        model: provider.model,
        messages,
        tools,
      });
      const msg = res.choices[0].message;
      messages.push(msg);

      if (msg.content) log("assistant", msg.content);
      if (!msg.tool_calls) break;

      for (const call of msg.tool_calls) {
        log("tool_call", { name: call.function.name, args: call.function.arguments });

        let result;
        try {
          const args = JSON.parse(call.function.arguments);
          result = await dispatch(taskId, call.function.name, args);
        } catch (e) {
          result = { error: String(e.message ?? e) };
        }

        log("tool_result", result);
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    if (turn >= MAX_TURNS) log("warn", `hit MAX_TURNS (${MAX_TURNS}), stopping`);
  } finally {
    await closePage(taskId);
  }

  return messages.at(-1)?.content;
}

// Run directly: node agent.js "your task here"
if (import.meta.url === `file://${process.argv[1]}`) {
  const prompt = process.argv.slice(2).join(" ") || "Go to example.com and tell me the page title.";
  runTask(prompt).then((final) => {
    console.log("\n--- final ---\n" + final);
  });
}
