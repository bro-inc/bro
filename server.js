// Local process the app talks to (see project.md — agent.js stays local, not hosted). Owns:
//   POST /auth/google — verifies a Google ID token (auth.js) and returns a session token. The
//                        one plain HTTP route on this server; everything else is WebSocket.
//   /bridge?token=...  — the JSON round trip bridge.js uses for every human-in-the-loop gate
//                        (wallet sheet, question dropdown, phone unlock) and for pushed
//                        communicator_announce messages (see pushCommunicatorAnnounce below), plus
//                        the plain client-initiated { type: "start_task", prompt } the main app
//                        (ui/src/app.js) still sends to kick off a task directly — it hasn't been
//                        migrated onto the communicator flow the way ui/wakeword-test/main.js has.
//                        The session token in the query string is what makes this multi-user: it's
//                        verified before the upgrade completes, and everything from here on is
//                        scoped to that one userId — a different user's socket, wallet, phone
//                        keystore, and Browserbase context are never reachable from this connection.
//   /stt?token=...     — a thin audio proxy to Deepgram nova-3. Exists only so DEEPGRAM_API_KEY
//                        never has to ship inside the app bundle. Also token-gated, even though
//                        it never touches per-user data itself — an unauthenticated client
//                        shouldn't get free use of the Deepgram key either.
//   /voiceprint?token=...       — enrollment: client streams raw PCM16 (binary frames, no header
//                                 byte — this socket is single-purpose, unlike mans-best-friend's
//                                 shared audio socket), server responds with enrollment-progress
//                                 / enrollment-done / enrollment-error (see voiceprints.js).
//   POST /voiceprint/classify   — one-shot: raw PCM16 body, { matched, score, enrolled } back.
//                                 What the wake-word trigger calls to gate itself against the
//                                 enrolled voice — see voiceprints.js's classifySpeaker and
//                                 WakeWordPlugin.swift's verifySpeaker for how `enrolled` (fails
//                                 open when false) is used to tell "nothing to check against" apart
//                                 from "checked, didn't match".
//   GET  /voiceprint/status     — { enrolled: bool }. What the app checks right after sign-in to
//                                 decide whether to show the first-run voice-enrollment screen.
//   POST /tts          — text-to-speech proxy to Fish Audio (s2.1-pro-free, fixed voice), same
//                        never-ship-the-key reasoning as /stt. Returns raw audio/mpeg bytes.
//   POST /chat-test     — plain tool-free chat completion on the main model (agent.js's
//                        plainChat), for ui/chat-test's isolated model-latency test and
//                        ui/conversation's turn-taking — no communicator, no tasks, no tools in
//                        the picture at all. Optional `pendingQuestion` folds in "is this even
//                        addressed to me" alongside the real reply — see plainChat's own comment.
//   POST /log          — lets the browser forward its console output here, appended to the same
//                        diag.log file as this server's own [diag] lines (see diagLog below) — so
//                        client-side and server-side diagnostics land in one place readable
//                        without needing terminal/browser-devtools access at all. Unauthenticated
//                        on purpose (debug-only, touches no per-user state).
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { WebSocketServer, WebSocket } from "ws";
import { setSocket, getSocket } from "./bridge.js";
import { runTask, quickSideReply, plainChat, NOT_FOR_ME } from "./agent.js";
import { runCommunicatorTurn, runAnnounceTurn } from "./communicator.js";
import { taskEvents, getUnannounced } from "./tasks.js";
import { verifyGoogleIdToken, createSessionToken, verifySessionToken } from "./auth.js";
import { initVoiceprints, classifySpeaker, startEnrollment, feedEnrollment, finishEnrollment, cancelEnrollment, hasProfile } from "./voiceprints.js";

// All [diag]/[client] lines go here (gitignored, *.log) as well as to console — so they can be
// read directly (Read/tail diag.log) without needing access to whatever terminal this process
// happens to be running in, or a live browser-devtools connection. Fire-and-forget: a failed write
// here should never be what breaks a request.
function diagLog(line) {
  const stamped = `[${new Date().toISOString().slice(11, 23)}] ${line}`;
  console.log(stamped);
  appendFile("diag.log", stamped + "\n").catch(() => {});
}

