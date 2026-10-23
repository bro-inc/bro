// Local process the app talks to (see project.md — agent.js stays local, not hosted). Owns:
//   POST /auth/google — verifies a Google ID token (auth.js) and returns a session token. The
//                        one plain HTTP route on this server; everything else is WebSocket.
//   /bridge?token=...  — the JSON round trip bridge.js uses for every human-in-the-loop gate
//                        (wallet sheet, question dropdown, phone unlock), and the plain
//                        client-initiated { type: "user_message", text, history } every client
//                        (ui/src's native apps, ui/conversation) sends for every directed utterance —
//                        the main agent (agent.js's mainAgentTurn) decides itself whether to just
//                        reply or delegate to a background task via its one tool, run_thread; a task's
//                        own questions/completion come back independently, tagged by taskId, once
//                        they actually happen — see project.md. The session token in the query string
//                        is what
//                        makes this multi-user: it's verified before the upgrade completes, and
//                        everything from here on is scoped to that one userId — a different user's
//                        socket, wallet, phone keystore, and Browser Use profile are never
//                        reachable from this connection.
//   /stt?token=...     — a thin audio proxy to Deepgram nova-3. Exists only so DEEPGRAM_API_KEY
//                        never has to ship inside the app bundle. Also token-gated, even though
//                        it never touches per-user data itself — an unauthenticated client
//                        shouldn't get free use of the Deepgram key either.
//   POST /tts          — text-to-speech proxy to Fish Audio (s2.1-pro-free, fixed voice), same
//                        never-ship-the-key reasoning as /stt. Returns raw audio/mpeg bytes.
//   POST /chat-test     — plain tool-free chat completion on the main model (agent.js's
//                        plainChat), for ui/chat-test's isolated model-latency test and
//                        ui/conversation's turn-taking judgment gate — no tasks/tools in the
//                        picture at all here specifically. Optional `pendingQuestion` folds in
//                        "is this even addressed to me" alongside the reply — see plainChat's own
//                        comment; ui/conversation's real task dispatch/answers go over /bridge,
//                        this endpoint's own `reply` text is used only for that judgment now.
//   POST /log          — lets the browser forward its console output here, appended to the same
//                        diag.log file as this server's own [diag] lines (see diagLog below) — so
//                        client-side and server-side diagnostics land in one place readable
//                        without needing terminal/browser-devtools access at all. Unauthenticated
//                        on purpose (debug-only, touches no per-user state).
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { WebSocketServer, WebSocket } from "ws";
import { setSocket, sendToUser } from "./bridge.js";
import { mainAgentTurn, plainChat, NOT_FOR_ME, setLogSink, setTaskLogSink, setDnd, setClientIdle, markUserActivity, killThread, clearMainAgentHistory, pendingItems, runningTasks, resumeInterruptedTasks, listThreads, checkBudgetNow, notifyGoalAdded } from "./agent.js";
import { rmSync } from "node:fs";
import path from "node:path";
import { verifyGoogleIdToken, createSessionToken, verifySessionToken } from "./auth.js";
import { listWorkspaceFilesRecursive, readWorkspaceFileForDisplay, saveUploadedFile } from "./files.js";
import { listGoals, addGoal, removeGoal } from "./memory.js";
import { getBudget, setDailyLimit } from "./budget.js";
import { rememberAssignmentIfAny } from "./browserAssignments.js";
import { setUserTimezone } from "./userSettings.js";
import tzlookup from "tz-lookup";
import { formatThreadLine } from "./thread-log-format.js";
import { getShotById, saveShot } from "./media.js";

// All [diag]/[client] lines go here (gitignored, *.log) as well as to console — so they can be
// read directly (Read/tail diag.log) without needing access to whatever terminal this process
// happens to be running in, or a live browser-devtools connection. Fire-and-forget: a failed write
// here should never be what breaks a request. diag.log is main-conversational-agent-only now — see
// taskDiagLog below and agent.js's own taskLog/setTaskLogSink comment for why the split exists.
function diagLog(line) {
  const stamped = `[${new Date().toISOString().slice(11, 23)}] ${line}`;
  console.log(stamped);
  appendFile("diag.log", stamped + "\n").catch(() => {});
}
setLogSink(diagLog); // agent.js's main_agent_turn/maybe_surface_now_* lines land in diag.log — see setLogSink's own comment

// A thread's own step-by-step internals (browsing tool calls, its reasoning, credential results).
// Two destinations: the combined tasks.log (every thread interleaved, one timeline), and a
// per-thread file thread-logs/<taskId>.log — self-contained, starts with the brief the main agent
// gave it, then every turn. Open one of those in vim to read a single thread end to end without
// the interleave. Separate from diag.log so debugging the conversation never means scrolling past
// a thread's 200 lines of DOM scraping.
//
// Alongside the raw .log we also write thread-logs/<taskId>.txt — the same content in the
// human-readable shape (per turn: tools called, then reasoning, then what it said), via the
// shared formatThreadLine. That's the one to open when debugging by eye; render-thread-logs.mjs
// rebuilds every .txt from its .log if the formatter changes.
mkdirSync("thread-logs", { recursive: true });
function taskDiagLog(line, taskId) {
  const stamped = `[${new Date().toISOString().slice(11, 23)}] ${line}`;
  console.log(stamped);
  appendFile("tasks.log", stamped + "\n").catch(() => {});
  if (taskId) {
    const perThread = stamped.replace("[task] ", "").replace(` [${taskId}]`, ""); // drop the redundant tags
    appendFile(`thread-logs/${taskId}.log`, perThread + "\n").catch(() => {});
    const readable = formatThreadLine(perThread);
    if (readable) appendFile(`thread-logs/${taskId}.txt`, readable).catch(() => {});
  }
}
setTaskLogSink(taskDiagLog);

