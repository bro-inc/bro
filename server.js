// Local process the app talks to (see project.md — agent.js stays local, not hosted). Owns two
// WebSocket endpoints on one HTTP server:
//   /bridge — the JSON round trip bridge.js uses for every human-in-the-loop gate (wallet
//             sheet, question dropdown, phone unlock), plus the one plain message the app sends
//             the other direction: { type: "start_task", prompt } to actually kick off runTask.
//   /stt    — a thin audio proxy to Deepgram nova-3. Exists only so DEEPGRAM_API_KEY never has
//             to ship inside the app bundle: the app streams mic audio in, this forwards it to
//             Deepgram with the key attached server-side, and relays transcripts straight back
//             unmodified (same JSON shape Deepgram sends — the app parses it directly).
//
// One app connected at a time (see bridge.js) — this is a local dev/personal-use process, not a
// multi-tenant server.
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { setSocket } from "./bridge.js";
import { runTask } from "./agent.js";

const PORT = Number(process.env.UI_BRIDGE_PORT || 8787);

const httpServer = createServer();
const bridgeWss = new WebSocketServer({ noServer: true });
const sttWss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname === "/bridge") bridgeWss.handleUpgrade(req, socket, head, (ws) => bridgeWss.emit("connection", ws, req));
  else if (pathname === "/stt") sttWss.handleUpgrade(req, socket, head, (ws) => sttWss.emit("connection", ws, req));
  else socket.destroy();
});

bridgeWss.on("connection", (ws) => {
  console.log("[server] app connected");
  setSocket(ws); // installs bridge.js's own message listener, filtered to its pending request ids

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type !== "start_task") return; // everything else is a bridge reply — bridge.js's own listener handles it

    runTask(msg.prompt)
      .then((result) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "task_done", result })))
      .catch((e) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "task_error", error: String(e.message ?? e) })));
  });

  ws.on("close", () => console.log("[server] app disconnected"));
});

sttWss.on("connection", (clientWs) => {
  const key = process.env.DEEPGRAM_API_KEY;
  if (!key) {
    clientWs.send(JSON.stringify({ type: "error", error: "DEEPGRAM_API_KEY is not set — voice dictation is unavailable until it is." }));
    clientWs.close();
    return;
  }

  // interim_results streams partial transcripts as they firm up — that's what drives the
  // word-by-word live render; smart_format/punctuate clean up the final line.
  const dgUrl = "wss://api.deepgram.com/v1/listen?model=nova-3&interim_results=true&smart_format=true&punctuate=true";
  const dgWs = new WebSocket(dgUrl, { headers: { Authorization: `Token ${key}` } });

  dgWs.on("message", (data) => clientWs.readyState === WebSocket.OPEN && clientWs.send(data));
  dgWs.on("error", (e) => clientWs.readyState === WebSocket.OPEN && clientWs.send(JSON.stringify({ type: "error", error: String(e.message ?? e) })));
  dgWs.on("close", () => clientWs.readyState === WebSocket.OPEN && clientWs.close());

  clientWs.on("message", (chunk) => dgWs.readyState === WebSocket.OPEN && dgWs.send(chunk));
  clientWs.on("close", () => dgWs.close());
});

httpServer.listen(PORT, () => console.log(`[server] bridge on ws://localhost:${PORT}/bridge, stt on ws://localhost:${PORT}/stt`));