// PORT is Railway's (and most PaaS hosts') own convention — it assigns this dynamically and
// routes its public domain to whatever the container actually listens on, so it has to win over
// UI_BRIDGE_PORT (the local-dev override name) when both are present.
const PORT = Number(process.env.PORT || process.env.UI_BRIDGE_PORT || 8787);

// Voice fingerprinting (voiceprints.js) runs as a local Python sidecar — TitaNet via NeMo, no
// pure-JS equivalent. Spawned and health-checked below, before this server starts accepting
// connections — same shape as mans-best-friend's server.js (that repo's original voice-gate
// design), adjusted for this app's actual venv/entry-point layout (see Dockerfile).
const SIDECAR_PORT = 8008;
const SIDECAR_URL = `http://127.0.0.1:${SIDECAR_PORT}`;
const SIDECAR_PYTHON = path.join(process.cwd(), ".venv-nemo", "bin", "python3");

function startSidecar() {
  const child = spawn(SIDECAR_PYTHON, ["-m", "uvicorn", "sidecar.embed_server:app", "--host", "127.0.0.1", "--port", String(SIDECAR_PORT)], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => process.stdout.write(`[sidecar] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[sidecar] ${d}`));
  child.on("exit", (code) => {
    if (code !== null && code !== 0) console.error(`[sidecar] exited with code ${code}`);
  });
  return child;
}

// 60s was the original timeout here, tuned against nothing in particular — measured directly
// (see this session's diagnostic: PYTHONUNBUFFERED python3 -c "import sidecar.embed_server")
// against a cold container with no cached model, it actually took ~488s: NGC download is fast
// (~6s), but nemo_toolkit's own import plus EncDecSpeakerLabelModel restoring the TitaNet
// checkpoint (parsing its embedded training-time manifest/augmentor config, building the graph,
// loading weights) genuinely takes minutes on CPU, not seconds. 60s was failing every cold boot,
// local or Railway. Logs progress periodically so a long wait doesn't look like a silent hang.
async function waitForSidecar(url, timeoutMs = 600000) {
  const start = Date.now();
  let lastLog = 0;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    const elapsed = Date.now() - start;
    if (elapsed - lastLog > 15000) {
      console.log(`[sidecar] still waiting for health check... (${Math.round(elapsed / 1000)}s elapsed)`);
      lastLog = elapsed;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("voiceprint sidecar did not become healthy in time");
}

const httpServer = createServer();
const bridgeWss = new WebSocketServer({ noServer: true });
const sttWss = new WebSocketServer({ noServer: true });
const voiceprintWss = new WebSocketServer({ noServer: true });

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) req.destroy(new Error("body too large")); // an ID token is a few KB at most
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

// For /voiceprint/classify's raw PCM16 body — a few seconds of 16kHz mono audio, a few hundred
// KB at most, well under the cap below.
function readRawBody(req, maxBytes = 4_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) req.destroy(new Error("body too large"));
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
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
// Fires whenever a minion pauses/finishes/errors (tasks.js) — pushes a communicator turn right
// then instead of waiting for the user to talk again, so a completed task gets announced (and its
// browser tab killed, if the communicator decides nothing more is coming) promptly instead of
// sitting silently until the next time the user happens to say something. `announceInFlight`
// guards against two of these overlapping for the same user (two minions finishing seconds apart);
// the while-loop inside re-checks getUnannounced() after each turn so an update that arrives WHILE
// a turn is running still gets its own turn right after, rather than waiting for a third event.
const announceInFlight = new Set();

taskEvents.on("update", (userId) => {
  pushCommunicatorAnnounce(userId).catch((e) => console.error("[communicator] announce failed:", e));
});

async function pushCommunicatorAnnounce(userId) {
  if (announceInFlight.has(userId)) {
    console.log(`[server] pushCommunicatorAnnounce: already in flight for ${userId}, skipping (getUnannounced will still be picked up by that run's own while-loop)`);
    return;
  }
  announceInFlight.add(userId);
  try {
    while (getUnannounced(userId).length) {
      const ws = getSocket(userId);
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        console.log(`[server] pushCommunicatorAnnounce: nobody connected for ${userId} — leaving unannounced for later`);
        break;
      }
      const judgment = await runAnnounceTurn(userId, { quickSideReply });
      console.log(`[server] pushCommunicatorAnnounce: judgment for ${userId} = ${JSON.stringify(judgment)}`);
      if (judgment?.reply) ws.send(JSON.stringify({ type: "communicator_announce", text: judgment.reply }));
    }
  } finally {
    announceInFlight.delete(userId);
  }
}


