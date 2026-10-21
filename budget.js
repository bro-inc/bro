// Per-user daily LLM spend cap. Every completion's estimated cost (agent.js's callLlm, cached vs
// uncached input priced separately) is added to today's total here; "today" is the person's own
// calendar day (their timezone from userSettings.js, server-local until one's known), so the cap
// reopens at their midnight, not the server's. Same per-user-JSON-file pattern as userSettings.js.
//
// What happens on crossing the cap lives in agent.js (onBudgetOver): threads are killed and the
// main agent gets exactly one turn to tell the person. This module is pure bookkeeping.
import fs from "node:fs";
import path from "node:path";
import { getUserTimezone } from "./userSettings.js";

const BUDGET_ROOT = path.join(process.cwd(), "data", "budget");
fs.mkdirSync(BUDGET_ROOT, { recursive: true });

export const DEFAULT_DAILY_BUDGET_USD = Number(process.env.DAILY_BUDGET_USD ?? 0.5);

function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every budget operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function fileFor(userId) {
  return path.join(BUDGET_ROOT, `${safeUserId(userId)}.json`);
}

// YYYY-MM-DD in the person's own timezone.
function today(userId) {
  const tz = getUserTimezone(userId) ?? undefined;
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// Rolls over to a fresh day (spend 0, notice un-sent) the first time it's read on a new date.
function load(userId) {
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(fileFor(userId), "utf8"));
  } catch {}
  const day = today(userId);
  const limitUsd = Number.isFinite(state.limitUsd) ? state.limitUsd : DEFAULT_DAILY_BUDGET_USD;
  // reopenPending: the model was told it ran out, and the budget has since reopened (new day here,
  // a raised cap in setDailyLimit) — it still needs telling it has money again.
  if (state.day !== day) {
    return { limitUsd, day, spentUsd: 0, calls: 0, overHandled: false, noticeGiven: false, reopenPending: !!(state.noticeGiven || state.reopenPending) };
  }
  return { limitUsd, day, spentUsd: 0, calls: 0, overHandled: false, noticeGiven: false, reopenPending: false, ...state };
}

function save(userId, state) {
  fs.writeFileSync(fileFor(userId), JSON.stringify(state, null, 2));
}

function isOver(state) {
  return state.spentUsd >= state.limitUsd;
}

export function getBudget(userId) {
  const s = load(userId);
  return { day: s.day, spentUsd: s.spentUsd, limitUsd: s.limitUsd, calls: s.calls, over: isOver(s) };
}

export function isOverBudget(userId) {
  return isOver(load(userId));
}

// Adds one call's cost. Returns true exactly once per day — the call that first crosses the cap —
// so the caller fires its over-budget handling once, not on every call after.
export function recordSpend(userId, costUsd) {
  if (!userId || !Number.isFinite(costUsd) || costUsd <= 0) return false;
  const s = load(userId);
  s.spentUsd += costUsd;
  s.calls += 1;
  const crossed = isOver(s) && !s.overHandled;
  if (crossed) s.overHandled = true;
  save(userId, s);
  return crossed;
}

// For going over without a call crossing it (the cap lowered below today's spend): true exactly
// once, same as recordSpend's crossing, so the over-budget handling still runs once.
export function claimOverHandling(userId) {
  const s = load(userId);
  if (!isOver(s) || s.overHandled) return false;
  s.overHandled = true;
  save(userId, s);
  return true;
}

// Changing the cap mid-day: raising it above today's spend reopens today right away (the next
// crossing gets handled and announced again); lowering it below is handled by the caller via
// claimOverHandling (agent.js's checkBudgetNow).
export function setDailyLimit(userId, limitUsd) {
  const s = load(userId);
  s.limitUsd = Math.max(0, Math.round(Number(limitUsd) * 10000) / 10000);
  if (!isOver(s)) {
    if (s.noticeGiven) s.reopenPending = true;
    s.overHandled = false;
    s.noticeGiven = false;
  }
  save(userId, s);
  return getBudget(userId);
}

// The main agent's one allowed over-budget turn (telling the person) — true until it's been used.
export function budgetNoticePending(userId) {
  const s = load(userId);
  return isOver(s) && !s.noticeGiven;
}

export function markBudgetNoticeGiven(userId) {
  const s = load(userId);
  s.noticeGiven = true;
  save(userId, s);
}

// True once after a budget the model was told had run out has reopened, until it's been told.
export function budgetReopenPending(userId) {
  return load(userId).reopenPending && !isOverBudget(userId);
}

export function markBudgetReopenGiven(userId) {
  const s = load(userId);
  s.reopenPending = false;
  save(userId, s);
}
