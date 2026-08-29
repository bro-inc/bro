package com.akshat.bro

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.app.NotificationCompat
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * The single, always-alive owner of the /bridge websocket for the WHOLE app session — started once
 * at app launch (see startIdleStatic, called from WakeWordPlugin.start()) and never fully torn
 * down again until wake-word listening is explicitly disarmed (shutdown()). Direct counterpart of
 * the browser client's own always-open tab/bridge socket, not just of its per-conversation turn
 * loop: this service spends most of its life idle (wake-word detector owns the mic, server knows
 * via client_idle it's safe to speak up unprompted — see enterIdle()) and only actively listens
 * for the duration of one real conversation (a wake trigger, or a proactive push arriving while
 * idle — see enterActive()/enterActiveFromWake()), returning to idle afterward rather than
 * stopping. `history`/`pendingQuestion` persist across that whole session, same as the browser
 * client's own module-level state does. See each function below for how it maps back to its
 * ui/conversation/main.js counterpart (sendToMainAgent/handleMainReplyMessage/handleCheckpoint/
 * armGiveupTimer/setClientIdle/maybeSurfaceNow).
 *
 * This replaces the old ask_questions/confirm_action-based protocol entirely — those never
 * round-trip through bridge.js anymore (see bridge.js's own comment: ask_user/request_confirmation
 * are folded into agent.js's mainAgentTurn/pendingItems voice queue now). Only two message shapes
 * arrive on /bridge unprompted: a wallet-type or unlock_phone request (bridge.js's request(), always
 * needs the real app open — handleWalletMessage below, UNCHANGED from before) and a proactive
 * main_reply/main_reply_error (a background task checking in on its own). Everything else is a
 * direct reply to a user_message this service itself sent, matched up by id.
 *
 * Anything wallet-related is deliberately NOT handled hands-free here — that always needs the real
 * app open (explicit product decision, not a technical limitation). If the app is in the
 * foreground when one arrives, it's forwarded live to BroBackgroundPlugin, which hands it to
 * app.js's existing sheet UI exactly as before. If the app isn't open, this speaks a short "open
 * the app" prompt, posts a notification, and caches the request (SharedPreferences, survives the
 * app being fully killed) so app.js can pick it back up the moment it opens — see
 * cachePendingRequest() / BroBackgroundPlugin#consumePendingRequest.
 */
class BroBackgroundService : Service() {

  companion object {
    private const val CHANNEL_ID = "bro_background"
    private const val NOTIF_ID = 1
    private const val NEEDS_ATTENTION_NOTIF_ID = 2
    const val PENDING_PREFS = "bro_background_pending"

    // Same literal as agent.js's exported NOT_FOR_ME — kept as a plain string constant rather
    // than fetched from the server, same tradeoff ui/conversation/main.js accepted (its own copy
    // is imported straight from agent.js since they're both Node; there's no equivalent shared
    // import across the Kotlin/JS boundary, so this just has to be kept in sync by hand).
    private const val NOT_FOR_ME = "NOT_FOR_ME"

    var instance: BroBackgroundService? = null
      private set

    /** Called once from WakeWordPlugin.start() (app launch) — starts this service as a
     *  session-long presence, exactly like the browser client's own bridge socket: it stays
     *  connected and armed the whole time the app has wake-word listening on, not just for the
     *  duration of one conversation. Idempotent (Android just re-delivers to the same running
     *  instance via onStartCommand if it's already up). */
    fun startIdleStatic(context: Context, token: String, apiBase: String) {
      val intent = Intent(context, BroBackgroundService::class.java)
      intent.putExtra("token", token)
      intent.putExtra("apiBase", apiBase)
      context.startForegroundService(intent)
    }
  }

  private lateinit var prefs: SharedPreferences
  // Fallback only now — the real voice is Fish Audio via server.js's /tts (see speak() below),
  // same as ui/conversation/main.js's own sayAndWait/speak. This on-device TextToSpeech engine
  // (the "robotic" voice) is what used to be the ONLY voice on Android — confirmed directly as a
  // real gap, by request: Fish Audio was simply never wired in here. Kept alive as the fallback
  // for when /tts itself fails (network blip, key missing server-side) — a robotic reply is still
  // better than dead silence, same "never leave the user hanging" reasoning speak()'s own
  // streamed/buffered fallback in the web client uses for a different kind of failure.
  private lateinit var tts: TextToSpeech
  private var ttsReady = false
  private var mediaPlayer: MediaPlayer? = null
  // protocols(HTTP_1_1) only — confirmed directly as a real bug: without this, a fresh /stt
  // WebSocket opened moments after other traffic to the same (ngrok-tunneled) host risked getting
  // coalesced onto OkHttp's pooled HTTP/2 connection, where a plain `Connection: Upgrade` websocket
  // handshake either hangs indefinitely or gets killed — reproduced live via logcat: the command
  // AudioRecord was constructed but its startRecording() (gated on the /stt socket's onOpen) never
  // ran, and the server never even saw the upgrade attempt, until the 30s client-side giveup timer
  // tore it down. /bridge never hit this because it opens once at launch, before anything else
  // negotiates h2 to that host, and then just stays alive — this is what fixes every later, fresh
  // /stt connection to match.
  private val client = OkHttpClient.Builder()
    .protocols(listOf(Protocol.HTTP_1_1))
    .pingInterval(20, TimeUnit.SECONDS)
    .build()
  private var bridgeWs: WebSocket? = null
  private var apiBase: String = ""
  private var token: String = ""
  // NOT initialized inline (`= Handler(mainLooper)`) — confirmed directly as a real crash, by
  // request: a Service's base Context isn't attached yet during its own field initializers/
  // constructor (those run before Android calls attachBaseContext()), so calling any inherited
  // Context method there — including getMainLooper() via ContextWrapper — throws a
  // NullPointerException immediately on construction. onCreate() is the first point that's
  // actually safe.
  private lateinit var handler: Handler
  private var shuttingDown = false

  // True whenever nothing is actively being listened for — wake-word detector owns the mic, bridge
  // socket is connected, server knows via client_idle that it's safe to interrupt unprompted.
  // False for the whole duration of an active conversation (from a wake trigger or a proactive
  // push through to the answer window finally closing). Starts true — the service always begins
  // idle (see onStartCommand/onCreate), same as the browser client arming wake-word listening the
  // instant it opens, before any conversation has happened.
  @Volatile private var isIdle = true

  // Direct counterparts of ui/conversation/main.js's own assistantSpeaking/pendingProactive —
  // both have to be clear before an unprompted push is allowed through: a checkpoint still
  // in-flight (inFlightCheckpointId != null) or the assistant still speaking both mean "don't cut
  // this off." Single slot — at most one deferred push waits at a time (checkpoints are already
  // serialized server-side, one open at a time).
  @Volatile private var assistantSpeaking = false
  private var pendingProactive: JSONObject? = null

  // --- Conversation state — direct counterpart of ui/conversation/main.js's own module-level
  // `history`. This service instance now lives for the whole app session (see startIdleStatic's
  // own comment), same lifetime as the browser client's own page/module — so, same as that
  // client, `history` just keeps growing across every conversation for as long as the session
  // lasts, never reset mid-session.
  private val history = JSONArray()

  // Keyed by the id this service itself generated for an outstanding user_message — mirrors
  // ui/conversation/main.js's pendingMainAgentCallbacks. Cleared in onDestroy so a socket drop
  // mid-request doesn't leak a callback forever (it just never fires, same as the request being
  // abandoned client-side would be).
  private val pendingMainAgentCallbacks = mutableMapOf<String, (JSONObject) -> Unit>()

  override fun onCreate() {
    super.onCreate()
    instance = this
    handler = Handler(mainLooper)
    prefs = getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE)
    createNotificationChannel()
    tts = TextToSpeech(this) { status -> ttsReady = status == TextToSpeech.SUCCESS }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val alreadyConnected = bridgeWs != null
    intent?.getStringExtra("token")?.let { token = it }
    intent?.getStringExtra("apiBase")?.let { apiBase = it }
    shuttingDown = false
    startForeground(NOTIF_ID, buildOngoingNotification(idleNotificationText()))
    if (!alreadyConnected) {
      // Listening starts right now, independent of the socket, and runs continuously for the
      // whole app session — no wake word, no proximity-gated session start/stop. Proximity's
      // only remaining job (see handleSttMessage) is filtering WHICH transcribed words count as
      // said to the assistant, not controlling whether the mic listens at all — see
      // startContinuousListening's own header for the full reasoning behind that split. No
      // longer starts WakeWordDetector — its ONNX pipeline would just burn battery for a trigger
      // nothing asks it for anymore; the class/models stay in the tree in case wake-word is ever
      // wanted back on top of this, but nothing calls .start() on it now.
      SharedMicInput.startIfNeeded()
      startContinuousListening()
      connectBridge() // Android can redeliver onStartCommand for an already-running instance (e.g. token/apiBase refresh) — don't open a second socket on top of a live one
    }
    return START_STICKY
  }

  override fun onDestroy() {
    shuttingDown = true
    bridgeWs?.close(1000, "service stopped")
    bridgeWs = null
    SharedMicInput.stopCapture()
    pendingMainAgentCallbacks.clear()
    WakeWordDetector.get(applicationContext).stop()
    if (::tts.isInitialized) tts.shutdown()
    try { mediaPlayer?.release() } catch (e: Exception) { /* already released */ }
    mediaPlayer = null
    if (instance === this) instance = null
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  /** Called from WakeWordPlugin.stop() — a real, final shutdown (app signed out, wake-word
   *  disarmed entirely), as opposed to just going idle between conversations. Unlike every other
   *  path in this class, this is the one place that's actually allowed to call stopSelf(). */
  fun shutdown() {
    stopSelf()
  }

  // --- Bridge websocket -------------------------------------------------------------------------

  private fun connectBridge() {
    val wsBase = apiBase.replaceFirst(Regex("^http"), "ws")
    val request = Request.Builder().url("$wsBase/bridge?token=$token").build()
    bridgeWs = client.newWebSocket(request, object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        // Only re-enter idle here if nothing's actively happening — a reconnect landing mid
        // conversation (a real, if rare, drop) shouldn't yank the mic away from a live listen.
        if (isIdle) enterIdle()
      }

      override fun onMessage(webSocket: WebSocket, text: String) = handleBridgeMessage(text)

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        // Mirrors app.js's own reconnect-on-close logic, just native. shuttingDown guards against
        // reconnecting after an intentional stop() from the plugin.
        if (!shuttingDown) handler.postDelayed({ if (!shuttingDown) connectBridge() }, 2000)
      }
    })
  }

  // --- Idle <-> active conversation state ---------------------------------------------------------
  // Direct counterpart of the browser client's own always-open bridge socket + wake-word-armed
  // idle state + its "client_idle" ping (see agent.js's clientIdle/maybeSurfaceNow) — this service
  // now lives exactly like that tab does: connected and idle by default, only ever actively
  // listening for the duration of one real conversation, and always returning to idle afterward
  // rather than shutting down.

  private fun idleNotificationText() = "Bro is listening…"

  /** Enter (or re-enter) idle — nothing is actively being processed right now (no checkpoint
   *  in-flight, assistant not speaking). Listening itself never stops (see
   *  startContinuousListening) — this is purely state/notification/server-side bookkeeping. The
   *  server knows via client_idle that it's safe to speak up unprompted the moment something
   *  needs the user — same gate agent.js's maybeSurfaceNow checks before ever sending a proactive
   *  push. Safe to call repeatedly — the server's clientIdle Set is idempotent. */
  private fun enterIdle() {
    isIdle = true
    bridgeWs?.send(JSONObject().put("type", "client_idle").toString())
    (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
      .notify(NOTIF_ID, buildOngoingNotification(idleNotificationText()))
  }

  /** Marks the service as busy (a checkpoint in flight, or about to speak) — called right before
   *  dispatching a checkpoint or handling a proactive push. Purely state/notification bookkeeping
   *  — see enterIdle's own comment on why there's no mic hand-off involved either way. */
  private fun enterActive() {
    isIdle = false
    (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
      .notify(NOTIF_ID, buildOngoingNotification("Bro is responding…"))
  }

  /** Called from WakeWordPlugin the instant the on-device detector fires — kept callable (even
   *  though nothing starts WakeWordDetector right now, see onStartCommand's own comment) as a
   *  one-line swap back to wake-word-as-a-trigger, or wake-word-alongside-proximity, if that's
   *  ever wanted. A genuine no-op today: listening is already continuous (startContinuousListening
   *  runs once at launch), so there's nothing left for a trigger to actually start. */
  fun enterActiveFromWake() {}

  private fun handleBridgeMessage(text: String) {
    val msg = try { JSONObject(text) } catch (e: Exception) { return }
    val type = msg.optString("type")

    if (type == "task_working") return // purely informational status ping; nothing to do natively

    if (!msg.has("id")) {
      // No id -> a proactive main_reply/main_reply_error (a background task checking in
      // unprompted — agent.js's maybeSurfaceNow, gated server-side on the client_idle ping
      // enterIdle() sends). Direct counterpart of ui/conversation/main.js's routeBridgeMessage:
      // defer it if the user is actively mid-turn or the assistant is still speaking ("we don't
      // want to cut them off"), single slot (pendingProactive), delivered later by
      // goIdleOrDeliverPending() at exactly the same priority point armNextTurn checks it —
      // otherwise handle it right now.
      if (type == "main_reply" || type == "main_reply_error") {
        if (inFlightCheckpointId != null || assistantSpeaking) {
          pendingProactive = msg
          android.util.Log.i("BroBackground", "deferring proactive push — ${if (inFlightCheckpointId != null) "checkpoint in flight" else "assistant speaking"} — holding until it ends")
        } else {
          enterActive()
          handleProactivePush(msg)
        }
      }
      return
    }

    val id = msg.getString("id")
    if (type == "main_reply" || type == "main_reply_error") {
      // A reply to a user_message THIS service sent — route to whichever handler is waiting on
      // this exact id (see dispatchCheckpoint; the callback itself already closes over the
      // checkpoint's own generation/text). A callback that's already gone (id not found) means
      // this reply arrived for a checkpoint that's since been superseded or the id was already
      // cancelled; safe to just drop.
      pendingMainAgentCallbacks.remove(id)?.invoke(msg)
      return
    }

    // Anything else with an id (wallet_pick_card, wallet_collect_identity, unlock_phone, etc.) is
    // an unprompted request from bridge.js's own request() — always needs the real app open.
    val payload = msg.optJSONObject("payload") ?: JSONObject()
    handleWalletMessage(id, type, payload)
  }

  // --- The conversation loop: always-on mic, proximity as an ingestion filter -------------------
  // Direct Kotlin counterpart of ui/conversation/main.js's sendToMainAgent/handleMainReplyMessage/
  // handleCheckpoint — but proximity plays a genuinely different role than the old wake word (or
  // the wake-word-shaped proximity trigger this replaced) ever did. It doesn't start or stop
  // anything: the mic and the one /stt connection run continuously for the whole app session (see
  // startContinuousListening), same as SharedMicInput itself. Proximity's only job is answering,
  // per word as it's transcribed: was this said close to the phone? Only near-spoken words ever
  // get appended to `transcript` at all — far speech (someone else talking nearby, background
  // noise) is dropped at the point of arrival, before it can become "text" in any sense the rest
  // of this pipeline sees. That's deliberate, confirmed directly as the right design after two
  // wrong ones: proximity is not a second, competing way to start/end a turn (a session-lifecycle
  // version of this tried that, and killing/reopening the mic on every FAR blip destroyed
  // whatever was mid-utterance — a pause is not "walked away," ILD is just weak without active
  // speech to read); it's a per-word filter, so background chatter simply never accumulates into
  // anything speech_final could ever turn into a checkpoint, and can't interfere with or delay a
  // real near utterance's own timing. speech_final is still a CANDIDATE checkpoint, not a hard
  // boundary — a later one superseding an in-flight one (cancel_user_message, same abort-in-
  // flight trick the web client uses) is exactly how a still-forming thought gets folded in
  // instead of cut off; handleCheckpointReply's own generation check makes sure a stale reply, if
  // one still arrives, is discarded rather than acted on.

  private var sttWs: WebSocket? = null
  // Only ever contains words transcribed while ProximityGate.isNearOrRecent was true — see
  // handleSttMessage. Never reset wholesale (no session boundary to reset at); trimmed back to
  // just its still-uncommitted suffix after each checkpoint resolves (finishTurn) so it doesn't
  // grow unbounded across a long-running app session.
  private val transcript = StringBuilder()
  // Offset into `transcript` already checkpointed or rejected — mirrors ui/conversation/main.js's
  // own consideredStart exactly: advances on either a real commit or a NOT_FOR_ME discard, so a
  // later, genuinely new thing said doesn't get resent still concatenated with old text.
  private var consideredStart = 0
  private var lastCheckpointedText = ""
  private var checkpointGen = 0
  private var inFlightCheckpointId: String? = null
  // While true, transcribed audio is still being sent to Deepgram (so the connection itself stays
  // warm) but never appended to `transcript` — used while the assistant is speaking, so it can't
  // hear/transcribe its own voice (TTS plays right next to the mic, which would otherwise read as
  // about as "near" as a real person gets).
  @Volatile private var ttsMuted = false

  /** Called once at service startup — opens the one /stt connection this whole app session uses
   *  and points SharedMicInput's already-running mic at it. Never reopened, never torn down
   *  (short of the connection itself failing) — there's no more per-turn session to open one for. */
  private fun startContinuousListening() {
    val wsBase = apiBase.replaceFirst(Regex("^http"), "ws")
    val sttUrl = "$wsBase/stt?token=$token&encoding=linear16&sample_rate=16000"
    sttWs = client.newWebSocket(Request.Builder().url(sttUrl).build(), object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        SharedMicInput.startCapture { samples -> if (!ttsMuted) webSocket.send(samples.toPcm16ByteString()) }
      }

      override fun onMessage(webSocket: WebSocket, text: String) = handleSttMessage(text)

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        android.util.Log.e("BroBackground", "stt connection failed — retrying in 2s", t)
        handler.postDelayed({ if (!shuttingDown) startContinuousListening() }, 2000)
      }
    })
  }

  private fun handleSttMessage(text: String) {
    val msg = try { JSONObject(text) } catch (e: Exception) { return }
    val alt = msg.optJSONObject("channel")?.optJSONArray("alternatives")?.optJSONObject(0) ?: return
    val piece = alt.optString("transcript")
    val isFinal = msg.optBoolean("is_final", false)
    val speechFinal = msg.optBoolean("speech_final", false)

    // The whole filter: only words transcribed while near (or near within the last
    // NEAR_GRACE_MS — see isNearOrRecent's own comment: this message is arriving now, but the
    // words it carries were spoken slightly earlier, and Deepgram's own finalization lag means
    // "near right now" is the wrong instant to check) ever become part of `transcript`, or even
    // get shown as a live interim. Far speech is dropped right here — not appended, not
    // displayed, not counted — so it can never become a checkpoint or delay a real one.
    if (!ProximityGate.isNearOrRecent) return

    if (isFinal && piece.isNotBlank()) {
      if (transcript.isNotEmpty()) transcript.append(" ")
      transcript.append(piece)
      pushTranscriptUi(active = true, text = transcript.substring(consideredStart))
    } else if (piece.isNotBlank()) {
      // Not committed to `transcript` yet — Deepgram may still revise this on the next partial.
      // Shown live but not persisted, same distinction ui/src/app.js's own dictation mode draws
      // between finalTranscript and latestInterim.
      val committed = transcript.substring(consideredStart)
      pushTranscriptUi(active = true, text = if (committed.isNotEmpty()) "$committed $piece" else piece)
    }

    if (speechFinal) {
      val candidateText = transcript.substring(consideredStart).trim()
      if (candidateText.isEmpty() || candidateText == lastCheckpointedText) return
      dispatchCheckpoint(candidateText)
    }
  }

  /** A candidate checkpoint — mirrors ui/conversation/main.js's handleCheckpoint exactly: fires
   *  immediately on speech_final without pausing the mic, so a still-forming thought (more speech
   *  arriving before this one's reply comes back) isn't cut off. If that happens, this checkpoint
   *  is superseded — the newer one below cancels it server-side and handleCheckpointReply's own
   *  generation check makes sure a stale reply, if one still arrives, is discarded rather than
   *  acted on. Always needs a directedness check now — there's no more explicit trigger (wake
   *  word, or a proximity session's own first utterance) to treat as unambiguous; every
   *  checkpoint is judged the same way an old answer-window turn always was. */
  private fun dispatchCheckpoint(candidateText: String) {
    lastCheckpointedText = candidateText
    checkpointGen++
    val myGen = checkpointGen

    inFlightCheckpointId?.let { staleId ->
      bridgeWs?.send(JSONObject().put("type", "cancel_user_message").put("id", staleId).toString())
      pendingMainAgentCallbacks.remove(staleId)
    }

    if (isIdle) enterActive()
    val id = UUID.randomUUID().toString()
    inFlightCheckpointId = id
    pendingMainAgentCallbacks[id] = { reply -> handleCheckpointReply(myGen, candidateText, reply) }
    val msg = JSONObject()
      .put("type", "user_message")
      .put("id", id)
      .put("text", candidateText)
      .put("history", history)
      .put("directednessCheckNeeded", true)
    bridgeWs?.send(msg.toString())
  }

  /** Handles a checkpoint's own reply. `myGen` is checked against the CURRENT checkpointGen — if
   *  a newer checkpoint has been dispatched since (more was said before this one's reply came
   *  back), this reply is moot and gets silently discarded, exactly like the web client's own
   *  "superseded — you kept talking" discard. */
  private fun handleCheckpointReply(myGen: Int, userText: String, msg: JSONObject) {
    if (myGen != checkpointGen) {
      android.util.Log.i("BroBackground", "checkpoint superseded — you kept talking, discarding this reply")
      return
    }
    inFlightCheckpointId = null

    if (msg.optString("type") == "main_reply_error") {
      val err = msg.optString("error", "something went wrong")
      consideredStart = transcript.length
      speak("Something went wrong: $err") { finishTurn() }
      return
    }

    val replyText = msg.optString("reply")
    if (replyText.trim() == NOT_FOR_ME) {
      // Not directed at the assistant — stay silent, discard just this segment (consideredStart
      // advances past it so a later, genuinely new thing said doesn't get sent still concatenated
      // with this rejected tangent), and just keep listening — nothing was ever paused for this.
      android.util.Log.i("BroBackground", "main agent judged this wasn't directed at it — staying silent, still listening")
      consideredStart = transcript.length
      pushTranscriptUi(active = true, text = "")
      finishTurn()
      return
    }

    consideredStart = transcript.length
    speak(replyText.ifBlank { "…" }) {
      history.put(JSONObject().put("role", "user").put("content", userText))
      history.put(JSONObject().put("role", "assistant").put("content", replyText))
      finishTurn()
    }
  }

  /** A background task's own question/result, arriving with nothing said to prompt it — direct
   *  counterpart of ui/conversation/main.js's own proactive-push handling inside
   *  handleMainReplyMessage. Not part of the checkpoint-generation/supersede scheme above (a
   *  proactive push isn't a reply to anything this service asked), so it skips straight to
   *  speaking. */
  private fun handleProactivePush(msg: JSONObject) {
    if (msg.optString("type") == "main_reply_error") {
      val err = msg.optString("error", "something went wrong")
      speak("Something went wrong: $err") { finishTurn() }
      return
    }
    val replyText = msg.optString("reply")
    if (replyText.trim() == NOT_FOR_ME) { finishTurn(); return } // shouldn't happen for a proactive push, but stay silent rather than guess
    speak(replyText.ifBlank { "…" }) {
      history.put(JSONObject().put("role", "assistant").put("content", replyText))
      finishTurn()
    }
  }

  /** Called once a checkpoint (or proactive push) is fully resolved — trims `transcript` back to
   *  just its still-uncommitted suffix (everything before consideredStart is never read again,
   *  no reason to keep it in memory for a session that never ends), then delivers a held
   *  proactive push or goes idle. Direct counterpart of ui/conversation/main.js's armNextTurn(),
   *  minus the "should listening continue" question — listening never stopped in the first
   *  place, so there's nothing left to re-arm. */
  private fun finishTurn() {
    if (consideredStart > 0) {
      transcript.delete(0, consideredStart)
      consideredStart = 0
    }
    goIdleOrDeliverPending()
  }

  /** Pushes the live transcript to app.js's live-transcript chip (see enterLiveTranscriptMode/
   *  exitLiveTranscriptMode there) — `active=false` just hides it. Silently a no-op if the app
   *  isn't foregrounded, same as every other forwardRaw event. */
  private fun pushTranscriptUi(active: Boolean, text: String) {
    BroBackgroundPlugin.forwardRaw("transcript", JSONObject().put("active", active).put("text", text).toString())
  }

  /** Called at every point the conversation would naturally wind down with nothing else pending —
   *  direct counterpart of ui/conversation/main.js's own priority order in armNextTurn(): a
   *  queued proactive push gets delivered before falling back to genuine idle. */
  private fun goIdleOrDeliverPending() {
    val next = pendingProactive
    if (next != null) {
      pendingProactive = null
      android.util.Log.i("BroBackground", "turn ended — delivering held proactive push")
      enterActive()
      handleProactivePush(next)
      return
    }
    pushTranscriptUi(active = false, text = "")
    enterIdle()
  }

  private fun sendReply(id: String, payload: JSONObject) {
    bridgeWs?.send(JSONObject().put("id", id).put("payload", payload).toString())
  }

  /** Called by BroBackgroundPlugin when JS resolves a wallet-type request it rendered itself. */
  fun replyFromPlugin(id: String, payloadJson: String) {
    val payload = try { JSONObject(payloadJson) } catch (e: Exception) { JSONObject() }
    sendReply(id, payload)
  }

  // --- Wallet handoff: always needs the real app — unchanged from before ------------------------

  private fun handleWalletMessage(id: String, type: String, payload: JSONObject) {
    val prompt = walletPrompt(type)
    speak(prompt)
    val delivered = BroBackgroundPlugin.forwardBridgeMessage(id, type, payload.toString())
    if (!delivered) {
      // No JS listener attached (app not open) — cache it so app.js's consumePendingRequest()
      // picks it back up the moment the app opens, and let the notification carry the rest.
      cachePendingRequest(id, type, payload)
      showNeedsAttentionNotification(prompt)
    }
  }

  private fun walletPrompt(type: String): String = when (type) {
    "wallet_pick_card", "wallet_collect_card" -> "I need you to pick a card from your wallet. Open the Bro app."
    "wallet_pick_login", "wallet_confirm_default_login", "wallet_collect_identity" -> "I need you to pick your login in the app. Open Bro."
    "unlock_phone" -> "I need you to unlock your phone in the Bro app."
    else -> "I need you in the Bro app for a second."
  }

  private fun cachePendingRequest(id: String, type: String, payload: JSONObject) {
    prefs.edit().putString("id", id).putString("type", type).putString("payload", payload.toString()).apply()
  }

  // --- Speak (TTS) + listen (SharedMicInput -> /stt) ----------------------------------------------

  private fun speak(text: String) = speak(text, onDone = null)

  /** `assistantSpeaking` is set for the true duration of playback (onStart -> onDone/onError), not
   *  just while this call is pending — direct counterpart of ui/conversation/main.js's own
   *  sayAndWait-scoped flag. Tracked on EVERY speak call, even the fire-and-forget one-off (the
   *  wallet-prompt path) — a proactive push landing mid-utterance there deserves the same "don't
   *  cut them off" treatment as any other. Real voice is Fish Audio (fetchAndPlayFishTts) —
   *  speakSystemTts below is only reached on a genuine /tts failure.
   *
   *  `ttsMuted` is set here, for the same duration, uniformly across every backend/fallback path
   *  below — set BEFORE dispatching so it's already true by the time any audio could possibly
   *  start playing, cleared only once onDone actually fires. Without this the continuous mic
   *  would transcribe the assistant's own voice right back at itself (TTS plays through the
   *  speaker, about as physically "near" the mic as a real person's voice ever gets). */
  private fun speak(text: String, onDone: (() -> Unit)?) {
    ttsMuted = true
    fetchAndPlayFishTts(text) {
      ttsMuted = false
      onDone?.invoke()
    }
  }

  /** POSTs to server.js's /tts (Fish Audio proxy) — same request shape, same token-gating, as
   *  ui/conversation/main.js's speakStreamed/speakBuffered. Downloads the full response to a cache
   *  file before playing rather than streaming into MediaPlayer as bytes arrive: MediaPlayer has
   *  no POST-body streaming source the way the web client's MediaSource/SourceBuffer trick does,
   *  and a local file is what MediaPlayer actually wants — this is the same tradeoff the web
   *  client's own speakBuffered fallback already accepts when MSE isn't available, not a corner
   *  cut invented here. Runs the network call on OkHttp's own callback thread; every touch of
   *  mutable state / MediaPlayer / assistantSpeaking is hopped back to `handler` (the main looper)
   *  first. */
  private fun fetchAndPlayFishTts(text: String, onDone: (() -> Unit)?) {
    val body = JSONObject().put("token", token).put("text", text).toString()
      .toRequestBody("application/json".toMediaType())
    val request = Request.Builder().url("$apiBase/tts").post(body).build()
    client.newCall(request).enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        android.util.Log.e("BroBackground", "/tts request failed — falling back to on-device voice", e)
        handler.post { speakSystemTts(text, onDone) }
      }

      override fun onResponse(call: Call, response: Response) {
        if (!response.isSuccessful) {
          response.close()
          android.util.Log.e("BroBackground", "/tts returned ${response.code} — falling back to on-device voice")
          handler.post { speakSystemTts(text, onDone) }
          return
        }
        try {
          val file = File(cacheDir, "tts-${UUID.randomUUID()}.mp3")
          response.body?.byteStream()?.use { input -> file.outputStream().use { output -> input.copyTo(output) } }
          handler.post { playFishTtsFile(file, text, onDone) }
        } catch (e: Exception) {
          android.util.Log.e("BroBackground", "/tts response couldn't be saved for playback — falling back to on-device voice", e)
          handler.post { speakSystemTts(text, onDone) }
        }
      }
    })
  }

  /** Must run on the main thread — MediaPlayer's callbacks land there, and `assistantSpeaking` is
   *  read/written from other main-thread code throughout this class. */
  private fun playFishTtsFile(file: File, text: String, onDone: (() -> Unit)?) {
    val player = MediaPlayer()
    mediaPlayer = player
    // Cleans up player/file state WITHOUT reporting done — used on an error path that's about to
    // hand off to speakSystemTts, which will call onDone itself once IT actually finishes. Calling
    // both would fire onDone twice for one utterance (double-advancing the turn-taking state
    // machine downstream — see handleReplyMessage/continueListening).
    fun cleanup() {
      if (mediaPlayer !== player) return // a newer utterance already replaced/cleaned this one up
      assistantSpeaking = false
      mediaPlayer = null
      try { player.release() } catch (e: Exception) { /* already released */ }
      file.delete()
    }
    fun finish() {
      cleanup()
      onDone?.invoke()
    }
    try {
      player.setAudioAttributes(
        AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
      )
      player.setDataSource(file.absolutePath)
      player.setOnPreparedListener { assistantSpeaking = true; it.start() }
      player.setOnCompletionListener { finish() }
      player.setOnErrorListener { _, what, extra ->
        android.util.Log.e("BroBackground", "MediaPlayer error (what=$what extra=$extra) — falling back to on-device voice for this utterance")
        cleanup()
        speakSystemTts(text, onDone) // this one utterance still deserves to be heard, even late
        true
      }
      player.prepareAsync()
    } catch (e: Exception) {
      android.util.Log.e("BroBackground", "MediaPlayer setup failed — falling back to on-device voice", e)
      cleanup()
      speakSystemTts(text, onDone)
    }
  }

  private fun speakSystemTts(text: String, onDone: (() -> Unit)?) {
    if (!ttsReady) { onDone?.invoke(); return }
    val utteranceId = UUID.randomUUID().toString()
    tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(id: String?) { if (id == utteranceId) assistantSpeaking = true }
      override fun onError(id: String?) { if (id == utteranceId) { assistantSpeaking = false; onDone?.invoke() } }
      override fun onDone(id: String?) { if (id == utteranceId) { assistantSpeaking = false; onDone?.invoke() } }
    })
    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId)
  }

  /** SharedMicInput hands out raw PCM16 samples as ShortArray (shared with WakeWordDetector's own
   *  consumption) — /stt wants little-endian PCM16 bytes over the wire, same layout AudioRecord's
   *  own ByteArray read used to produce directly. */
  private fun ShortArray.toPcm16ByteString(): okio.ByteString {
    val bytes = ByteArray(size * 2)
    var i = 0
    for (s in this) {
      bytes[i++] = (s.toInt() and 0xFF).toByte()
      bytes[i++] = ((s.toInt() shr 8) and 0xFF).toByte()
    }
    return bytes.toByteString()
  }

  // --- Notifications ------------------------------------------------------------------------------

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL_ID, "Bro background task", NotificationManager.IMPORTANCE_LOW)
      getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
  }

  private fun openAppPendingIntent(requestCode: Int): PendingIntent {
    val openIntent = packageManager.getLaunchIntentForPackage(packageName)
    return PendingIntent.getActivity(this, requestCode, openIntent, PendingIntent.FLAG_IMMUTABLE)
  }

  // TODO(you): swap ic_btn_speak_now for a real app icon once one exists — a system placeholder
  // for now so the foreground-service notification (mandatory while this runs) isn't blank.
  private fun buildOngoingNotification(text: String): Notification =
    NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle("Bro")
      .setContentText(text)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentIntent(openAppPendingIntent(0))
      .setOngoing(true)
      .build()

  private fun showNeedsAttentionNotification(text: String) {
    val notif = NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle("Bro needs you")
      .setContentText(text)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentIntent(openAppPendingIntent(1))
      .setAutoCancel(true)
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .build()
    (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(NEEDS_ATTENTION_NOTIF_ID, notif)
  }
}