// PORT is Railway's (and most PaaS hosts') own convention — it assigns this dynamically and
// routes its public domain to whatever the container actually listens on, so it has to win over
// UI_BRIDGE_PORT (the local-dev override name) when both are present.
const PORT = Number(process.env.PORT || process.env.UI_BRIDGE_PORT || 8787);

const httpServer = createServer();
const bridgeWss = new WebSocketServer({ noServer: true });
const sttWss = new WebSocketServer({ noServer: true });

function readJsonBody(req, maxBytes = 1_000_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > maxBytes) req.destroy(new Error("body too large")); // an ID token is a few KB at most
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// The app calls this over plain HTTP from a Capacitor WebView, which sends it as a cross-origin
// request (origin capacitor://localhost on iOS, http://localhost on Android) — the browser's own
// CORS check runs before any app JS ever sees the response. Without these headers, WKWebView's
// fetch() fails the request at the network layer and surfaces it as the generic, unhelpful
// "TypeError: Load failed" (Safari/WebKit's version of what Chrome calls "Failed to fetch") —
// confirmed directly: identical error text for a connection-refused server AND a CORS-blocked
// one, which is exactly why this got missed at first. `*` is fine here specifically because this
// endpoint issues a bearer-style sessionToken in the response body, not a cookie — no credentials
// mode, so there's no reason to restrict/reflect a specific origin.
function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}
// The old proactive-announce system (communicator.js's runAnnounceTurn, pushed independently of
// whatever triggered the task) is gone along with communicator.js — deliberately not replaced
// with a same-shape stand-in. In the current one-task-at-a-time architecture, a task is always
// kicked off by a live start_task on the bridge socket (see bridgeWss.on("connection") below),
// and that same call site already delivers the result directly via task_done/task_error the
// instant runTask() resolves, re-resolving the live socket (getSocket) so it works even if the
// connection that sent start_task isn't the one still open. There's no scenario left where a
// result needs to reach the client any other way, so no separate announce/push path is needed.


