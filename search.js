// Web search as a plain browser-agent capability: the model calls `search` and gets a compact
// list of results (title, url, query-relevant highlights) straight back into its context, instead
// of navigating to a search engine and reading the results page. Pluggable behind SEARCH_PROVIDER
// so a different backend can drop in without touching agent.js — add an entry to PROVIDERS with
// the same (args) -> { results: [{title, url, published, snippet}] } shape.
//
// Default: Exa (https://exa.ai), via the exa-js SDK. `type: "auto"` (balanced relevance/speed),
// `contents.highlights` (token-efficient excerpts — the right content mode for an agent loop; full
// page text would blow up context and we can always `navigate` a result for the real page).
// Needs EXA_API_KEY in .env. A missing key isn't a crash — `search` just comes back with an
// `error` string the model reads and routes around (navigate directly, ask the user), same as any
// other tool failure.

import Exa from "exa-js";

const PROVIDER = process.env.SEARCH_PROVIDER || "exa";
const MAX_RESULTS = 10;

let _exa = null;
function exaClient() {
  if (!process.env.EXA_API_KEY) return null;
  if (!_exa) _exa = new Exa(process.env.EXA_API_KEY);
  return _exa;
}

async function exaSearch({ query, numResults = 5 }) {
  const exa = exaClient();
  if (!exa) return { error: "EXA_API_KEY is not set — web search is unavailable. Navigate directly or ask the user." };

  const n = Math.min(Math.max(Number(numResults) || 5, 1), MAX_RESULTS);
  const res = await exa.search(query, {
    type: "auto",
    numResults: n,
    contents: { highlights: true },
  });

  const results = (res.results ?? []).map((r) => {
    const highlights = Array.isArray(r.highlights) ? r.highlights.map((h) => String(h).replace(/\s+/g, " ").trim()) : [];
    return {
      title: r.title ?? null,
      url: r.url,
      published: r.publishedDate ?? null,
      snippet: highlights.join(" … ").slice(0, 900) || null,
    };
  });
  return results.length ? { results } : { results: [], note: "No results — try a different query." };
}

const PROVIDERS = { exa: exaSearch };

export async function webSearch(args = {}) {
  const fn = PROVIDERS[PROVIDER];
  if (!fn) return { error: `Unknown SEARCH_PROVIDER "${PROVIDER}" (available: ${Object.keys(PROVIDERS).join(", ")})` };
  if (!args.query || typeof args.query !== "string") return { error: "search needs a `query` string." };
  try {
    return await fn(args);
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}
