package com.akshat.bro

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.app.NotificationCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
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
 * arrive on /bridge unprompted: a wallet-type request (bridge.js's request() — almost all need the
 * real app open, see handleWalletMessage below; wallet_save_card is the one silent exception) and a proactive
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

    // 640ms of pre-roll (8 * 80ms chunks) — see prerollBuffer's own comment.
    private const val PREROLL_CHUNKS = 8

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
  private var ttsPlayer: ExoPlayer? = null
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

  // Two independent switches, both set from JS (BroBackground.setTextMode / setHandsOff), both
  // remembered in localStorage and re-asserted on launch:
  //
  //  textMode  — OUTPUT. When on (the default), speak() renders the reply as a chat message in the
  //              app instead of speaking it. Doesn't touch the mic.
  //  handsOff  — INPUT. When on, the mic is live: voice is transcribed and dispatched, and replies
  //              are spoken even with the app backgrounded (earbuds). When off (the default), the
  //              mic path is fully inert (handleSttMessage returns early, no real audio to
  //              Deepgram) and nothing is spoken while the app isn't foregrounded — for when it's
  //              mis-hearing someone else, or the phone's out of range. Typing still works either way.
  //
  // Either way, speak() ALWAYS mirrors the line to the app's transcript, and every dispatched
  // voice segment is mirrored as a 'userText' event — so the in-app chat log is the full history
  // (voice + typed), scrollable whenever text mode is on. JS re-asserts both on launch, so these
  // native defaults only govern the sliver of time before the web layer connects.
  @Volatile private var textMode = true
  @Volatile private var handsOff = false
  fun setTextMode(on: Boolean) {
    textMode = on
    remoteLog("textMode = $on")
  }
  fun setHandsOff(on: Boolean) {
    handsOff = on
    remoteLog("handsOff = $on")
  }

  // Direct counterparts of ui/conversation/main.js's own assistantSpeaking/pendingProactive —
  // both have to be clear before an unprompted push is allowed through: a checkpoint still
  // in-flight (inFlightCheckpointId != null) or the assistant still speaking both mean "don't cut
  // this off." Single slot — at most one deferred push waits at a time (checkpoints are already
  // serialized server-side, one open at a time).
  @Volatile private var assistantSpeaking = false
  private var pendingProactive: JSONObject? = null
  // Screenshot map {handle: "/shot/id"} for the reply about to be spoken — set right before the
  // speak() call in handleCheckpointReply/handleProactivePush, read and cleared inside speak()
  // when it mirrors the line to the chat transcript (agentText). Replies are serialized
  // (checkpointLocked), so there's never more than one pending.
  private var pendingReplyShots: JSONObject? = null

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
    registerNetworkLogging()
  }

  // Independent, OS-level signal for whether the network actually dropped — added specifically to
  // stop guessing. A TTS reply once appeared to finish streaming server-side but never resolved
  // client-side, and there was no way to tell whether the network itself was the cause or
  // something in the app's own HTTP/player stack was — this settles that question directly instead
  // of inferring it from the absence of other logs. `connectivityManager`/`networkCallback` held
  // as fields so onDestroy can unregister — leaking a registered callback past the service's own
  // lifetime would just be a slow, silent resource leak for no further diagnostic value.
  private var connectivityManager: ConnectivityManager? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null

  private fun registerNetworkLogging() {
    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    connectivityManager = cm
    val callback = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        remoteLog("network: onAvailable ($network)")
      }
      override fun onLost(network: Network) {
        remoteLog("network: onLost ($network) — this is the real OS-level 'network is gone' signal, not inferred")
      }
      override fun onUnavailable() {
        remoteLog("network: onUnavailable")
      }
      // Deliberately not logged on every call — capability changes (signal strength jitter etc.)
      // fire constantly under normal conditions and would flood diag.log for no diagnostic value.
      // Only the two flags actually relevant to "can this device do a sustained network read right
      // now" are logged, and only when the answer might explain a stall: bandwidth throttled to
      // near-zero, or the OS itself flagging the connection as validated/not.
      override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
        val validated = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        val notMetered = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        if (!validated) remoteLog("network: onCapabilitiesChanged — NOT validated ($network), notMetered=$notMetered")
      }
    }
    networkCallback = callback
    try {
      cm.registerDefaultNetworkCallback(callback)
    } catch (e: Exception) {
      remoteLog("network: failed to register connectivity callback", e)
    }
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
    try { ttsPlayer?.release() } catch (e: Exception) { /* already released */ }
    ttsPlayer = null
    networkCallback?.let { try { connectivityManager?.unregisterNetworkCallback(it) } catch (e: Exception) { /* already unregistered */ } }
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
    // bridgeWs?.send is a silent no-op if the socket happens to be null right now (reconnecting,
    // or torn down) — added while debugging a real live gap: a pending item once sat unspoken for
    // minutes with nothing anywhere to explain why, and "did enterIdle() even get called" vs "did
    // it get called but the send silently swallowed" used to be indistinguishable from outside
    // this function. Logging the actual send outcome, not just the call, closes that gap.
    val sent = bridgeWs?.send(JSONObject().put("type", "client_idle").toString()) ?: false
    remoteLog("enterIdle — client_idle ${if (sent) "sent" else "NOT sent (bridgeWs is null)"}")
    (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
      .notify(NOTIF_ID, buildOngoingNotification(idleNotificationText()))
  }

  /** Marks the service as busy (a checkpoint in flight, or about to speak) — called right before
   *  dispatching a checkpoint or handling a proactive push. Purely state/notification bookkeeping
   *  — see enterIdle's own comment on why there's no mic hand-off involved either way. */
  private fun enterActive() {
    isIdle = false
    remoteLog("enterActive")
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

    // Live browser-view — a thread's cloud browser opened/paused/resumed/closed. Forwarded
    // straight to JS to render (or update) an embedded stream card in the text transcript. Never
    // spoken. `text` is the whole message ({ taskId, state, liveUrl? }).
    if (type == "browser_view") { BroBackgroundPlugin.forwardRaw("browserView", text); return }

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
          remoteLog("deferring proactive push — ${if (inFlightCheckpointId != null) "checkpoint in flight" else "assistant speaking"} — holding until it ends")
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

  // --- The conversation loop: always-on mic, proximity as a send-time gate ----------------------
  // Direct Kotlin counterpart of ui/conversation/main.js's sendToMainAgent/handleMainReplyMessage/
  // handleCheckpoint — but proximity plays a genuinely different role than the old wake word (or
  // the wake-word-shaped proximity trigger this replaced) ever did. It doesn't start or stop
  // anything: the mic and the one /stt connection run continuously for the whole app session (see
  // startContinuousListening), same as SharedMicInput itself. Proximity's only job is deciding,
  // per audio chunk as it's captured, whether Deepgram gets to hear it at all: far chunks (someone
  // else talking nearby, background noise) are replaced with silence before they're ever sent —
  // see startContinuousListening's own comment. Nothing downstream (handleSttMessage,
  // dispatchCheckpoint) needs its own near/far check anymore, because whatever Deepgram transcribes
  // is near speech by construction. That's deliberate, confirmed directly as the right design after
  // two wrong ones: proximity is not a second, competing way to start/end a turn (a
  // session-lifecycle version of this tried that, and killing/reopening the mic on every FAR blip
  // destroyed whatever was mid-utterance — a pause is not "walked away," ILD is just weak without
  // active speech to read); and it's not a post-hoc filter on Deepgram's own output either (that
  // version had its own real bug — Deepgram's finalization lag can exceed the near-or-recent grace
  // window on its own, so a genuinely near utterance could still read as "far" by the time its
  // is_final/speech_final message actually arrived, and get silently dropped). Gating the audio
  // Deepgram receives, at capture time, is what actually avoids both problems at once. Every
  // is_final is still a CANDIDATE checkpoint, not a hard boundary — a later one superseding an
  // in-flight one (cancel_user_message, same abort-in-flight trick the web client uses) is exactly
  // how a still-forming thought gets folded in instead of cut off; handleCheckpointReply's own
  // generation check makes sure a stale reply, if one still arrives, is discarded rather than
  // acted on.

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
  // Direct counterpart of ui/conversation/main.js's turnEnding — see its own comment there for the
  // exact bug this prevents ("starts speaking twice"/"I spoke but it didn't catch it"), confirmed
  // to reproduce here too, live: once a checkpoint's reply is accepted and committed to being
  // spoken, no NEW checkpoint may dispatch until this one's whole turn (reply + TTS fetch +
  // playback) actually finishes — otherwise `consideredStart` advances past the just-answered text
  // the INSTANT the reply arrives (see handleCheckpointReply), and anything said before playback
  // even finishes becomes its own orphaned, context-free checkpoint instead of continuing the same
  // thought. Set true the moment a reply is accepted for speaking, cleared in finishTurn() once
  // that whole turn is actually done — is_final chunks arriving while locked still accumulate into
  // `transcript` as normal (see handleSttMessage), just without triggering a dispatch; finishTurn()
  // checks for and immediately dispatches whatever piled up during the hold.
  @Volatile private var checkpointLocked = false
  // Pre-roll for the send-time proximity gate (see startContinuousListening): ProximityGate.isNear
  // only flips true after its own ~480ms smoothing window, so gating real audio on it directly
  // means the first several hundred ms of every utterance — the actual sound of you starting to
  // talk — gets sent as silence and is gone forever by the time NEAR catches up. Confirmed
  // directly, live, by request: "doesn't get the first few words" is exactly this. Fix: keep
  // buffering real audio (not silence) while FAR too, capped to PREROLL_CHUNKS, and the moment the
  // gate opens, flush the buffer first so Deepgram gets the real lead-in it would otherwise have
  // missed. 8 chunks (READ_CHUNK_FRAMES=1280 frames = 80ms each, per SharedMicInput) = 640ms,
  // comfortably covering the 480ms smoothing window plus a little slop for the threshold crossing
  // itself.
  private val prerollBuffer = ArrayDeque<okio.ByteString>()
  private var wasSendingRealAudio = false

  /** Called once at service startup — opens the one /stt connection this whole app session uses
   *  and points SharedMicInput's already-running mic at it. Never reopened, never torn down
   *  (short of the connection itself failing) — there's no more per-turn session to open one for. */
  private fun startContinuousListening() {
    val wsBase = apiBase.replaceFirst(Regex("^http"), "ws")
    val sttUrl = "$wsBase/stt?token=$token&encoding=linear16&sample_rate=16000"
    sttWs = client.newWebSocket(Request.Builder().url(sttUrl).build(), object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        // ALWAYS send something, every chunk — the /stt connection itself is never selectively
        // fed. Two independent reasons real audio gets swapped for silence instead of skipping
        // the send outright, both confirmed directly rather than guessed:
        //  1. ttsMuted: skipping the send entirely during TTS playback meant literally zero bytes
        //     reached Deepgram for the whole reply's download+playback (11s+ for a long one),
        //     which blew past Deepgram's own ~10-12s no-data timeout — Deepgram closed the
        //     session (code 1011), server.js's dgWs.on("close") then tore down THIS socket in
        //     response, and what Android saw was an unrelated-looking ping-timeout/broken-pipe
        //     20-40s later, nothing to do with WiFi.
        //  2. Proximity is now the SEND-time gate, not a post-hoc filter on what Deepgram already
        //     transcribed. That post-hoc version (checking isNearOrRecent in handleSttMessage,
        //     against the near/far state AT THE MOMENT a message arrives) had its own real,
        //     confirmed bug: Deepgram's finalization lag can exceed NEAR_GRACE_MS on its own
        //     (observed live: 1854ms lag vs. a 1000ms grace window), so a genuinely near, fully
        //     is_final+speech_final utterance could still read as "far" by the time its message
        //     arrived and get silently dropped. Gating what Deepgram ever RECEIVES instead removes
        //     the race entirely — whatever Deepgram transcribes is near speech by construction,
        //     nothing left to second-guess downstream.
        // Either way real audio would just transcribe the assistant's own voice (ttsMuted) or
        // someone else's nearby chatter (far) back into the pipeline, so silence (an all-zero
        // buffer, same sample count) substitutes for it rather than real mic input.
        SharedMicInput.startCapture { samples ->
          val sendReal = !ttsMuted && handsOff && ProximityGate.isNearOrRecent
          if (sendReal) {
            if (!wasSendingRealAudio) {
              // Gate just opened — flush the real audio buffered during the ramp-up before NEAR
              // caught up, so the actual lead-in words aren't lost to detection lag. See
              // prerollBuffer's own comment.
              prerollBuffer.forEach { webSocket.send(it) }
              prerollBuffer.clear()
            }
            webSocket.send(samples.toPcm16ByteString())
          } else {
            // Keep buffering real audio (not silence) while far/muted so a near transition can
            // recover it — but never buffer the assistant's own TTS audio, that's not a lead-in
            // worth recovering, just noise to flush.
            if (!ttsMuted) {
              prerollBuffer.addLast(samples.toPcm16ByteString())
              while (prerollBuffer.size > PREROLL_CHUNKS) prerollBuffer.removeFirst()
            } else {
              prerollBuffer.clear()
            }
            webSocket.send(silencePcm16(samples.size))
          }
          wasSendingRealAudio = sendReal
        }
      }

      override fun onMessage(webSocket: WebSocket, text: String) = handleSttMessage(text)

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        remoteLog("stt connection failed — retrying in 2s", t)
        handler.postDelayed({ if (!shuttingDown) startContinuousListening() }, 2000)
      }
    })
  }

  /** Native-side counterpart of ui/src/app.js's own remoteLog — POSTs to server.js's /log so
   *  BroBackgroundService's events land in diag.log too, not just logcat (which needs the phone
   *  physically plugged into a dev machine to read at all). Always logs to logcat as well
   *  (unconditionally, so nothing regresses for on-device debugging); the POST is fire-and-forget
   *  and never throws, same as its JS counterpart — a dead/not-yet-open connection here should
   *  never crash the thing it's trying to describe. */
  // Not private — TtsHttpDataSource (a separate class, see that file) calls this directly via
  // BroBackgroundService.instance, so its own network-read logging lands in the same diag.log
  // timeline as everything else, not a second, disconnected log stream.
  fun remoteLog(message: String, t: Throwable? = null) {
    if (t != null) android.util.Log.e("BroBackground", message, t) else android.util.Log.i("BroBackground", message)
    if (apiBase.isBlank()) return
    val full = if (t != null) "$message — ${t}" else message
    val body = JSONObject().put("message", "[native] $full").toString()
      .toRequestBody("application/json".toMediaType())
    client.newCall(Request.Builder().url("$apiBase/log").post(body).build()).enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {}
      override fun onResponse(call: Call, response: Response) = response.close()
    })
  }

  private fun handleSttMessage(text: String) {
    if (!handsOff) return // hands-off is disabled — the mic path is inert (see handsOff)
    val msg = try { JSONObject(text) } catch (e: Exception) { return }
    val alt = msg.optJSONObject("channel")?.optJSONArray("alternatives")?.optJSONObject(0) ?: return
    val piece = alt.optString("transcript")
    val isFinal = msg.optBoolean("is_final", false)
    val speechFinal = msg.optBoolean("speech_final", false)
    // Every message Deepgram sends back — this is the one thing that was previously invisible
    // without a phone plugged into adb: whether Deepgram is saying anything at all right now, vs.
    // this device just not hearing/sending audio in the first place. `near` here just reflects
    // current state for diagnostics; it's no longer read to decide anything below — see
    // startContinuousListening's own comment for why the gate moved to send-time.
    if (piece.isNotBlank()) {
      remoteLog("[stt] is_final=$isFinal speech_final=$speechFinal near=${ProximityGate.isNearOrRecent} piece=\"$piece\"")
    }

    // No near/far filter here anymore. Far speech never reaches Deepgram as real audio in the
    // first place (see startContinuousListening) — it gets silence instead — so anything Deepgram
    // actually transcribes is near speech by construction. Whatever arrives here is trusted as-is,
    // same as it always would've been for a client with no proximity concept at all.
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

    // The instant ANY new speech arrives — interim or final — while a checkpoint is still just
    // awaiting its reply, kill it right there. This replaced an earlier debounce (wait ~500ms of
    // quiet before ever dispatching) that turned out to solve the wrong half of the problem:
    // confirmed directly, live, that a continuation's OWN is_final can take several seconds to
    // lock in (Deepgram itself, not anything tunable here), which is often well past the ~1-2.5s
    // an LLM call actually takes — so by the time a debounced dispatch would even fire a
    // superseding checkpoint, the prior one had usually already gotten its reply back and locked
    // into speaking (checkpointLocked — a state nothing can supersede, only cancelInFlightCheckpoint
    // reaches while a reply is still pending). Cancelling on interim closes that gap: it doesn't
    // wait for Deepgram to fully commit the new text, just for ANY sign you kept talking, so a
    // premature checkpoint gets killed while it's still just awaiting a reply, long before it can
    // ever lock. See cancelInFlightCheckpoint's own comment for the exact bug this fixes.
    if (piece.isNotBlank()) {
      cancelInFlightCheckpoint()
    }

    // Same fix ui/conversation/main.js's handleSttMessage already got (see 88dee16): speech_final
    // alone isn't reliable enough to gate on — confirmed directly here too, live, via diag.log (a
    // fully-transcribed "Hello? How is life?" sat at active:true for a minute with no speech_final
    // ever firing). Trigger on every is_final instead — far more frequent (every locked-in chunk,
    // not just a real endpointing-detected pause), but the eager cancellation above is what
    // actually keeps a still-forming thought from forking into two replies: a premature checkpoint
    // gets killed the moment more speech arrives, whether or not its own reply has come back yet,
    // so it can never reach checkpointLocked and start speaking. speechFinal is still read above
    // (kept in case it's ever useful again) but no longer gates anything.
    if (isFinal) {
      val candidateText = transcript.substring(consideredStart).trim()
      if (candidateText.isEmpty() || candidateText == lastCheckpointedText) return
      // Mirror what it heard into the app's transcript (typed sends add their own "me" bubble in
      // app.js — voice ones come from here). Best-effort; dropped if the app isn't foregrounded.
      BroBackgroundPlugin.forwardRaw("userText", JSONObject().put("text", candidateText).toString())
      dispatchCheckpoint(candidateText)
    }
  }

  /** A candidate checkpoint — mirrors ui/conversation/main.js's handleCheckpoint exactly: fires
   *  immediately on is_final without pausing the mic, so a still-forming thought (more speech
   *  arriving before this one's reply comes back) isn't cut off. If that happens, this checkpoint
   *  is superseded — the newer one below cancels it server-side and handleCheckpointReply's own
   *  generation check makes sure a stale reply, if one still arrives, is discarded rather than
   *  acted on. No directedness check — proximity IS the explicit trigger now, same role a wake
   *  word plays for the web client (see server.js/ui/conversation's own directednessCheckNeeded:
   *  true only for an ambiguous answer-window follow-up with no fresh wake word; the wake word
   *  itself needs no check). Far speech never reaches Deepgram as real audio in the first place
   *  (see startContinuousListening), so anything that becomes a candidate here was deliberately
   *  spoken close to the device — exactly as unambiguous as saying a wake word. Confirmed directly
   *  as a real regression, by request: with the check still on, a mid-thought is_final fragment
   *  (more likely to read as ambiguous in isolation than a complete sentence) could get silently
   *  judged NOT_FOR_ME and discarded — no reply at all — and the next fragment would then dispatch
   *  as its own checkpoint with no memory of the first, reading as a brand new, context-free
   *  reply instead of a continuation. */
  /** Cancels whatever checkpoint is currently awaiting its reply — bumps checkpointGen so a stale
   *  reply, if one still arrives anyway, is discarded by handleCheckpointReply's own generation
   *  check, tells the server to stop working on it (cancel_user_message), and drops its callback.
   *  A no-op once checkpointLocked (a reply already came back and is being spoken — a completely
   *  different state, nothing left here to cancel; see checkpointLocked's own comment) or if
   *  nothing is in flight at all. Called from two places: at the top of dispatchCheckpoint (a new
   *  checkpoint always supersedes whatever came before it — unchanged from before) AND directly
   *  from handleSttMessage the INSTANT any new speech arrives, even a not-yet-final interim — see
   *  that call site's own comment for why waiting for a full new dispatch to trigger this was
   *  measured live as too late in practice. */
  private fun cancelInFlightCheckpoint() {
    if (checkpointLocked) return
    val staleId = inFlightCheckpointId ?: return
    checkpointGen++
    bridgeWs?.send(JSONObject().put("type", "cancel_user_message").put("id", staleId).toString())
    pendingMainAgentCallbacks.remove(staleId)
    inFlightCheckpointId = null
  }

  private fun dispatchCheckpoint(candidateText: String) {
    if (checkpointLocked) return // a reply is already committed and being spoken — see checkpointLocked's own comment
    // Dedup lives HERE, not just at each call site, specifically to catch a stale attempt that
    // somehow still fires after unlock+finishTurn's own leftover-flush already dispatched the
    // identical text — without this check that's a real double-dispatch of the exact same text,
    // confirmed as a genuine race at some point in this whole scheme's evolution, not hypothetical.
    if (candidateText.isEmpty() || candidateText == lastCheckpointedText) return
    remoteLog("checkpoint dispatched: \"$candidateText\"")
    lastCheckpointedText = candidateText
    cancelInFlightCheckpoint() // supersede whatever's still awaiting a reply, if anything — usually already gone, see handleSttMessage's own eager cancellation
    checkpointGen++
    val myGen = checkpointGen

    if (isIdle) enterActive()
    val id = UUID.randomUUID().toString()
    inFlightCheckpointId = id
    pendingMainAgentCallbacks[id] = { reply -> handleCheckpointReply(myGen, candidateText, reply) }
    val msg = JSONObject()
      .put("type", "user_message")
      .put("id", id)
      .put("text", candidateText)
      .put("history", history)
      .put("directednessCheckNeeded", false)
    bridgeWs?.send(msg.toString())
  }

  /** Handles a checkpoint's own reply. `myGen` is checked against the CURRENT checkpointGen — if
   *  a newer checkpoint has been dispatched since (more was said before this one's reply came
   *  back), this reply is moot and gets silently discarded, exactly like the web client's own
   *  "superseded — you kept talking" discard. */
  private fun handleCheckpointReply(myGen: Int, userText: String, msg: JSONObject) {
    if (myGen != checkpointGen) {
      remoteLog("checkpoint superseded — you kept talking, discarding this reply")
      return
    }
    inFlightCheckpointId = null

    if (msg.optString("type") == "main_reply_error") {
      val err = msg.optString("error", "something went wrong")
      consideredStart = transcript.length
      checkpointLocked = true // committing to speak this — see checkpointLocked's own comment
      speak("Something went wrong: $err") { finishTurn() }
      return
    }

    val replyText = msg.optString("reply")
    if (replyText.trim() == NOT_FOR_ME) {
      // Not directed at the assistant — stay silent, discard just this segment (consideredStart
      // advances past it so a later, genuinely new thing said doesn't get sent still concatenated
      // with this rejected tangent), and just keep listening — nothing was ever paused for this.
      // No lock here: nothing is being spoken, so nothing needs to hold off new checkpoints.
      remoteLog("main agent judged this wasn't directed at it — staying silent, still listening")
      consideredStart = transcript.length
      pushTranscriptUi(active = true, text = "")
      finishTurn()
      return
    }

    consideredStart = transcript.length
    // A genuinely EMPTY reply is a deliberate "nothing to say" from the main agent, not a broken
    // response — see agent.js's own pending-item handling. Confirmed directly as a real bug, by
    // request: `.ifBlank { "…" }` below used to still get spoken through speak() regardless,
    // producing an audible blip for what was supposed to be true silence.
    if (replyText.isBlank()) {
      history.put(JSONObject().put("role", "user").put("content", userText))
      finishTurn()
      return
    }
    checkpointLocked = true // committing to speak this — see checkpointLocked's own comment
    pendingReplyShots = msg.optJSONObject("shots")
    speak(replyText) {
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
      checkpointLocked = true // committing to speak this — see checkpointLocked's own comment
      speak("Something went wrong: $err") { finishTurn() }
      return
    }
    val replyText = msg.optString("reply")
    if (replyText.trim() == NOT_FOR_ME) { finishTurn(); return } // shouldn't happen for a proactive push, but stay silent rather than guess
    // Same deliberate-silence handling as handleCheckpointReply above — an empty reply here should
    // now be rare in practice (maybeSurfaceNow only ever fires this with a real pending item, which
    // always produces a real nudge — see agent.js's buildProactiveNudge), but still correct to
    // handle rather than speak a literal "…" for it.
    if (replyText.isBlank()) { finishTurn(); return }
    checkpointLocked = true // committing to speak this — see checkpointLocked's own comment
    pendingReplyShots = msg.optJSONObject("shots")
    speak(replyText) {
      history.put(JSONObject().put("role", "assistant").put("content", replyText))
      finishTurn()
    }
  }

  /** Called once a checkpoint (or proactive push) is fully resolved — trims `transcript` back to
   *  just its still-uncommitted suffix (everything before consideredStart is never read again,
   *  no reason to keep it in memory for a session that never ends), then delivers a held
   *  proactive push or goes idle. Direct counterpart of ui/conversation/main.js's armNextTurn(),
   *  minus the "should listening continue" question — listening never stopped in the first
   *  place, so there's nothing left to re-arm.
   *
   *  Also where checkpointLocked releases. Whatever was said (and kept accumulating in
   *  `transcript`, just without triggering a dispatch — see checkpointLocked's own comment) while
   *  this reply was being spoken is DISCARDED here, deliberately, by request — a first version
   *  auto-fired it as an immediate fresh checkpoint the instant the lock released, which read as
   *  "cut off mid-reply, then randomly gets answered anyway" rather than a real continuation: this
   *  window is genuinely rare (you'd have to keep talking through the reply's own LLM-call-to-
   *  audio-done delay) and whatever lands in it is closer to stray backchannel than a real new
   *  thought. Simplest correct behavior for a rare case: whatever was already committed to as the
   *  reply stands as the whole turn, full stop — anything said during it is dropped, and you'd
   *  need to speak again, fresh, once this turn actually ends for it to count as a real checkpoint. */
  private fun finishTurn() {
    transcript.setLength(0)
    consideredStart = 0
    checkpointLocked = false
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
      remoteLog("turn ended — delivering held proactive push")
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

  /** JS chat-bar entry point — a typed message is really just another way of producing a
   *  candidateText for dispatchCheckpoint, same as a finalized speech_final segment from
   *  handleSttMessage. The reply goes back the same way any turn's does: SPOKEN via
   *  handleCheckpointReply in voice mode, or forwarded to JS as an 'agentText' event in text mode
   *  (see speak() / textMode). dispatchCheckpoint's own dedup/supersede/checkpointLocked handling applies
   *  identically, so e.g. a typed message sent while the assistant is already speaking is dropped
   *  the same way an interrupting voice utterance would be right now — not a special case.
   *
   *  Posted onto `handler` (this service's own main-looper handler, already used for TTS
   *  scheduling) rather than run directly on whatever thread the Capacitor plugin call arrives on
   *  — dispatchCheckpoint's mutable state (checkpointGen, checkpointLocked, history, ...) has no
   *  locking of its own, and handleSttMessage's own calls into it aren't hopped to any particular
   *  thread either (OkHttp's per-socket callback thread). Two real utterances landing in the exact
   *  same instant (one typed, one spoken) is a narrow, accepted edge case, not something this fixes
   *  outright — this just avoids ADDING a second, uncoordinated caller thread on top of that. */
  fun sendUserMessageFromJs(text: String) {
    handler.post { dispatchCheckpoint(text) }
  }

  /** Chat-bar "still typing" ping — see BroBackgroundPlugin.typing's own comment for why this
   *  exists (agent.js's checkStuckItems / markUserActivity). A raw one-way activity signal, not a
   *  real message — no dispatchCheckpoint, no history, no reply expected, so unlike
   *  sendUserMessageFromJs this doesn't need to be posted onto `handler`: there's no mutable
   *  checkpoint state here to race. bridgeWs?.send is a silent no-op if the socket isn't connected
   *  right now, same as enterIdle's own send — nothing worth surfacing an error for either way. */
  fun sendTypingFromJs() {
    bridgeWs?.send(JSONObject().put("type", "typing").toString())
  }

  /** Stop button on a browser-view card — ends that thread server-side (agent.js's killThread) so
   *  a test run stops burning browser/model spend. One-way; the "closed" browser_view that comes
   *  back is what updates the card. Silent no-op if the socket isn't up. */
  fun stopThreadFromJs(taskId: String) {
    bridgeWs?.send(JSONObject().put("type", "stop_thread").put("taskId", taskId).toString())
  }

  // --- Wallet handoff: always needs the real app — unchanged from before ------------------------

  private fun handleWalletMessage(id: String, type: String, payload: JSONObject) {
    // wallet_save_card is the one wallet_* message that's genuinely silent — CardVaultPlugin's
    // addCard needs no biometric/UI at all (see its own header), it's just persisting a card that
    // already, definitely worked a moment ago. Speaking a prompt or surfacing a "needs your
    // attention" notification for it would be pure noise: there's nothing to attend to, and if
    // delivery fails (WebView not alive right now) the real transaction already succeeded either
    // way — worst case is just not remembering this card for next time, not a lost purchase. Best
    // effort only, no cache-and-notify fallback.
    if (type == "wallet_save_card") {
      BroBackgroundPlugin.forwardBridgeMessage(id, type, payload.toString())
      return
    }
    // No longer speaks unconditionally — confirmed directly as a real, live bug, by request:
    // this fired on every wallet message regardless of whether the app was even open, so when it
    // was (the normal case — same conversation the main agent's own reply just came from), the
    // user heard TWO separate voice lines land within milliseconds of each other: the main
    // agent's own spoken reply (server-side, via mainAgentTurn -> /tts) and this hardcoded prompt
    // (also via /tts, see speak()'s own comment — NOT just the on-device fallback voice), talking
    // over each other. The main agent already says something natural about it in the same turn it
    // releases a wallet request (see unlock_wallet's own description in agent.js) — this had
    // nothing left to add in that case, it was pure duplication. Only genuinely useful when the
    // app ISN'T open to receive the delivered message at all, which is exactly what `delivered`
    // already distinguishes — so `speak` moved into that branch, alongside the notification it already needed there.
    val prompt = walletPrompt(type)
    val delivered = BroBackgroundPlugin.forwardBridgeMessage(id, type, payload.toString())
    if (!delivered) {
      // No JS listener attached (app not open) — cache it so app.js's consumePendingRequest()
      // picks it back up the moment the app opens, and let the notification (+ this fallback
      // voice line, since there's no conversational reply to have already covered it) carry the
      // rest.
      cachePendingRequest(id, type, payload)
      speak(prompt)
      showNeedsAttentionNotification(prompt)
    }
  }

  private fun walletPrompt(type: String): String = when (type) {
    // wallet_pick_card also covers what used to be a separate unlock_phone step — biometric
    // decrypt now happens as part of the same on-device tap (see CardVaultPlugin.kt), not a
    // second round trip, so there's nothing left for unlock_phone to prompt about.
    "wallet_pick_card", "wallet_collect_card" -> "I need you to pick a card from your wallet. Open the Bro app."
    "wallet_pick_login", "wallet_confirm_default_login", "wallet_collect_identity" -> "I need you to pick your login in the app. Open Bro."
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
    // Always mirror the line to the app's transcript (rendered as chat in text mode, kept for
    // scrollback otherwise). Fire-and-forget — a no-op if the WebView isn't there to receive it.
    // pendingReplyShots (if the reply carried [shot:...] tokens) rides along so the transcript can
    // render them inline; read-and-clear so it never leaks onto an unrelated later speak().
    val agentText = JSONObject().put("text", text)
    pendingReplyShots?.let { agentText.put("shots", it) }
    pendingReplyShots = null
    BroBackgroundPlugin.forwardRaw("agentText", agentText.toString())

    // `foregrounded` = the Activity is actually VISIBLE (between onStart/onStop), not just "process
    // alive" — pressing Home flips it false even though the plugin instance is still around.
    // Text mode suppresses speech ONLY while foregrounded (you're looking at a bubble you can
    // read); backgrounded, text is useless so it speaks. Second clause is the hands-off gate:
    // hands-off off + not foregrounded = stay fully silent (mis-hearing, or out of range).
    val foregrounded = BroBackgroundPlugin.isForegrounded()
    val shouldSpeak = (!textMode || !foregrounded) && (handsOff || foregrounded)
    if (!shouldSpeak) {
      onDone?.invoke()
      return
    }
    ttsMuted = true
    fetchAndPlayFishTts(text) {
      ttsMuted = false
      onDone?.invoke()
    }
  }

  /** POSTs to server.js's /tts (Fish Audio proxy) and plays the reply as bytes ARRIVE, same
   *  streaming-start behavior as the web client's MediaSource/SourceBuffer path — the old
   *  download-the-whole-response-to-a-file-first approach meant several SECONDS of dead air before
   *  a long reply started playing (11-14s observed live for some replies). That's long enough to
   *  read as "didn't hear me," and confirmed directly as a real contributor to the
   *  double-reply/lost-context bug (see dispatchCheckpoint's own comment): plenty of time to keep
   *  talking before any audio proved the first thing was even being answered.
   *
   *  A first attempt at fixing this fed MediaPlayer from a pipe, written to as OkHttp bytes
   *  arrived — reverted after it deadlocked live: MediaPlayer's setDataSource can block reading
   *  ahead to probe the format, and on a pipe with nothing written yet (the network call hadn't
   *  even started), that read waits forever. MediaPlayer just has no real equivalent of
   *  MediaSource/SourceBuffer. ExoPlayer (Media3) does: it's built to progressively play an HTTP
   *  response without knowing its length or reading it all first. TtsHttpDataSource (see that
   *  file) is what bridges the gap Media3 itself doesn't cover — it has no first-class "POST with
   *  a JSON body" concept, so that custom DataSource just always performs the fixed `request`
   *  built below regardless of whatever DataSpec/URI Media3 hands it.
   *
   *  Everything below is forced onto `handler` (the main looper) via the wrapping post{} —
   *  confirmed directly as a real crash, by request: unlike the old MediaPlayer, ExoPlayer
   *  strictly enforces single-thread access and throws IllegalStateException the instant it's
   *  touched from any other thread. speak()'s caller chain isn't reliably on the main thread
   *  already (bridgeWs's own WebSocketListener callbacks run on OkHttp's dispatcher), so rather
   *  than audit and fix every call site, this one function guarantees its own correct thread. */
  @UnstableApi
  private fun fetchAndPlayFishTts(text: String, onDone: (() -> Unit)?) { handler.post {
    val utteranceStartedAtMs = System.currentTimeMillis()
    remoteLog("fetchAndPlayFishTts: starting playback attempt for ${text.length} chars")
    val player = ExoPlayer.Builder(this).build()
    ttsPlayer = player
    // Cleans up player state WITHOUT reporting done — used on an error path that's about to hand
    // off to speakSystemTts, which will call onDone itself once IT actually finishes. Calling both
    // would fire onDone twice for one utterance (double-advancing the turn-taking state machine
    // downstream — see handleReplyMessage/continueListening).
    fun cleanup() {
      if (ttsPlayer !== player) return // a newer utterance already replaced/cleaned this one up
      assistantSpeaking = false
      ttsPlayer = null
      try { player.release() } catch (e: Exception) { /* already released */ }
    }
    fun finish() {
      remoteLog("fetchAndPlayFishTts: finish() — ${System.currentTimeMillis() - utteranceStartedAtMs}ms since playback attempt started")
      cleanup()
      onDone?.invoke()
    }
    fun fallBackToSystemTts() {
      remoteLog("fetchAndPlayFishTts: falling back to system TTS — ${System.currentTimeMillis() - utteranceStartedAtMs}ms since playback attempt started")
      cleanup()
      speakSystemTts(text, onDone) // this one utterance still deserves to be heard, even late
    }
    try {
      player.setAudioAttributes(
        AudioAttributes.Builder().setUsage(C.USAGE_ASSISTANT).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(),
        /* handleAudioFocus= */ false, // matches the old MediaPlayer path, which never requested focus either
      )
      // Every state logged, not just ENDED — added while chasing a real, confirmed-live gap: a
      // reply the server confirmed it fully streamed apparently never reached STATE_ENDED on this
      // device, and there was previously zero visibility into what state it WAS actually in
      // (still buffering? stuck ready-but-not-playing? never got past idle?) — this closes that.
      fun stateName(state: Int) = when (state) {
        Player.STATE_IDLE -> "IDLE"
        Player.STATE_BUFFERING -> "BUFFERING"
        Player.STATE_READY -> "READY"
        Player.STATE_ENDED -> "ENDED"
        else -> "UNKNOWN($state)"
      }
      player.addListener(object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
          remoteLog("ExoPlayer onIsPlayingChanged($isPlaying)")
          if (isPlaying) assistantSpeaking = true
        }
        override fun onPlaybackStateChanged(state: Int) {
          remoteLog("ExoPlayer onPlaybackStateChanged(${stateName(state)})")
          if (state == Player.STATE_ENDED) finish()
        }
        override fun onPlayerError(error: PlaybackException) {
          remoteLog("ExoPlayer error (${error.errorCodeName}) — falling back to on-device voice for this utterance", error)
          fallBackToSystemTts()
        }
      })
      val body = JSONObject().put("token", token).put("text", text).toString()
        .toRequestBody("application/json".toMediaType())
      // Built once, up front, and captured by name — TtsDataSourceFactory calls this again for
      // every createDataSource(), each time producing a fresh, unconsumed Request (an OkHttp
      // Request/RequestBody is one-shot; replaying the SAME instance across a retry would reuse an
      // already-drained body).
      fun buildRequest() = Request.Builder().url("$apiBase/tts").post(body).build()
      val dataSourceFactory = TtsDataSourceFactory(client, ::buildRequest)
      val mediaItem = MediaItem.Builder().setUri(Uri.parse("$apiBase/tts")).setMimeType(MimeTypes.AUDIO_MPEG).build()
      val mediaSource = ProgressiveMediaSource.Factory(dataSourceFactory).createMediaSource(mediaItem)
      player.setMediaSource(mediaSource)
      player.prepare()
      player.playWhenReady = true // starts as soon as enough of the stream has buffered, not once it's all downloaded
    } catch (e: Exception) {
      remoteLog("ExoPlayer setup failed — falling back to on-device voice", e)
      fallBackToSystemTts()
    }
  } }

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

  /** An all-zero PCM16 buffer of the same byte length a real chunk of `sampleCount` samples would
   *  be — sent to Deepgram in place of real audio while ttsMuted, purely to keep bytes flowing so
   *  Deepgram's own no-data timeout never trips (see startContinuousListening's own comment). A
   *  silent sample is just 0, so this skips toPcm16ByteString's per-sample encoding entirely. */
  private fun silencePcm16(sampleCount: Int): okio.ByteString = ByteArray(sampleCount * 2).toByteString()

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
