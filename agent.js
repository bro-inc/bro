import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { takeSnapshot, runGrep, execJs, navigateTo, diffSnapshots, closePage, typeSecret, currentUrl } from "./tools.js";
import { siteKeyFromUrl, getSite, saveSiteField, listCards, getCard, saveCard } from "./wallet.js";
import { askPlain, askSecret, askChoice, askYesNo, collectNewCard, closePrompts } from "./prompts.js";

// Card fields resolvable via type_saved once a card is active — see loadSavedCard/activeCard
// below. Kept as one map from field name -> which property of the active card it reads,
// rather than a tool per field, so the tool surface stays small as more field types show up.
const CARD_FIELDS = {
  "card-number": "cardNumber",
  "expiry-month": "expiryMonth",
  "expiry-year": "expiryYear",
  cvv: "cvv",
  name: "name",
  zip: "zip",
};

// Which card is "loaded" right now, per task — set by load_saved_card, consumed by
// type_saved's card-field branch. Cards aren't site-scoped (the same card is reused across
// checkouts everywhere), so this is deliberately a separate step from the site-credential
// lookup below, which resolves off the current page's domain automatically.
const activeCard = new Map();

// Resolves one { ref, field } pair. Real keystrokes are inherently sequential/per-element —
// there's no such thing as one trusted browser operation that types into 8 fields at once —
// so type_saved (below) just calls this once per pair in a loop; batching only collapses the
// *tool-call* round trip, not the underlying keystrokes.
async function resolveOneSavedField(taskId, { ref, field }, log) {
  if (field === "username" || field === "password") {
    const url = await currentUrl(taskId);
    const site = siteKeyFromUrl(url);
    const entry = getSite(site);

    if (entry?.authMethod === "google") {
      return {
        ref,
        field,
        ok: false,
        error:
          `${site} uses Google sign-in (linked account: ${entry.googleAccountLabel}). Automating Google's ` +
          `own OAuth flow isn't supported yet — stop and report this back instead of guessing at it.`,
      };
    }

    // Resolved per field, not as a username+password pair — a progressive-disclosure login
    // form (email first, password only revealed after that's submitted) asks for these in two
    // separate type_saved calls on two different page states, not one. Each call only prompts
    // for/saves the one field it's actually responsible for, merged into whatever's already
    // saved for this site (saveSiteField), rather than demanding both up front.
    let value = entry?.[field];
    if (value == null) {
      log("wallet", `No saved ${field} for ${site} — prompting in terminal`);
      value = field === "username" ? await askPlain(`\nNo saved login for ${site}. Username/email: `) : await askSecret("Password: ");
      saveSiteField(site, field, value);
    }

    const r = await typeSecret(taskId, { ref, value });
    return r.error ? { ref, field, ok: false, error: r.error } : { ref, field, ok: true };
  }

  const prop = CARD_FIELDS[field];
  if (!prop) {
    return { ref, field, ok: false, error: `Unknown field "${field}". Valid: username, password, ${Object.keys(CARD_FIELDS).join(", ")}.` };
  }
  const active = activeCard.get(taskId);
  if (!active) return { ref, field, ok: false, error: "No card loaded — call load_saved_card first." };

  const r = await typeSecret(taskId, { ref, value: active.card[prop] });
  return r.error ? { ref, field, ok: false, error: r.error } : { ref, field, ok: true };
}

// One tool call for one field or many — a batch of one is just one. Runs each pair
// sequentially (real click+type per field) and always returns a per-field outcome instead of
// failing the whole call on the first miss, so the model can re-snapshot and retry only
// whichever fields actually failed (a stale ref, a validation popup that stole focus) rather
// than re-typing everything.
async function resolveTypeSaved(taskId, { fields }, log) {
  const results = [];
  for (const pair of fields) {
    try {
      results.push(await resolveOneSavedField(taskId, pair, log));
    } catch (e) {
      results.push({ ref: pair.ref, field: pair.field, ok: false, error: String(e.message ?? e) });
    }
  }
  return { result: results };
}