httpServer.on("request", (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  // Diagnostics only, per request: a timestamp the INSTANT Node's own HTTP layer dispatches this
  // request, before any of our own body-parsing/routing work — catches event-loop congestion
  // (something else keeping Node busy) that wouldn't show up in any downstream, code-measured
  // duration, since those all start their own clocks only once this handler is already running.
  const reqRecvAt = Date.now();
  if (pathname === "/chat-test" || pathname === "/tts") {
    diagLog(`[diag] ${req.method} ${pathname} received`); // diagLog's own prefix already timestamps this
  }

  // GET /shot/<id>?token=<session> — an ephemeral screenshot a thread grabbed while browsing
  // (media.js), loaded by an <img> in the chat transcript. Session-token-gated (via query param,
  // since <img> can't send an Authorization header); the id itself is 128-bit random and the
  // bytes are gone after ~30 min. 404 once expired — the app shows a small "screenshot expired"
  // placeholder on error.
  if (req.method === "GET" && pathname.startsWith("/shot/")) {
    // CORS: the WebView's own origin (http://localhost, per capacitor.config.json's
    // androidScheme) is cross-origin from API_BASE (this Mac's LAN IP), and this route is loaded
    // via `fetch` (not a plain <img src>, which isn't CORS-gated) so it can copy the bytes into
    // IndexedDB — see addChatImg in ui/src/app.js. Without this header the browser silently
    // discards a perfectly good 200 response before JS ever sees it, and fetch rejects with a
    // bare "Failed to fetch" — which is exactly what was showing up as "screenshot expired" even
    // though the server had served the image correctly every time. Every other route here already
    // calls setCorsHeaders(); this one was just missed.
    setCorsHeaders(res);
    const id = pathname.slice("/shot/".length);
    if (!verifySessionToken(searchParams.get("token"))) { res.writeHead(401); res.end(); return; }
    const shot = getShotById(id);
    if (!shot) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": shot.mime, "Cache-Control": "private, max-age=900" });
    res.end(shot.buf);
    return;
  }

  if (pathname === "/auth/google" && req.method === "OPTIONS") {
    // Preflight: a POST with a JSON body isn't a CORS "simple request," so the WebView sends this
    // first and expects a clean 2xx with the Allow-* headers before it'll even attempt the POST.
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/auth/google" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(async ({ idToken }) => {
        if (!idToken) throw new Error("Missing idToken");
        const { userId, email, name } = await verifyGoogleIdToken(idToken);
        rememberAssignmentIfAny(userId, email); // no-op unless this email has a dedicated cloud-browser box — see browserAssignments.js
        const sessionToken = createSessionToken(userId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ sessionToken, userId, email, name }));
      })
      .catch((e) => {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message ?? e) }));
      });
    return;
  }

  // Dev-only no-login path: issues a session for a fixed, shared test account instead of
  // requiring a real Google sign-in — for local/simulator testing where clicking through OAuth
  // every rebuild is friction, not a security boundary worth enforcing. Only responds when
  // ALLOW_DEV_LOGIN=1 is set in .env (never set that in a deployed/production environment) —
  // absent that, this route 404s exactly like it doesn't exist, same as /auth/google would if
  // GOOGLE_WEB_CLIENT_ID were unset. The userId is a fixed constant ("dev:test-account"), not
  // random, so repeated dev logins all land on the same wallet/phone/task state instead of each
  // one being a fresh blank user.
  if (pathname === "/auth/dev" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/auth/dev" && req.method === "POST") {
    if (process.env.ALLOW_DEV_LOGIN !== "1") {
      res.writeHead(404);
      res.end();
      return;
    }
    setCorsHeaders(res);
    const userId = "dev:test-account";
    const sessionToken = createSessionToken(userId);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ sessionToken, userId, email: "dev@test.local", name: "Test Account" }));
    return;
  }


  // TEMP DEBUG: lets the app forward its console output here since WKWebView console.log never
  // reaches the OS unified log (Capacitor doesn't bridge it) — makes client-side logs visible in
  // this process's stdout instead of requiring Safari Web Inspector. Remove once simulator
  // testing is done; unauthenticated on purpose, it's not touching any per-user state. Also now
  // what ui/conversation/main.js's log() forwards to — routed through diagLog (not plain
  // console.log) so it lands in diag.log too, not just this process's stdout. Confirmed directly
  // as a real bug, by request: a SECOND, near-identical /log handler had been added further down
  // this file, using diagLog — but since this one (already here, pre-dating that addition) matches
  // first in the if-chain, that second one was completely unreachable dead code, and zero
  // client-side lines ever actually made it into diag.log despite looking like they should have.
  // Removed the duplicate; this is now the only /log handler.
  if (pathname === "/log" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  // Clears the server-side conversation memory (agent.js's mainAgentHistory) for the calling
  // user — the "clear texts" button in the UI. The client wipes its own local transcript on its
  // own; this is just so the agent actually forgets too, rather than the next turn still seeing
  // everything before the clear.
  if (pathname === "/chat/clear" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  // One-time-ish location fix from the app (text/app.js's Geolocation.getCurrentPosition, gated
  // behind the OS's own permission prompt) — sets this account's real timezone, resolved from
  // lat/lng entirely offline via tz-lookup (no API key, no outbound call). Silently a no-op on
  // anything malformed (missing/denied permission means this is just never called) rather than a
  // hard error the client has to handle specially — it's a nice-to-have, not load-bearing.
  if (pathname === "/account/location" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/account/location" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token, lat, lng }) => {
        const userId = verifySessionToken(token);
        diagLog(`[server] /account/location hit — userId=${userId ?? "(invalid token)"} lat=${lat} lng=${lng}`);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (typeof lat === "number" && typeof lng === "number") {
          try {
            const tz = tzlookup(lat, lng);
            setUserTimezone(userId, tz);
            diagLog(`[server] /account/location — set timezone for ${userId} to ${tz}`);
          } catch (e) {
            diagLog(`[server] tz-lookup failed for (${lat}, ${lng}): ${String(e.message ?? e)}`);
          }
        }
        res.writeHead(204);
        res.end();
      })
      .catch((e) => {
        diagLog(`[server] /account/location — bad request: ${String(e.message ?? e)}`);
        res.writeHead(400);
        res.end();
      });
    return;
  }

  // Threads tab (phone app) — read-only list of what's currently alive for this account, refreshed
  // on open/pull-to-refresh, not pushed live. Name + status only, by request; nothing here about
  // killing/redirecting one — that stays a chat conversation with the main agent.
  if (pathname === "/threads/list" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/threads/list" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ threads: listThreads(userId) }));
      })
      .catch(() => {
        res.writeHead(400);
        res.end();
      });
    return;
  }

  // Daily budget (budget.js) — today's estimated LLM spend against the person's own cap, shown as a
  // bar on the Threads tab. /budget/set changes the cap; raising it past today's spend reopens today.
  if ((pathname === "/budget/get" || pathname === "/budget/set") && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if ((pathname === "/budget/get" || pathname === "/budget/set") && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token, limitUsd }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (pathname === "/budget/set") {
          const n = Number(limitUsd);
          if (!Number.isFinite(n) || n < 0) {
            res.writeHead(400);
            res.end();
            return;
          }
          setDailyLimit(userId, n);
          checkBudgetNow(userId);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(getBudget(userId)));
      })
      .catch(() => {
        res.writeHead(400);
        res.end();
      });
    return;
  }

  // Goals tab (phone app) — the person's own goals list (memory.js goals.json), the same one the
  // main agent reads every turn and edits with add_goal/update_goal/remove_goal. Every route
  // returns the full list after the change so the client just re-renders it.
  if ((pathname === "/goals/list" || pathname === "/goals/add" || pathname === "/goals/remove") && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if ((pathname === "/goals/list" || pathname === "/goals/add" || pathname === "/goals/remove") && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token, text, id }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (pathname === "/goals/add") {
          const goal = addGoal(userId, { text, by: "them" });
          if (!goal) {
            res.writeHead(400);
            res.end();
            return;
          }
          notifyGoalAdded(userId, goal);
        }
        if (pathname === "/goals/remove") removeGoal(userId, id);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ goals: listGoals(userId) }));
      })
      .catch(() => {
        res.writeHead(400);
        res.end();
      });
    return;
  }

  // Memory tab (phone app) — read-only browsing of the WHOLE per-user file workspace (files.js),
  // not just `.memory/` — a context-gathering thread's own README/notes folder (not under
  // `.memory/`) is exactly the kind of thing people want to see here too. /memory/list returns
  // every file's relative path; /memory/read returns one file's content (or a `binary: true`
  // marker for anything not worth showing as text), by that same relative path.
  if ((pathname === "/memory/list" || pathname === "/memory/read") && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/memory/list" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ files: listWorkspaceFilesRecursive(userId) }));
      })
      .catch(() => {
        res.writeHead(400);
        res.end();
      });
    return;
  }

  if (pathname === "/memory/read" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token, path: relPath }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        const result = readWorkspaceFileForDisplay(userId, relPath);
        if (result === null) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      })
      .catch(() => {
        res.writeHead(400);
        res.end();
      });
    return;
  }

  if (pathname === "/chat/clear" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        clearMainAgentHistory(userId);
        res.writeHead(204);
        res.end();
      })
      .catch(() => {
        res.writeHead(400);
        res.end();
      });
    return;
  }

  // Wipes the CALLING account back to a blank slate — memory (MEMORY.md/persona/onboarding
  // stage — everything memory.js keeps under its file workspace), heartbeats, server-side
  // conversation history, any pending items still queued for it, and any threads still actually
  // running. The "reset account" button on the chat header, for repeatedly re-testing
  // first-contact flows (onboarding, etc.) on whichever account you're actually signed into — no
  // separate dev-only path, this works the same for a real Google account or the shared dev one.
  // Deliberately does NOT touch wallet.js (saved logins/cards) — those aren't onboarding state.
  // safeId mirrors files.js's/heartbeats.js's own userId sanitizing (neither exports it, so it's
  // inlined here too).
  //
  // Threads are killed FIRST, before the blanket pendingItems.delete() below — confirmed directly
  // as a real bug: deleting pendingItems alone just drops the bookkeeping entry, it never resolves
  // the Promise a thread's blocking ask_user/confirm call is actually awaiting. That left a thread
  // mid-question permanently stuck (a zombie, awaiting an answer that can structurally never
  // arrive) the instant reset ran. killThread (agent.js) does this properly — it resolves every
  // pending item for that thread with the same { __finish: true } signal a normal stop uses, THEN
  // tears down its browser — so nothing gets orphaned.
  if (pathname === "/account/reset" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/account/reset" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ token }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        const runningIds = [...(runningTasks.get(userId)?.keys() ?? [])];
        for (const taskId of runningIds) killThread(userId, taskId);
        const safeId = String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
        rmSync(path.join(process.cwd(), "data", "files", safeId), { recursive: true, force: true });
        rmSync(path.join(process.cwd(), "data", "heartbeats", `${safeId}.json`), { force: true });
        clearMainAgentHistory(userId);
        pendingItems.delete(userId); // catch-all sweep for anything left (a self_ask has no thread to kill, for instance)
        diagLog(`[server] account reset (${userId}) — killed ${runningIds.length} running thread(s)`);
        res.writeHead(204);
        res.end();
      })
      .catch(() => {
        res.writeHead(400);
        res.end();
      });
    return;
  }

  // Chat attachments (camera/gallery photo from the composer's + button — see ui/text). Body is
  // JSON { token, base64, mime }; reuses media.js's existing ephemeral shot store (same one
  // screenshot tool results live in) under a synthetic per-user "taskId" so it rides the same
  // TTL/sweep/GET-/shot/<id> machinery rather than a second parallel store — this is for durable
  // storage/replay in the transcript. The model itself sees the picture separately and inline,
  // this same turn, via `imageDataUrl` on the user_message (see mainAgentTurn) — this endpoint
  // has nothing to do with that path.
  if (pathname === "/upload" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/upload" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req, 16_000_000) // base64 photo, a few MB decoded — well under saveShot's own per-task cap
      .then(({ token, base64, mime }) => {
        const userId = verifySessionToken(token);
        if (!userId) { res.writeHead(401); res.end(); return; }
        if (!base64) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Missing base64" })); return; }
        const buf = Buffer.from(base64, "base64");
        const result = saveShot(`user-upload:${userId}`, randomUUID(), buf, mime || "image/jpeg");
        if (result.error) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify(result)); return; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ url: `/shot/${result.id}` }));
      })
      .catch((e) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message ?? e) }));
      });
    return;
  }

  // Files from the composer's + button (a resume, a form — anything, not just photos). Body is
  // JSON { token, name, base64 }; written into the person's file workspace so threads see it in
  // list_files and can attach it with upload_file. Replies { name } — the name it was saved under.
  if (pathname === "/upload-file" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/upload-file" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req, 28_000_000) // base64 of a file up to ~20MB
      .then(({ token, name, base64 }) => {
        const userId = verifySessionToken(token);
        if (!userId) { res.writeHead(401); res.end(); return; }
        if (!base64) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Missing base64" })); return; }
        const saved = saveUploadedFile(userId, name, Buffer.from(base64, "base64"));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: saved }));
      })
      .catch((e) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message ?? e) }));
      });
    return;
  }

  if (pathname === "/log" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ message }) => diagLog(`[client] ${message}`))
      .catch(() => {})
      .finally(() => {
        res.writeHead(204);
        res.end();
      });
    return;
  }

  // Text-to-speech proxy — Fish Audio's s2.1-pro-free (free through end of August), a fixed
  // reference_id (voice) picked once here rather than left client-configurable. Exists only so
  // FISH_AUDIO_API_KEY never has to ship to the browser, same reasoning as /stt and
  // DEEPGRAM_API_KEY. Token-gated for the same reason too — an unauthenticated client shouldn't
  // get free use of the key either. Returns raw audio/mpeg bytes directly (not JSON-wrapped) so
  // the client can hand the response straight to an <audio> element/Audio() via a Blob URL.
  if (pathname === "/tts" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/tts" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(async ({ token, text }) => {
        if (!verifySessionToken(token)) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (!text || !String(text).trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "text is required" }));
          return;
        }
        const key = process.env.FISH_AUDIO_API_KEY;
        if (!key) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "FISH_AUDIO_API_KEY is not set" }));
          return;
        }
        // Logged up front, not just timing after the fact — confirmed directly as a real
        // debugging gap, by request: diag.log could show the main agent DECIDING to say
        // something (main_agent_turn's own `content`) but never what actually got sent to Fish
        // Audio to be spoken, so there was no way to confirm the two matched, or that a reply was
        // spoken at all rather than silently dropped somewhere on the way to /tts. The "done"
        // line further down is what confirms this particular request actually finished streaming
        // — read together, "speaking" + "done" is the closest server-side proof a reply was
        // actually voiced, short of the client's own playback-finished log (fetchAndPlayFishTts:
        // finish(), relayed separately as a [client] line).
        diagLog(`[tts] speaking: "${String(text).slice(0, 300)}"`);
        // Diagnostics only, per request: this is the piece we had ZERO visibility into before —
        // ui/conversation/main.js only ever measured firstByteMs from ITS OWN fetch, which bundles
        // together our own request-handling overhead, the network hop to Fish Audio, however long
        // Fish Audio itself takes before sending ANY bytes back, and the hop back to the browser,
        // all as one number. Splitting it here tells us which piece is actually slow.
        const tFishCallStart = Date.now();
        const fishRes = await fetch("https://api.fish.audio/v1/tts", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
            model: "s2.1-pro-free",
          },
          body: JSON.stringify({
            text,
            reference_id: "75db9ff7e9064e3389e6490025b97974",
            format: "mp3",
          }),
        });
        const tFishHeaders = Date.now();
        diagLog(`[diag] /tts: queued-before-fish-call=${tFishCallStart - reqRecvAt}ms · fish-call-to-headers=${tFishHeaders - tFishCallStart}ms (Fish Audio's own time-to-first-response) · status=${fishRes.status}`);
        if (!fishRes.ok) {
          const errText = await fishRes.text().catch(() => "");
          diagLog(`[tts] Fish Audio error ${fishRes.status}: ${errText}`);
          res.writeHead(fishRes.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: errText || `Fish Audio returned ${fishRes.status}` }));
          return;
        }
        // Stream bytes straight through as Fish Audio sends them, instead of buffering the whole
        // reply into one Buffer first (the old `await fishRes.arrayBuffer()`). No Content-Length —
        // that's what tells Node to use chunked transfer-encoding, which is what lets the client
        // start playing (see ui/conversation/main.js's MSE-based playback) before generation has
        // even finished, rather than waiting on the slowest leg (full server-side buffer, THEN full
        // client-side download) before any audio can start. Whether Fish Audio itself generates
        // progressively or sends it all at once server-side is out of our control either way — this
        // is strictly no worse, and removes one whole buffering hop on our own end regardless.
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        let bytesStreamed = 0, firstChunkAt = null;
        for await (const chunk of fishRes.body) {
          if (firstChunkAt === null) {
            firstChunkAt = Date.now();
            diagLog(`[diag] /tts: first body chunk from Fish Audio at +${firstChunkAt - tFishCallStart}ms since the call started (headers arrived ${firstChunkAt - tFishHeaders}ms before this)`);
          }
          bytesStreamed += chunk.length;
          res.write(chunk);
        }
        res.end();
        diagLog(`[diag] /tts: done, total server-side time=${Date.now() - reqRecvAt}ms, ${bytesStreamed} bytes streamed`);
      })
      .catch((e) => {
        diagLog(`[tts] error: ${e.message ?? e}`);
        // Confirmed directly as a real crash, live: this used to call res.writeHead(500, ...)
        // unconditionally, assuming a failure always meant nothing had been sent yet. Not true —
        // a network blip (ETIMEDOUT) mid-stream, AFTER the 200 header and some real audio bytes
        // already went out above, lands here too, and calling writeHead() a second time throws
        // ERR_HTTP_HEADERS_SENT synchronously, inside a .catch() handler with nothing above it to
        // catch THAT — an unhandled exception that took the whole process down, not just this one
        // request. Headers already sent -> nothing left to do but end the (now-broken) stream;
        // the client's own /tts failure handling (fall back to on-device TTS) covers it from
        // there, same as any other /tts failure.
        if (res.headersSent) {
          res.end();
          return;
        }
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message ?? e) }));
      });
    return;
  }

  if (pathname === "/chat-test" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/chat-test" && req.method === "POST") {
    setCorsHeaders(res);
    // Propagates a client-side abort into the real LLM call — ui/conversation/main.js aborts its
    // /chat-test fetch the moment a checkpoint gets superseded by more speech (chatAbortController),
    // which closes this connection; without this, that abort was purely cosmetic on the client and
    // the actual outbound API call kept running to completion for nothing. Confirmed as a real
    // problem, not hypothetical: diag.log captured five overlapping checkpoints from one burst of
    // rapid pauses, all running as full uncancelled calls contending for the same provider-side
    // concurrency — two of them took 18.8s and 31.2s while an isolated one took 4.7s. See
    // plainChat's own comment (agent.js) for where `signal` actually gets used.
    const clientAbort = new AbortController();
    // res.on("close"), NOT req.on("close") — confirmed directly as a real bug: req's (the
    // INCOMING request body stream) 'close' fires once the request body finishes being read, which
    // happens almost instantly for a small JSON payload, completely unrelated to whether the
    // client is still around. That fired the abort within 1-4ms of every single request in
    // diag.log, cancelling every real LLM call before it could ever finish — the exact "stuck on
    // thinking forever" symptom this was supposed to fix, just via a new mechanism. res's (the
    // OUTGOING response) 'close' is the correct signal — it fires when the underlying connection
    // closes, and also fires on totally normal completion (after we call res.end() ourselves), so
    // it's only treated as a real client-abort if the response hasn't already been sent.
    res.on("close", () => { if (!res.writableEnded) clientAbort.abort(); });
    readJsonBody(req)
      .then(async ({ token, message, history, pendingQuestion }) => {
        if (!verifySessionToken(token)) {
          res.writeHead(401);
          res.end();
          return;
        }
        if (!message || !String(message).trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "message is required" }));
          return;
        }
        const t0 = Date.now();
        // Diagnostics only, per request: queued-before-call is body-parsing + auth-check overhead
        // between when Node dispatched the request and when we actually started the LLM call —
        // should be near-zero; if it isn't, that's Node's own event loop being busy with something
        // else, not the model or the network. history.length shows exactly how much context this
        // particular call is carrying, since a longer conversation sends a bigger prompt every turn.
        diagLog(`[diag] /chat-test: queued-before-call=${t0 - reqRecvAt}ms · historyEntries=${Array.isArray(history) ? history.length : 0} · messageLen=${String(message).length}${pendingQuestion ? " · answer-window turn" : ""}`);
        const reply = await plainChat(history, message, clientAbort.signal, pendingQuestion);
        const t1 = Date.now();
        diagLog(`[diag] /chat-test: llm-call=${t1 - t0}ms · replyLen=${reply.length}${reply.trim() === NOT_FOR_ME ? " · NOT_FOR_ME" : ""}`);
        if (res.writableEnded || res.destroyed) return; // client already gone — nothing to send back
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ reply, ms: Date.now() - t0 }));
      })
      .catch((e) => {
        if (clientAbort.signal.aborted) {
          diagLog(`[diag] /chat-test: cancelled — superseded by more speech before the LLM call finished`);
          return; // expected, not a real error — client is already gone, nothing to respond to
        }
        diagLog(`[chat-test] error: ${e.message ?? e}`);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message ?? e) }));
      });
    return;
  }

  res.writeHead(404);
  res.end();
});