httpServer.on("request", (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  // Diagnostics only, per request: a timestamp the INSTANT Node's own HTTP layer dispatches this
  // request, before any of our own body-parsing/routing work — catches event-loop congestion
  // (something else keeping Node busy) that wouldn't show up in any downstream, code-measured
  // duration, since those all start their own clocks only once this handler is already running.
  const reqRecvAt = Date.now();
  if (pathname === "/chat-test" || pathname === "/tts") {
    diagLog(`[diag] ${req.method} ${pathname} received`); // diagLog's own prefix already timestamps this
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

  // What the wake-word trigger calls natively to gate itself against the enrolled voice — see
  // WakeWordPlugin's trigger handler (once merged in). Token-gated like every other per-user
  // route here; body is raw PCM16, not JSON, since this is audio, not a control message.
  if (pathname === "/voiceprint/classify" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  // Mid-listening communicator call — see project.md. Called after every ~1s pause Deepgram's
  // endpointing/UtteranceEnd detects, not on a fixed schedule. Decides directed/complete as
  // before, but is now a small TOOL-CALLING loop (runCommunicatorTurn, communicator.js) instead of
  // a single JSON-only call: it can look up existing tasks (search_tasks) and, for a status
  // question, forward it straight into that task's own conversation (ask_subagent) to get a real
  // answer instead of guessing — then finalizes with the respond tool. mode "new_task" spawns a
  // genuinely concurrent runTask() (own taskId, own Browserbase session, tracked in tasks.js) that
  // this endpoint does NOT wait on; the caller gets back just a short spoken acknowledgment and
  // goes straight back to listening. Multiple such tasks can be running at once for the same user.
  // This is one of two ways the communicator ever runs now — see pushCommunicatorAnnounce above
  // for the other (minion-driven, no user utterance involved).
  if (pathname === "/judge-listening" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/voiceprint/classify" && req.method === "POST") {
    setCorsHeaders(res);
    const url = new URL(req.url, "http://localhost");
    const userId = verifySessionToken(url.searchParams.get("token"));
    if (!userId) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing or invalid session token." }));
      return;
    }
    // "trigger" (looser TRIGGER_MATCH_THRESHOLD) vs. omitted/anything else (standard
    // MATCH_THRESHOLD) — see voiceprints.js's classifySpeaker for why this is a fixed named
    // context rather than a client-supplied numeric threshold.
    const context = url.searchParams.get("context");
    readRawBody(req)
      .then(async (body) => {
        const pcm = new Int16Array(body.buffer, body.byteOffset, body.length / 2);
        const result = await classifySpeaker(userId, pcm, context);
        // `enrolled` lets the caller (WakeWordPlugin's voice gate) tell "no profile to check
        // against" apart from "profile exists, didn't match" — matched is always false in both
        // cases otherwise, and those need very different handling (let the wake word through
        // vs. actually block it). See that plugin's verifySpeaker for the fail-open reasoning.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...result, enrolled: hasProfile(userId) }));
      })
      .catch((e) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message ?? e) }));
      });
    return;
  }

  if (pathname === "/judge-listening" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(async ({ token, conversation, segment, forceDirected, forceComplete }) => {
        const userId = verifySessionToken(token);
        if (!userId) {
          res.writeHead(401);
          res.end();
          return;
        }
        // forceDirected: true only right after the wake word (see ui/wakeword-test/main.js's
        // onWakeTriggered) — a hard guarantee enforced in runCommunicatorTurn itself, not just a
        // prompt hint the model could still get wrong. forceComplete: true only on the one retry
        // fired 2s after an incomplete verdict with nothing new said since — same deal, enforced
        // in code, not just asked for.
        const judgment = await runCommunicatorTurn(userId, conversation, segment, { runTask, quickSideReply }, { forceDirected: !!forceDirected, forceComplete: !!forceComplete });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(judgment));
      })
      .catch((e) => {
        console.error("[judge-listening] error:", e);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          directed: true,
          complete: true,
          mode: "reply",
          reply: "Sorry, I'm having trouble right now.",
          reason: `error: ${e.message ?? e}`,
        }));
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
          console.error(`[tts] Fish Audio error ${fishRes.status}: ${errText}`);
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
        console.error("[tts] error:", e);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message ?? e) }));
      });
    return;
  }

  if (pathname === "/voiceprint/status" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/chat-test" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/voiceprint/status" && req.method === "GET") {
    setCorsHeaders(res);
    const userId = verifySessionToken(new URL(req.url, "http://localhost").searchParams.get("token"));
    if (!userId) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing or invalid session token." }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ enrolled: hasProfile(userId) }));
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
        console.error("[chat-test] error:", e);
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
  } else if (pathname === "/voiceprint") {
    if (!userId) return socket.destroy();
    voiceprintWss.handleUpgrade(req, socket, head, (ws) => voiceprintWss.emit("connection", ws, userId));
  } else {
    socket.destroy();
  }
});