// Always shows the picker, even with exactly one card saved or zero — so "add a new card" is
// always reachable and a wrong-guess tool call never forces a real choice out of the human.
async function resolveLoadSavedCard(taskId) {
  const cards = listCards();
  const items = cards.map((c) => `${c.label} (${c.brand} ending ${c.last4})`);
  const choice = await askChoice("Select a card to use for this checkout:", items, { addLabel: "Add a new card" });

  if (choice.cancelled) return { error: "User cancelled card selection — do not proceed with payment." };

  if (choice.addNew) {
    const { label, card } = await collectNewCard();
    saveCard(label, card);
    activeCard.set(taskId, { label, card });
    return {
      result: `Added and loaded card "${label}". Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call.`,
    };
  }

  const picked = cards[choice.index];
  activeCard.set(taskId, { label: picked.label, card: getCard(picked.label) });
  return {
    result: `Loaded card "${picked.label}" (${picked.brand} ending ${picked.last4}). Use type_saved to fill any of: ${Object.keys(CARD_FIELDS).join(", ")} — pass them all in one call.`,
  };
}

async function resolveListSavedFields(taskId) {
  const site = siteKeyFromUrl(await currentUrl(taskId));
  const entry = getSite(site);
  const active = activeCard.get(taskId);
  return {
    result: {
      site,
      login: entry
        ? entry.authMethod === "google"
          ? { authMethod: "google", googleAccountLabel: entry.googleAccountLabel }
          : { authMethod: "password", fields: ["username", "password"] }
        : "nothing saved yet for this site — calling type_saved with username/password will prompt to save one",
      activeCard: active ? { label: active.label, fields: Object.keys(CARD_FIELDS) } : "no card loaded — call load_saved_card first",
    },
  };
}

async function resolveAskUser({ questions }) {
  const answers = [];
  for (const q of questions) answers.push(await askPlain(`\n${q}\n> `));
  return { result: questions.map((q, i) => ({ question: q, answer: answers[i] })) };
}