httpServer.on("upgrade", (req, socket, head) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  const userId = verifySessionToken(searchParams.get("token"));

  if (pathname === "/bridge") {
    if (!userId) return socket.destroy(); // no valid session — never even reaches bridgeWss
    bridgeWss.handleUpgrade(req, socket, head, (ws) => bridgeWss.emit("connection", ws, userId));
  } else if (pathname === "/stt") {
    if (!userId) return socket.destroy();
    // Browser clients (MediaRecorder/AAC-in-mp4) send a self-describing container Deepgram can
    // auto-detect — no params needed, the default below. Android's native path (AudioRecord) has
    // no container, just raw PCM, so it has to tell Deepgram the format explicitly. Allow-listed
    // to these two keys only — never forward the query string wholesale into the upstream URL.
    const encoding = searchParams.get("encoding");
    const sampleRate = searchParams.get("sample_rate");
    sttWss.handleUpgrade(req, socket, head, (ws) => sttWss.emit("connection", ws, userId, { encoding, sampleRate }));
  } else {
    socket.destroy();
  }
});

// The one conversational entry point now: any client (ui/src's native apps, ui/conversation) sends
// plain client-initiated "user_message" for every judged, directed utterance — handled below by the
// main agent (agent.js's mainAgentTurn), which decides itself whether to just reply or delegate to a
// background task (run_thread -> agent.js's spawnTask -> the sub-agent, runTask). This replaces the
// old "start_task" protocol, which dispatched straight into runTask and blocked the whole pipeline
// on it until it finished — see project.md for why that no longer holds once tasks can run
// concurrently with ordinary conversation. Reply comes back once, directly on this socket, as
// "main_reply"/"main_reply_error"; any tasks it started report their own completion independently,
// whenever they're actually done, via bridge.js's taskFinished (task_done/task_error, tagged by
// taskId) — not from here.
// user_message replies (main_reply/main_reply_error) go through bridge.js's sendToUser — same
// queue-and-flush-on-reconnect every other non-request/reply push now shares (see that file's own
// comment on `outbound`). Used to be a second, separate queue reimplemented here that never
// actually shared logic with bridge.js's own — confirmed directly as a real, reproducible bug
// before EITHER queue existed: the original code just dropped a reply silently
// (current?.readyState === OPEN gated the send with no fallback, no log) the instant it missed a
// live socket.

