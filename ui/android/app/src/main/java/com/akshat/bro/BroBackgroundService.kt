package com.akshat.bro

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.core.app.NotificationCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * The single, always-alive owner of the /bridge websocket for the whole duration of one hands-free
 * conversation session — started by a wake-word trigger (see WakeWordPlugin.startFromWakeStatic)
 * and kept running turn after turn (speaking mainAgentTurn's replies aloud, listening for whatever
 * comes next, all through server.js's "user_message" protocol) until the answer window expires
 * with nothing new said, same lifetime rule as ui/conversation/main.js's own listenOneTurn/
 * armNextTurn loop — this IS that state machine, ported to Kotlin. See the top-level class doc on
 * each function below for how each piece maps back to its ui/conversation/main.js counterpart.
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

    // Mirrors ui/conversation/main.js's ANSWER_WINDOW_MS — how long to keep listening without
    // needing the wake word again after ANY reply.
    private const val ANSWER_WINDOW_MS = 20_000L

    private const val ACTION_START_FROM_WAKE = "com.akshat.bro.START_FROM_WAKE"

    var instance: BroBackgroundService? = null
      private set

    /** Called from WakeWordPlugin the instant the on-device detector fires. Starts the Android
     *  Service fresh (it isn't necessarily running yet — the wake-word detector runs independently
     *  of it) with a flag telling onStartCommand to run the wake-triggered flow once it's up,
     *  rather than just idling the way a plain BroBackgroundPlugin.start() call would (that path,
     *  from app.js's own foreground-typed/tapped flow, is unchanged and out of scope here — see
     *  project.md). */
    fun startFromWakeStatic(context: Context, token: String, apiBase: String) {
      val intent = Intent(context, BroBackgroundService::class.java)
      intent.action = ACTION_START_FROM_WAKE
      intent.putExtra("token", token)
      intent.putExtra("apiBase", apiBase)
      context.startForegroundService(intent)
    }
  }

  private lateinit var prefs: SharedPreferences
  private lateinit var tts: TextToSpeech
  private var ttsReady = false
  private val client = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()
  private var bridgeWs: WebSocket? = null
  private var apiBase: String = ""
  private var token: String = ""
  private var recording = false
  private var recordingThread: Thread? = null
  private val handler = Handler(mainLooper)
  private var shuttingDown = false

  // --- Conversation state — direct counterparts of ui/conversation/main.js's own module-level
  // `history`/`pendingQuestion`/`pendingQuestionAt`. One instance's worth per service lifetime
  // (a fresh wake trigger always starts a brand new Service instance, so these never need an
  // explicit reset — unlike the browser client, which reuses one long-lived page/module).
  private val history = JSONArray()
  private var pendingQuestion: String? = null
  private var pendingQuestionAt: Long = 0L

  // Keyed by the id this service itself generated for an outstanding user_message — mirrors
  // ui/conversation/main.js's pendingMainAgentCallbacks. Cleared in onDestroy so a socket drop
  // mid-request doesn't leak a callback forever (it just never fires, same as the request being
  // abandoned client-side would be).
  private val pendingMainAgentCallbacks = mutableMapOf<String, (JSONObject) -> Unit>()

  override fun onCreate() {
    super.onCreate()
    instance = this
    prefs = getSharedPreferences(PENDING_PREFS, Context.MODE_PRIVATE)
    createNotificationChannel()
    tts = TextToSpeech(this) { status -> ttsReady = status == TextToSpeech.SUCCESS }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    intent?.getStringExtra("token")?.let { token = it }
    intent?.getStringExtra("apiBase")?.let { apiBase = it }
    shuttingDown = false
    val fromWake = intent?.action == ACTION_START_FROM_WAKE
    startForeground(NOTIF_ID, buildOngoingNotification(if (fromWake) "Bro is listening…" else "Bro is working on your task."))
    // Fire-and-forget, same as BroBackgroundService.swift's start() — doesn't block on the socket
    // actually opening before speaking/listening; by the time speakThenListen's own TTS+STT round
    // trip finishes (a few real seconds), the socket is essentially always open by then.
    connectBridge()
    if (fromWake) beginFromWake()
    return START_STICKY
  }

  override fun onDestroy() {
    shuttingDown = true
    bridgeWs?.close(1000, "service stopped")
    bridgeWs = null
    stopListeningLoop()
    pendingMainAgentCallbacks.clear()
    if (::tts.isInitialized) tts.shutdown()
    if (instance === this) instance = null
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  // --- Bridge websocket -------------------------------------------------------------------------

  private fun connectBridge() {
    val wsBase = apiBase.replaceFirst(Regex("^http"), "ws")
    val request = Request.Builder().url("$wsBase/bridge?token=$token").build()
    bridgeWs = client.newWebSocket(request, object : WebSocketListener() {
      override fun onMessage(webSocket: WebSocket, text: String) = handleBridgeMessage(text)

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
        // Mirrors app.js's own reconnect-on-close logic, just native. shuttingDown guards against
        // reconnecting after an intentional stop() from the plugin.
        if (!shuttingDown) handler.postDelayed({ if (!shuttingDown) connectBridge() }, 2000)
      }
    })
  }

  private fun handleBridgeMessage(text: String) {
    val msg = try { JSONObject(text) } catch (e: Exception) { return }
    val type = msg.optString("type")

    if (type == "task_working") return // purely informational status ping; nothing to do natively

    if (!msg.has("id")) {
      // No id -> either a proactive main_reply/main_reply_error (a background task checking in
      // unprompted — agent.js's maybeSurfaceNow) or something else entirely unhandled here.
      // Mirrors ui/conversation/main.js's handleMainReplyMessage for the proactive case, minus
      // its "defer until the current turn ends" queuing — a real collision (a proactive push
      // landing mid-listen) is rare enough for this MVP to just speak over whatever's happening
      // rather than port that whole deferral mechanism too.
      if (type == "main_reply" || type == "main_reply_error") handleReplyMessage(userText = null, msg)
      return
    }

    val id = msg.getString("id")
    if (type == "main_reply" || type == "main_reply_error") {
      // A reply to a user_message THIS service sent — route to whichever handler is waiting on
      // this exact id (see sendUserMessage; the callback itself already closes over the user text
      // that prompted it). A callback that's already gone (id not found) means this reply arrived
      // for a turn that's since moved on; safe to just drop.
      pendingMainAgentCallbacks.remove(id)?.invoke(msg)
      return
    }

    // Anything else with an id (wallet_pick_card, wallet_collect_identity, unlock_phone, etc.) is
    // an unprompted request from bridge.js's own request() — always needs the real app open.
    val payload = msg.optJSONObject("payload") ?: JSONObject()
    handleWalletMessage(id, type, payload)
  }

  // --- The conversation loop: user_message in, mainAgentTurn's reply out ------------------------
  // Direct Kotlin counterpart of ui/conversation/main.js's sendToMainAgent/handleMainReplyMessage/
  // handleCheckpoint trio, simplified for Android's discrete-turn model (see continueListening's
  // own comment on why the browser's speculative-checkpoint/consideredStart machinery has nothing
  // to port here — there's no single accumulating transcript across attempts to trim in the
  // first place).

  private fun sendUserMessage(userText: String, directednessCheckNeeded: Boolean, onReply: (JSONObject) -> Unit) {
    val id = UUID.randomUUID().toString()
    pendingMainAgentCallbacks[id] = onReply
    val msg = JSONObject()
      .put("type", "user_message")
      .put("id", id)
      .put("text", userText)
      .put("history", history)
      .put("directednessCheckNeeded", directednessCheckNeeded)
    bridgeWs?.send(msg.toString())
  }

  /** Wake word fired — direct Kotlin counterpart of BroBackgroundService.swift's startFromWake().
   *  A wake word is already unambiguous (directednessCheckNeeded=false), same rule
   *  ui/conversation/main.js uses for its own wake-word-triggered turns. */
  private fun beginFromWake() {
    speakThenListen("Yeah?") { transcript ->
      val trimmed = transcript.trim()
      if (trimmed.isEmpty()) {
        speak("Didn't catch that.") { endConversation() }
        return@speakThenListen
      }
      sendUserMessage(trimmed, directednessCheckNeeded = false) { reply -> handleReplyMessage(trimmed, reply) }
    }
  }

  /** Handles ANY main_reply/main_reply_error — whether it's this turn's own reply or an unrelated
   *  proactive push (userText == null in that case, since nothing was said to prompt it). Direct
   *  counterpart of ui/conversation/main.js's handleMainReplyMessage. */
  private fun handleReplyMessage(userText: String?, msg: JSONObject) {
    if (msg.optString("type") == "main_reply_error") {
      val err = msg.optString("error", "something went wrong")
      speak("Something went wrong: $err") {
        // Same "stay listening after ANY reply" rule as a normal one below — an error is still a
        // finished exchange, no reason to require the wake word again right after it.
        pendingQuestion = err
        pendingQuestionAt = System.currentTimeMillis()
        continueListening()
      }
      return
    }

    val replyText = msg.optString("reply")
    if (replyText.trim() == NOT_FOR_ME) {
      // Not directed at the assistant — stay silent, leave pendingQuestion/pendingQuestionAt
      // exactly as they were (same as ui/conversation/main.js), and just keep listening on
      // whatever's left of the answer window. userText is deliberately never added to `history`
      // here — same reasoning as the browser client's own commit-only-on-a-real-reply rule.
      android.util.Log.i("BroBackground", "main agent judged this wasn't directed at it — staying silent, still listening")
      continueListening()
      return
    }

    speak(replyText.ifBlank { "…" }) {
      if (userText != null) {
        history.put(JSONObject().put("role", "user").put("content", userText))
      }
      history.put(JSONObject().put("role", "assistant").put("content", replyText))
      pendingQuestion = replyText
      pendingQuestionAt = System.currentTimeMillis()
      continueListening()
    }
  }

  /** Re-arms listening for whatever's left of the answer window, same rule as
   *  ui/conversation/main.js's armGiveupTimer/armNextTurn. Ends the whole conversation (stop this
   *  service, hand back off to the on-device wake-word detector) once the window's actually up. */
  private fun continueListening() {
    val remaining = ANSWER_WINDOW_MS - (System.currentTimeMillis() - pendingQuestionAt)
    if (remaining <= 0) { endConversation(); return }
    startListening(remaining.coerceAtMost(30_000L)) { transcript ->
      val trimmed = transcript.trim()
      if (trimmed.isEmpty()) { endConversation(); return@startListening }
      sendUserMessage(trimmed, directednessCheckNeeded = true) { reply -> handleReplyMessage(trimmed, reply) }
    }
  }

  private fun endConversation() {
    android.util.Log.i("BroBackground", "nothing new said — giving up, back to wake-word listening")
    pendingQuestion = null
    stopSelf() // triggers onDestroy -> bridge socket closes, listening loop stops
    // Re-arm on-device wake-word listening now that this session's own mic use is done. Unlike
    // WakeWordDetector.swift's restartWakeWordDetector (which retries on a backoff to work around
    // AVAudioSession category-contention failures), Android's AudioRecord doesn't hit that same
    // class of failure switching straight from one mic client to another, so a single attempt is
    // enough here.
    try {
      WakeWordDetector.get(applicationContext).start()
    } catch (e: Exception) {
      android.util.Log.e("BroBackground", "failed to restart wake-word detector", e)
    }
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

  // --- Speak (TTS) + listen (AudioRecord -> /stt) ------------------------------------------------

  private fun speak(text: String) = speak(text, onDone = null)

  private fun speak(text: String, onDone: (() -> Unit)?) {
    if (!ttsReady) { onDone?.invoke(); return }
    if (onDone == null) {
      tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, UUID.randomUUID().toString())
      return
    }
    val utteranceId = UUID.randomUUID().toString()
    tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(id: String?) {}
      override fun onError(id: String?) { if (id == utteranceId) onDone() }
      override fun onDone(id: String?) { if (id == utteranceId) onDone() }
    })
    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId)
  }

  private fun speakThenListen(text: String, onResult: (String) -> Unit) {
    if (!ttsReady) { startListening(30_000L, onResult); return } // degrade gracefully rather than hang forever
    val utteranceId = UUID.randomUUID().toString()
    tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(id: String?) {}
      override fun onError(id: String?) { if (id == utteranceId) startListening(30_000L, onResult) }
      override fun onDone(id: String?) { if (id == utteranceId) startListening(30_000L, onResult) }
    })
    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId)
  }

  /** `timeoutMs`: the safety net if endpointing never fires (e.g. total silence) — also doubles as
   *  the outer "give up on the rest of the answer window" bound when called from
   *  continueListening(), capped to 30s either way so one very-early-in-the-window call still
   *  can't hang far longer than a normal listen would. */
  private fun startListening(timeoutMs: Long, onResult: (String) -> Unit) {
    val sampleRate = 16000
    val minBuf = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val bufSize = if (minBuf > 0) minBuf * 4 else sampleRate * 2
    val audioRecord = AudioRecord(
      MediaRecorder.AudioSource.MIC, sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize,
    )

    val wsBase = apiBase.replaceFirst(Regex("^http"), "ws")
    val sttUrl = "$wsBase/stt?token=$token&encoding=linear16&sample_rate=$sampleRate"

    var finalTranscript = ""
    var finished = false

    lateinit var sttWs: WebSocket

    fun stopAndReport() {
      if (finished) return
      finished = true
      recording = false
      try { audioRecord.stop() } catch (e: Exception) { /* already stopped */ }
      audioRecord.release()
      sttWs.close(1000, "done")
      handler.post { onResult(finalTranscript) }
    }

    sttWs = client.newWebSocket(Request.Builder().url(sttUrl).build(), object : WebSocketListener() {
      override fun onOpen(webSocket: WebSocket, response: Response) {
        recording = true
        audioRecord.startRecording()
        recordingThread = Thread {
          val buf = ByteArray(bufSize)
          while (recording) {
            val read = audioRecord.read(buf, 0, buf.size)
            if (read > 0) webSocket.send(buf.toByteString(0, read))
          }
        }
        recordingThread?.start()
      }

      override fun onMessage(webSocket: WebSocket, text: String) {
        val msg = try { JSONObject(text) } catch (e: Exception) { return }
        val alt = msg.optJSONObject("channel")?.optJSONArray("alternatives")?.optJSONObject(0) ?: return
        val transcript = alt.optString("transcript")
        if (msg.optBoolean("is_final", false) && transcript.isNotBlank()) {
          finalTranscript = if (finalTranscript.isBlank()) transcript else "$finalTranscript $transcript"
        }
        // speech_final — Deepgram's own endpointing signal, a real pause was detected.
        if (msg.optBoolean("speech_final", false)) stopAndReport()
      }

      override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = stopAndReport()
    })

    handler.postDelayed({ stopAndReport() }, timeoutMs)
  }

  private fun stopListeningLoop() {
    recording = false
    recordingThread?.interrupt()
    recordingThread = null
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
