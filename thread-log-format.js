// Turns one raw per-thread log line (thread-logs/<taskId>.log — already tag-stripped to
// `[HH:MM:SS.mmm] <event>: {json}`) into the human-readable form written alongside it as
// thread-logs/<taskId>.txt: per turn, the tools it called (name + args, no results) then the
// model's reasoning then what it said. Everything else (brief, parked, tool_call_blocking_start,
// thread_exited, warn, …) collapses to a single tagged line so the turn-by-turn stays scannable.
//
// Pure string in / string out so both the live sink (server.js) and the backfill script
// (render-thread-logs.mjs) share exactly one formatter. Returns "" for a line it can't parse —
// the caller just skips it.

const RULE = "-".repeat(80);

export function formatThreadLine(rawLine) {
  // Lines carry one or two leading `[HH:MM:SS(.mmm)]` stamps (server.js prepends its own before
  // the sink's) — take the last bracket before `<event>:` as the clock.
  const m = rawLine.match(/^(?:\[[\d:.]+\]\s+)*\[([\d:.]+)\]\s+(\w+):\s+(\{.*\})\s*$/);
  if (!m) return "";
  const [, clock, event, jsonStr] = m;
  let data;
  try {
    data = JSON.parse(jsonStr);
  } catch {
    return "";
  }

  if (event === "brief") {
    return `${"=".repeat(80)}\nBRIEF\n${"=".repeat(80)}\n${data.from_main || jsonStr}\n\n`;
  }

  if (event === "turn") {
    const out = [RULE, `TURN ${data.turn}   [${clock}]   ${data.ms}ms`, RULE];
    const calls = data.toolCalls || [];
    if (calls.length) {
      out.push("TOOLS CALLED:");
      for (const c of calls) out.push(`  • ${c.name}(${c.args ?? ""})`);
    } else {
      out.push("TOOLS CALLED: (none)");
    }
    out.push("");
    if (data.reasoning) out.push("REASONING:", data.reasoning, "");
    if (data.content) out.push(`SAID: ${data.content}`, "");
    return out.join("\n") + "\n";
  }

  // Any other event: one compact line so it's visible but doesn't break up the turn flow.
  const rest = { ...data };
  return `    [${clock}] ${event.toUpperCase()}  ${JSON.stringify(rest)}\n`;
}