// Two task-kickoff protocols share this socket right now: the main app (ui/src/app.js + its
// iOS/Android copies) still sends the plain client-initiated "start_task" handled below — it
// hasn't been migrated onto the communicator flow yet, so this stays in place for it. The newer
// path (ui/wakeword-test/main.js) never sends start_task at all — every task it starts comes out
// of a communicator decision instead (communicator.js's runCommunicatorTurn, mode "new_task"),
// tracked in tasks.js's registry from the moment it's created, with the full pause/announce/kill
// machinery attached. A start_task-spawned task gets none of that (no taskId, no registry entry —
// setRunning/setPaused/etc. silently no-op against one, see agent.js's runTask) and just reports
// back the old way, directly on this socket, once.
bridgeWss.on("connection", (ws, userId) => {
  console.log(`[server] app connected (${userId})`);
  setSocket(userId, ws); // installs bridge.js's own message listener, filtered to its pending request ids

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type !== "start_task") return; // everything else is a bridge reply — bridge.js's own listener handles it

    // Deliberately NOT closing over `ws` for the completion notification below — startTask() in
    // app.js closes this exact connection and hands off to a new one (BroBackgroundService on
    // Android, a reconnected direct socket on iOS/fallback) within milliseconds of sending
    // start_task, long before a real runTask() finishes. Sending on the stale `ws` here would
    // silently no-op forever (readyState never OPEN again), leaving the app stuck on "Bro is
    // working…" with no error surfaced. getSocket(userId) re-resolves to whichever connection is
    // actually current when the result is ready — same mechanism setSocket()/request() already
    // use for wallet/question prompts mid-task.
    runTask(userId, msg.prompt, msg.history)
      .then((result) => {
        const current = getSocket(userId);
        if (current?.readyState === WebSocket.OPEN) current.send(JSON.stringify({ type: "task_done", result }));
      })
      .catch((e) => {
        const current = getSocket(userId);
        if (current?.readyState === WebSocket.OPEN) current.send(JSON.stringify({ type: "task_error", error: String(e.message ?? e) }));
      });
  });

  ws.on("close", () => console.log(`[server] app disconnected (${userId})`));
});