async function resolveRequestConfirmation({ summary }) {
  console.log(`\n⚠️  Confirmation requested: ${summary}`);
  const approved = await askYesNo("Proceed?");
  return { result: approved ? "approved" : "declined" };
}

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
  {
    type: "function",
    function: {
      name: "type_saved",
      description:
        "Types one or more saved credential/card values into their fields — real keystrokes, and no value ever " +
        "appears in your context or in any log. Never guess or type a username/password/card field yourself; " +
        "always use this instead. Pass every field you need to fill in one call (e.g. all 6 card fields at once) " +
        "rather than calling this repeatedly — each is still typed as its own real keystroke sequence, this just " +
        "saves round trips. Returns a per-field ok/error outcome; re-snapshot and retry only the ones that failed, " +
        "don't re-type ones that already succeeded. For 'username'/'password', resolves against whatever's saved " +
        "for the current page's domain (asks in the terminal and saves it if nothing's saved yet). For card " +
        "fields, resolves against whichever card load_saved_card most recently loaded — call that first, on any " +
        "page with a payment/card form. Call list_saved_fields first if you're unsure what's available.",
      parameters: {
        type: "object",
        properties: {
          fields: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string", description: "Ref of the input field, from a snapshot" },
                field: {
                  type: "string",
                  enum: ["username", "password", "card-number", "expiry-month", "expiry-year", "cvv", "name", "zip"],
                },
              },
              required: ["ref", "field"],
            },
          },
        },
        required: ["fields"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "load_saved_card",
      description:
        "Call this once you're looking at a payment/card-entry form, before using any card field with type_saved. " +
        "Always pauses to let the person at the terminal pick which saved card to use (or add a new one, or " +
        "cancel) — never resolves silently even if only one card is saved. No args.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "list_saved_fields",
      description:
        "Check what's actually saved before guessing a field name — returns the current site's login method " +
        "(and its fields, if password-based) plus whichever card is currently loaded (and its fields), if any.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "Ask the person running this task something you're missing to proceed (a quantity, a date, which option " +
        "they want, which of several linked accounts to use). Never invent a detail instead of asking, even a " +
        "realistic-looking one. Batch everything you're missing into one call as separate atomic questions rather " +
        "than calling this repeatedly.",
      parameters: {
        type: "object",
        properties: { questions: { type: "array", items: { type: "string" } } },
        required: ["questions"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "request_confirmation",
      description:
        "Call exactly once, right before the click that actually commits something irreversible (Book/Pay/Submit/" +
        "Confirm/Send) — including but not limited to payments. `summary` must be a concrete, page-grounded " +
        "sentence you write yourself (real price/time/destination, not boilerplate). If declined, stop immediately " +
        "and report back instead of proceeding.",
      parameters: {
        type: "object",
        properties: { summary: { type: "string" } },
        required: ["summary"],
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
  if (name === "type_saved") return resolveTypeSaved(taskId, args, log);
  if (name === "load_saved_card") return resolveLoadSavedCard(taskId);
  if (name === "list_saved_fields") return resolveListSavedFields(taskId);
  if (name === "ask_user") return resolveAskUser(args);
  if (name === "request_confirmation") return resolveRequestConfirmation(args);
  return { error: `unknown tool: ${name}` };
}

export async function runTask(userPrompt) {
  const taskId = randomUUID();
  const messages = [
    {
      role: "system",
      content:
        "You control a live browser via navigate (go to a URL directly, actually waits for load), snapshot (dump the a11y tree — small results come back inline as `content`, large ones as a `path` to grep), diff (take a fresh snapshot now and see exactly what changed since your last snapshot — no paths to pass, it remembers), grep (search a large snapshot file, matches show [ref=eNN]), and exec_js (run JS against a ref or the page). " +
        "Prefer navigate over guessing through a search engine when you already know the target site's URL. After any action that should change the page, prefer diff over re-snapshotting and grepping blind — it directly shows what changed instead of making you search for it. " +
        "Always snapshot before grepping, and re-snapshot if a ref stops resolving (the page changed). " +
        "When reading exec_js results with many similar items (e.g. seat availability), batch the query into one call (map/filter/join) rather than querying one item per tool call — that wastes turns fast. " +
        "Ask, don't guess: call ask_user for anything you're missing (quantity, date, which option, which linked account) rather than inventing a realistic-looking value. " +
        "Login forms: never type a username/password/card value yourself, not even a guess — a snapshot shows real field values as plain text, so any credential you typed with exec_js would leak straight back into your own context on the next snapshot. Use type_saved({fields: [{ref, field}, ...]}) instead — pass both username and password in one call if both fields are visible; it resolves the real values out-of-band and each field will show as redacted afterward. Before calling type_saved for username/password on a site with no saved login, check whether the page also offers other sign-in methods (e.g. Google/Apple/Facebook). If it does and you don't already know which one is preferred, call ask_user first. If a site only offers Google/Apple/Facebook sign-in with no password field, stop and report that back instead of attempting it. " +
        "Payment forms: if the checkout already shows an existing payment method on file (not one you just filled in) alongside an option to add a new one, call ask_user to ask whether to use that one or add a new payment method from the wallet, before deciding. If adding one from the wallet, call load_saved_card before using any card field, then one type_saved call with every card field you can see (card-number/expiry-month/expiry-year/cvv/name/zip) rather than one call per field. Call list_saved_fields if you're unsure what's already available before guessing a field name. " +
        "Call request_confirmation exactly once, right before the click that actually commits something irreversible (Book/Pay/Submit/Confirm/Send) — a concrete summary from the page, not boilerplate. If declined, stop and report back instead of proceeding.",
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
    activeCard.delete(taskId);
    await closePage(taskId);
    closePrompts();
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