bridgeWss.on("connection", (ws, userId) => {
  diagLog(`[server] app connected (${userId})`);
  setSocket(userId, ws); // installs bridge.js's own message listener AND flushes anything queued for this user while it was disconnected

  // One AbortController per in-flight "user_message" call, keyed by the client-generated id —
  // ui/conversation keeps listening speculatively through mainAgentTurn (same trick /chat-test's
  // plainChat always used) and sends "cancel_user_message" the instant more speech arrives, so a
  // still-forming thought doesn't get half-acted-on. See mainAgentTurn's own comment on what this
  // does and doesn't protect against. Scoped to this one connection — a reconnect just starts a
  // fresh, empty map; any abort controller from a dead connection is already moot.
  const inFlight = new Map(); // id -> AbortController

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    // "start_task" (the older protocol — dispatch straight into the sub-agent, one task at a time,
    // blocking) is gone; every client now goes through "user_message" -> the main agent, which
    // decides itself whether to reply or delegate, and can run any number of tasks in the
    // background while staying free to keep talking. This is a deliberate breaking change (the old
    // native apps' start_task/ask_questions/confirm_action flows aren't updated for it yet) — see
    // project.md.
    if (msg.type === "set_dnd") {
      setDnd(userId, !!msg.on); // app-level do-not-disturb toggle — freezes the idle reminder clock, nothing else; see agent.js's fireIdleReminder
      return;
    }

    if (msg.type === "client_idle") {
      setClientIdle(userId); // ui/conversation just returned to genuine wake-word-armed idle — see agent.js's clientIdle/maybeSurfaceNow for why this, not a blind timer, is what's allowed to surface the next queued item
      return;
    }

    // Debounced "still typing in the chat box" ping — BroBackgroundService.sendTypingFromJs, via
    // BroBackgroundPlugin.kt's `typing` method, called from app.js's askInput input listener.
    // markUserActivity is now a no-op in agent.js (the watchdog it used to feed is gone) — kept as
    // a call site so this ping still has somewhere to go if that ever changes.
    if (msg.type === "typing") {
      markUserActivity(userId);
      return;
    }

    if (msg.type === "cancel_user_message") {
      // Logged unconditionally (found or not) — added specifically to diagnose a real, confirmed
      // bug: a checkpoint sent to the main agent occasionally never gets any reply AND never gets
      // a main_reply_error either, with zero trace of why in diag.log (see the .catch below — an
      // aborted call is deliberately silent, so if `aborted` is ever true for a call that wasn't
      // ACTUALLY superseded, or a cancel arrives for an id that's already gone, this is invisible
      // without a log line at the cancel site itself).
      const hadController = inFlight.has(msg.id);
      diagLog(`[server] cancel_user_message id=${msg.id} found_in_flight=${hadController}`);
      inFlight.get(msg.id)?.abort();
      inFlight.delete(msg.id);
      return;
    }

    // Stop button on a browser-view card — end that thread now, so testing doesn't keep
    // burning browser-use / model spend. Same as the main agent's own kill_thread.
    if (msg.type === "stop_thread") {
      if (msg.taskId) killThread(userId, msg.taskId);
      return;
    }

    if (msg.type !== "user_message") return; // everything else is a bridge reply — bridge.js's own listener handles it

    const controller = new AbortController();
    if (msg.id) inFlight.set(msg.id, controller);
    diagLog(`[server] user_message id=${msg.id} dispatched — inFlight now has ${inFlight.size} entr${inFlight.size === 1 ? "y" : "ies"}`);

    // Deliberately NOT closing over `ws` for the reply below — same reasoning as sendToUser's own
    // use of getSocket() (see bridge.js): whichever connection is actually current by the time
    // mainAgentTurn resolves (almost immediately — it never blocks on a spawned task) is the one
    // that should get the reply, not necessarily the one that sent this.
    // `directednessCheckNeeded` — true only for an answer-window turn with no fresh wake word; a
    // wake-word command never needs to be second-guessed. See ui/conversation/main.js.
    mainAgentTurn(userId, msg.history, msg.text, !!msg.directednessCheckNeeded, controller.signal, false, msg.id, msg.imageDataUrl || null, msg.mode === "voice" ? "voice" : "text")
      .then(({ reply, taskIds, openItemPending, shots }) => {
        inFlight.delete(msg.id);
        diagLog(`[server] user_message id=${msg.id} resolved — reply="${String(reply ?? "").slice(0, 200)}"`);
        sendToUser(userId, "main_reply", { id: msg.id, reply, taskIds, openItemPending, ...(shots ? { shots } : {}) });
      })
      .catch((e) => {
        inFlight.delete(msg.id);
        // Logged unconditionally, INCLUDING the aborted case — added specifically to diagnose a
        // real, confirmed bug: a checkpoint occasionally gets no reply and no main_reply_error
        // either, with nothing in diag.log to explain why. Swallowing the error below (the actual
        // by-design behavior for a genuinely cancelled call — nothing sent it a cancel, nothing
        // should reply to it) previously did so silently; this line exists so the NEXT time this
        // happens, the log shows definitively whether `aborted` was actually true here and what
        // the underlying error even was, rather than the request just vanishing with no trace.
        diagLog(`[server] user_message id=${msg.id} rejected — aborted=${controller.signal.aborted} error=${String(e?.message ?? e)}`);
        if (controller.signal.aborted) return; // cancelled — superseded by more speech, not a real error, nothing to reply to
        sendToUser(userId, "main_reply_error", { id: msg.id, error: String(e.message ?? e) });
      });
  });

  ws.on("close", () => diagLog(`[server] app disconnected (${userId})`));
});

