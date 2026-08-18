// Local process the app talks to (see project.md — agent.js stays local, not hosted). Owns:
//   POST /auth/google — verifies a Google ID token (auth.js) and returns a session token. The
//                        one plain HTTP route on this server; everything else is WebSocket.
//   /bridge?token=...  — the JSON round trip bridge.js uses for every human-in-the-loop gate
//                        (wallet sheet, question dropdown, phone unlock), plus the one plain
//                        message the app sends the other direction: { type: "start_task",
//                        prompt } to kick off runTask. The session token in the query string is
//                        what makes this multi-user: it's verified before the upgrade completes,
//                        and everything from here on is scoped to that one userId — a different
//                        user's socket, wallet, phone keystore, and Browserbase context are never
//                        reachable from this connection.
//   /stt?token=...     — a thin audio proxy to Deepgram nova-3. Exists only so DEEPGRAM_API_KEY
//                        never has to ship inside the app bundle. Also token-gated, even though
//                        it never touches per-user data itself — an unauthenticated client
//                        shouldn't get free use of the Deepgram key either.
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { setSocket, getSocket } from "./bridge.js";
import { runTask, judgeModel, judgeModelName } from "./agent.js";
import { verifyGoogleIdToken, createSessionToken, verifySessionToken } from "./auth.js";

// PORT is Railway's (and most PaaS hosts') own convention — it assigns this dynamically and
// routes its public domain to whatever the container actually listens on, so it has to win over
// UI_BRIDGE_PORT (the local-dev override name) when both are present.
const PORT = Number(process.env.PORT || process.env.UI_BRIDGE_PORT || 8787);

const httpServer = createServer();
const bridgeWss = new WebSocketServer({ noServer: true });
const sttWss = new WebSocketServer({ noServer: true });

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

httpServer.on("request", (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");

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
  // testing is done; unauthenticated on purpose, it's not touching any per-user state.
  if (pathname === "/log" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/log" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(({ message }) => console.log(`[client] ${message}`))
      .catch(() => {})
      .finally(() => {
        res.writeHead(204);
        res.end();
      });
    return;
  }

  // Mid-listening "was that actually directed at me" judgment call — see project.md. Called after
  // every ~5s pause Deepgram's endpointing detects, not on a fixed schedule. The instant a pause's
  // content comes back "directed": true, the caller acts on it immediately — this route has no
  // memory of its own between calls, so the client always sends the full transcript-so-far, not
  // just the newest segment.
  if (pathname === "/judge-listening" && req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (pathname === "/judge-listening" && req.method === "POST") {
    setCorsHeaders(res);
    readJsonBody(req)
      .then(async ({ token, taskPrompt, transcriptSoFar }) => {
        if (!verifySessionToken(token)) {
          res.writeHead(401);
          res.end();
          return;
        }
        const completion = await judgeModel.chat.completions.create({
          model: judgeModelName,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content:
                "You are deciding whether something a person just said, while talking near a voice assistant, was " +
                "actually meant for the assistant — or clearly just background noise/them talking to someone else " +
                "nearby (they may have gotten briefly interrupted mid-conversation with the assistant). You're given " +
                "the request that started this listening session and the full transcript picked up so far, in " +
                "order. The person just paused for about 5 seconds. The instant something directed at the " +
                "assistant comes through, it acts on it immediately — so only mark \"directed\": true once the " +
                "content genuinely reads as addressed to/intended for the assistant, not merely plausible-sounding " +
                "words. Respond with only a JSON object: {\"directed\": boolean, \"reason\": \"short string\"}.",
            },
            {
              role: "user",
              content: `Request that started this listening session: ${JSON.stringify(taskPrompt || "")}\n\nTranscript so far:\n${transcriptSoFar || ""}`,
            },
          ],
        });
        const raw = completion.choices[0]?.message?.content ?? "{}";
        let judgment;
        try {
          judgment = JSON.parse(raw);
        } catch {
          judgment = { directed: true, reason: "judge model returned unparseable output — defaulting to directed so the app doesn't hang" };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(judgment));
      })
      .catch((e) => {
        console.error("[judge-listening] error:", e);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ directed: true, reason: `error: ${e.message ?? e}` }));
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
    runTask(userId, msg.prompt)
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
  // are only present for raw-PCM clients (BroBackgroundService.kt) — omitted entirely for
  // container-format clients (the web mic), same URL as before for them. endpointing=5000 makes
  // speech_final wait for 5s of silence instead of Deepgram's default (~10ms) — the only
  // consumer of speech_final left is the hands-free ask_questions/confirm_action/wake-word listen
  // loop (iOS + Android + this web test harness); the web mic's own dictation UI ignores
  // speech_final entirely now (see app.js's finishListening() comment) so this only affects that
  // hands-free path. A pause no longer ends listening by itself — it just triggers a
  // /judge-listening call (see that route above) that decides whether the person's actually done
  // or just paused mid-thought/got briefly interrupted, so 5s (vs the old 10s, tuned back when a
  // raw pause WAS the end-of-listening signal) is deliberately snappier now that a bad guess here
  // just costs one more judge round trip instead of cutting someone off outright.
  let dgUrl = "wss://api.deepgram.com/v1/listen?model=nova-3&interim_results=true&smart_format=true&punctuate=true&endpointing=5000";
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

httpServer.listen(PORT, () => console.log(`[server] auth on http://localhost:${PORT}/auth/google, bridge on ws://localhost:${PORT}/bridge, stt on ws://localhost:${PORT}/stt`));
