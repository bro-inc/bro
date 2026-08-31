// Web search as a plain browser-agent capability: the model calls `search` and gets a compact
// list of results (title, url, snippet) straight back into its context, instead of navigating to a
// search engine and reading the results page. Pluggable behind SEARCH_PROVIDER so a different
// backend (Brave, Tavily, ...) can drop in without touching agent.js — add an entry to PROVIDERS
// with the same {query, numResults} -> {results:[{title,url,published,snippet}]} shape.
//
// Default: Exa (https://exa.ai). Needs EXA_API_KEY in .env. Missing key isn't a crash — `search`
// just comes back with an `error` string the model can read and route around (navigate directly,
// ask the user, etc.), same as any other tool failure.

const PROVIDER = process.env.SEARCH_PROVIDER || "exa";
const MAX_RESULTS = 10;

async function exaSearch({ query, numResults = 5 }) {
  const key = process.env.EXA_API_KEY;
  if (!key) return { error: "EXA_API_KEY is not set — web search is unavailable. Navigate directly or ask the user." };

  const n = Math.min(Math.max(Number(numResults) || 5, 1), MAX_RESULTS);
  const res = await fetch("https://api.exa.ai/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    // type: "auto" lets Exa pick neural vs keyword per query. A short text snippet per result is
    // enough to decide which URL is worth a real navigate — full page contents would just bloat
    // context for no gain here.
    body: JSON.stringify({
      query,
      numResults: n,
      type: "auto",
      contents: { text: { maxCharacters: 1000 } },
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { error: `Exa search failed (HTTP ${res.status})${body ? `: ${body.slice(0, 200)}` : ""}` };
  }

  const data = await res.json();
  const results = (data.results ?? []).map((r) => ({
    title: r.title ?? null,
    url: r.url,
    published: r.publishedDate ?? null,
    snippet: (r.text ?? "").replace(/\s+/g, " ").trim().slice(0, 800),
  }));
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