sttWss.on("connection", (clientWs, userId, { encoding, sampleRate } = {}) => {
  diagLog(`[stt] connection opened (${userId})`);
  clientWs.on("close", () => diagLog(`[stt] connection closed (${userId})`));

  const key = process.env.DEEPGRAM_API_KEY;
  if (!key) {
    clientWs.send(JSON.stringify({ type: "error", error: "DEEPGRAM_API_KEY is not set — voice dictation is unavailable until it is." }));
    clientWs.close();
    return;
  }

  // interim_results streams partial transcripts as they firm up — that's what drives the
  // word-by-word live render; smart_format/punctuate clean up the final line. encoding/sample_rate
  // are present for raw-PCM clients — BroBackgroundService.kt's own native path, and now also
  // ui/wakeword-test/main.js's listen() (switched off chunked MediaRecorder/WebM onto a
  // ScriptProcessorNode streaming raw PCM, same technique its wake-word capture already used) —
  // omitted only for whatever other container-format client might still exist.
  //
  // endpointing=500: ui/wakeword-test's checkPause (see its own comments) deliberately does NOT
  // act on speech_final directly — it was observed firing on background noise alone, and only acts
  // on the separate UtteranceEnd message instead. ui/conversation (see its main.js) is trying the
  // opposite, simpler approach on purpose: react to speech_final directly, no UtteranceEnd at all,
  // trading some risk of a noise-triggered false pause for lower latency. endpointing must stay ON
  // (confirmed directly: fully disabling it made is_final finalize in ~4s instead of ~1s, not a
  // speech_final-only knob as first assumed). Tried 500ms, then 1000ms (felt more than 2x longer
  // than 500, not just 2x, per direct feedback testing this live), then 700ms as a middle point —
  // settled back on 500ms. utterance_end_ms is left in place (harmless, just unused right now) so
  // UtteranceEnd-based clients like wakeword-test keep working unchanged if that's picked back up
  // later.
  let dgUrl = "wss://api.deepgram.com/v1/listen?model=nova-3&interim_results=true&smart_format=true&punctuate=true&endpointing=500&utterance_end_ms=1000";
  if (encoding) dgUrl += `&encoding=${encodeURIComponent(encoding)}`;
  if (sampleRate) dgUrl += `&sample_rate=${encodeURIComponent(sampleRate)}`;
  const dgWs = new WebSocket(dgUrl, { headers: { Authorization: `Token ${key}` } });

  dgWs.on("open", () => diagLog(`[stt] deepgram connected (${userId})`));
  // Deepgram always sends JSON text frames here, but the `ws` library hands every incoming
  // message to this callback as a Buffer regardless of the frame's original text/binary bit —
  // and clientWs.send(buffer) infers BINARY framing from the argument being a Buffer, silently
  // flipping a text frame into a binary one. The browser then receives a Blob instead of a
  // string, JSON.parse(blob) throws, and app.js's `catch { return; }` swallows it with zero
  // visible symptom — transcripts just never arrive, no error anywhere. Forwarding as
  // data.toString() forces clientWs.send() down its string branch instead, preserving text framing.
  dgWs.on("message", (data) => {
    const text = data.toString();
    diagLog(`[stt] deepgram raw: ${text.slice(0, 300)}`); // TEMP DEBUG
    // Real speech only, not the constant stream of empty-transcript interim events Deepgram sends
    // while the mic's just open and picking up silence/background noise. A non-empty transcript,
    // interim or final, means someone's actually mid-sentence right now — markUserActivity is a
    // no-op in agent.js now, but this call site is kept in case that changes again.
    try {
      const transcript = JSON.parse(text)?.channel?.alternatives?.[0]?.transcript;
      if (transcript && transcript.trim()) markUserActivity(userId);
    } catch {}
    clientWs.readyState === WebSocket.OPEN && clientWs.send(text);
  });
  dgWs.on("error", (e) => {
    diagLog(`[stt] deepgram error (${userId}): ${e.message ?? e}`);
    clientWs.readyState === WebSocket.OPEN && clientWs.send(JSON.stringify({ type: "error", error: String(e.message ?? e) }));
  });
  dgWs.on("close", (code) => {
    diagLog(`[stt] deepgram closed (${userId}, code=${code})`);
    clientWs.readyState === WebSocket.OPEN && clientWs.close();
  });

  // isBinary distinguishes real PCM audio (forward as-is) from a client-sent JSON control frame
  // like {"type":"KeepAlive"} (BroBackgroundService.kt's own startSttKeepAlive) — confirmed as a
  // real bug: blindly forwarding `chunk` (always a Buffer, per the `ws` library, regardless of the
  // frame's original text/binary bit) sent KeepAlive down to Deepgram AS BINARY, the exact same
  // Buffer-coercion issue already fixed in the opposite direction above (dgWs.on("message")) —
  // Deepgram would have read those ~26 bytes as raw PCM audio, not the recognized KeepAlive
  // control message, silently defeating the whole point of sending it.
  clientWs.on("message", (chunk, isBinary) => {
    if (dgWs.readyState !== WebSocket.OPEN) return;
    dgWs.send(isBinary ? chunk : chunk.toString());
  });
  clientWs.on("close", () => dgWs.close());
});

httpServer.listen(PORT, () => console.log(`[server] auth on http://localhost:${PORT}/auth/google, bridge on ws://localhost:${PORT}/bridge, stt on ws://localhost:${PORT}/stt`));

// Picks back up any thread that was genuinely mid-task when the previous process died (a redeploy,
// a crash) — see threadStateStore.js/agent.js's resumeInterruptedTasks for the full story. Fired
// after listen() starts, not before: a resumed thread can immediately push browser_view/tell_user
// over the bridge, so the WS server needs to already be up to receive whoever reconnects.
// SKIP_RESUME_THREADS=1 skips this for one run (real cost otherwise — each resumed thread reopens
// a real browser session) without touching the persisted state on disk; every parked thread just
// stays parked and picks back up on the next real boot, same as if this run never happened.
if (process.env.SKIP_RESUME_THREADS === "1") {
  console.log("[server] SKIP_RESUME_THREADS=1 — leaving parked threads parked for this run");
} else {
  resumeInterruptedTasks();
}