sttWss.on("connection", (clientWs, userId, { encoding, sampleRate } = {}) => {
  console.log(`[stt] connection opened (${userId})`);
  clientWs.on("close", () => console.log(`[stt] connection closed (${userId})`));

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

  dgWs.on("open", () => console.log(`[stt] deepgram connected (${userId})`));
  // Deepgram always sends JSON text frames here, but the `ws` library hands every incoming
  // message to this callback as a Buffer regardless of the frame's original text/binary bit —
  // and clientWs.send(buffer) infers BINARY framing from the argument being a Buffer, silently
  // flipping a text frame into a binary one. The browser then receives a Blob instead of a
  // string, JSON.parse(blob) throws, and app.js's `catch { return; }` swallows it with zero
  // visible symptom — transcripts just never arrive, no error anywhere. Forwarding as
  // data.toString() forces clientWs.send() down its string branch instead, preserving text framing.
  dgWs.on("message", (data) => {
    console.log(`[stt] deepgram raw: ${data.toString().slice(0, 300)}`); // TEMP DEBUG
    clientWs.readyState === WebSocket.OPEN && clientWs.send(data.toString());
  });
  dgWs.on("error", (e) => {
    console.error(`[stt] deepgram error (${userId})`, e.message ?? e);
    clientWs.readyState === WebSocket.OPEN && clientWs.send(JSON.stringify({ type: "error", error: String(e.message ?? e) }));
  });
  dgWs.on("close", (code) => {
    console.log(`[stt] deepgram closed (${userId}, code=${code})`);
    clientWs.readyState === WebSocket.OPEN && clientWs.close();
  });

  clientWs.on("message", (chunk) => dgWs.readyState === WebSocket.OPEN && dgWs.send(chunk));
  clientWs.on("close", () => dgWs.close());
});

// Enrollment: client sends { type: "start-enrollment" } (JSON, no name field — one profile per
// userId, unlike mans-best-friend's single-device multi-named-profile design), then a run of
// binary PCM16 frames (raw, no header byte — unlike /stt this socket is single-purpose, so
// there's nothing to disambiguate), then { type: "finish-enrollment" } to end and trigger the
// average+save. cancelEnrollment() on close covers a dropped connection mid-recording so a
// half-finished session doesn't linger in voiceprints.js's activeChunks map forever.
voiceprintWss.on("connection", (ws, userId) => {
  console.log(`[voiceprint] connection opened (${userId})`);
  let enrolling = false;

  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      if (!enrolling || data.length === 0) return;
      // Copy into a fresh buffer — data's byteOffset isn't guaranteed 2-byte aligned, which
      // Int16Array requires of its backing buffer (same reasoning as mans-best-friend's server.js).
      const pcm = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length));
      try {
        const seconds = feedEnrollment(userId, pcm);
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "enrollment-progress", seconds }));
      } catch (e) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "enrollment-error", error: String(e.message ?? e) }));
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (msg.type === "start-enrollment") {
      startEnrollment(userId);
      enrolling = true;
      console.log(`[voiceprint] enrollment recording started (${userId})`);
    } else if (msg.type === "finish-enrollment") {
      if (!enrolling) return;
      enrolling = false;
      finishEnrollment(userId)
        .then((result) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "enrollment-done", seconds: result.seconds }));
        })
        .catch((e) => {
          console.error(`[voiceprint] enrollment error (${userId})`, e);
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "enrollment-error", error: String(e.message ?? e) }));
        });
    }
  });

  ws.on("close", () => {
    console.log(`[voiceprint] connection closed (${userId})`);
    if (enrolling) cancelEnrollment(userId); // dropped mid-recording — don't leave a stale session
  });
});

// Sidecar readiness used to block httpServer.listen() entirely — meaning task submission,
// wallet, auth, everything, was unreachable for as long as the sidecar took to boot. Harmless
// when that was ~seconds, but the ~488s measured above means a cold boot (local or Railway) took
// the WHOLE app down for 8 minutes to gate a feature (voice enrollment/wake-word verification)
// nothing else depends on. Now: listen immediately, bring the sidecar up in the background, and
// let initVoiceprints(SIDECAR_URL) land whenever it's actually ready. Until then, sidecarUrl
// stays null inside voiceprints.js — classifySpeaker/finishEnrollment's fetch calls fail fast
// with a real (if unpolished) error, which the existing per-request try/catch in the routes
// below already surfaces to the client rather than hanging.
startSidecar();
waitForSidecar(SIDECAR_URL)
  .then(() => {
    initVoiceprints(SIDECAR_URL);
    console.log("[sidecar] healthy — voice enrollment/verification is now available");
  })
  .catch((err) => console.error(`[sidecar] never became healthy: ${err.message} — voice enrollment/verification will keep failing until this is fixed and the server restarted`));

httpServer.listen(PORT, () => console.log(`[server] auth on http://localhost:${PORT}/auth/google, bridge on ws://localhost:${PORT}/bridge, stt on ws://localhost:${PORT}/stt, voiceprint on ws://localhost:${PORT}/voiceprint`));
