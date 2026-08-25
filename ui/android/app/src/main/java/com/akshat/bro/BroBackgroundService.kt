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
 * The single, always-alive owner of the /bridge websocket for the whole duration of one running
 * task (see ui/src/app.js's startTask()/onTaskDone() — that's where this gets started/stopped).
 * Speaks ask_user/request_confirmation questions aloud (TextToSpeech) and answers them by
 * recording a reply (AudioRecord -> server.js's /stt Deepgram proxy) completely hands-free,
 * screen off or on — the same "active session" justification Maps uses for turn-by-turn audio:
 * legitimate the whole time a task the user started is actively running, not a permanent
 * always-on listener.
 *
 * Anything wallet-related (wallet_pick_card, wallet_collect_identity, unlock_phone, etc.) is
 * deliberately NOT handled here — that always needs the real app open (explicit product decision,
 * not a technical limitation). If the app is in the foreground when one arrives, it's forwarded
 * live to BroBackgroundPlugin, which hands it to app.js's existing sheet UI exactly as before. If
 * the app isn't open, this speaks a short "open the app" prompt, posts a notification, and caches
 * the request (SharedPreferences, survives the app being fully killed) so app.js can pick it back
 * up the moment it opens — see consumePendingRequestJson() / BroBackgroundPlugin#consumePendingRequest.
 */
class BroBackgroundService : Service() {

  companion object {
    private const val CHANNEL_ID = "bro_background"
    private const val NOTIF_ID = 1
    private const val NEEDS_ATTENTION_NOTIF_ID = 2
    const val PENDING_PREFS = "bro_background_pending"

    var instance: BroBackgroundService? = null
      private set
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
    startForeground(NOTIF_ID, buildOngoingNotification("Bro is working on your task."))
    connectBridge()
    return START_STICKY
  }

  override fun onDestroy() {
    shuttingDown = true
    bridgeWs?.close(1000, "service stopped")
    bridgeWs = null
    stopListeningLoop()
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

  private fun sendReply(id: String, payload: JSONObject) {
    bridgeWs?.send(JSONObject().put("id", id).put("payload", payload).toString())
  }

  /** Called by BroBackgroundPlugin when JS resolves a wallet-type request it rendered itself. */
  fun replyFromPlugin(id: String, payloadJson: String) {
    val payload = try { JSONObject(payloadJson) } catch (e: Exception) { JSONObject() }
    sendReply(id, payload)
  }

  private fun handleBridgeMessage(text: String) {
    val msg = try { JSONObject(text) } catch (e: Exception) { return }

    if (!msg.has("id")) {
      val type = msg.optString("type")
      if (type == "task_done" || type == "task_error") {
        BroBackgroundPlugin.forwardRaw("taskFinished", msg.toString())
        stopSelf()
      }
      return
    }

    val id = msg.getString("id")
    val type = msg.optString("type")
    val payload = msg.optJSONObject("payload") ?: JSONObject()

    when (type) {
      "ask_questions" -> handleAskQuestions(id, payload)
      "confirm_action" -> handleConfirmAction(id, payload)
      else -> handleWalletMessage(id, type, payload) // wallet_*, unlock_phone — always needs the app
    }
  }

  // --- Voice loop: ask_user / request_confirmation ----------------------------------------------

  private fun handleAskQuestions(id: String, payload: JSONObject) {
    val questions = payload.optJSONArray("questions") ?: JSONArray()
    val spoken = (0 until questions.length()).joinToString(". ") { questions.optString(it) }
    speakThenListen(spoken.ifBlank { "I have a question for you." }) { transcript ->
      val answers = JSONArray()
      // Simplification: a hands-free reply is one utterance. If the agent batched multiple
      // questions in one call (rare — see agent.js's system prompt, it asks one at a time in
      // practice) the same transcript is used for every slot rather than trying to split it.
      for (i in 0 until questions.length()) answers.put(transcript)
      sendReply(id, JSONObject().put("answers", answers))
    }
  }

  private fun handleConfirmAction(id: String, payload: JSONObject) {
    val summary = payload.optString("summary")
    speakThenListen("$summary. Say yes or no.") { transcript ->
      val normalized = transcript.lowercase()
      val yes = Regex("\\b(yes|yeah|yep|sure|confirm|go ahead|do it|okay)\\b").containsMatchIn(normalized)
      val no = Regex("\\b(no|nope|cancel|don't|stop)\\b").containsMatchIn(normalized)
      sendReply(id, JSONObject().put("value", yes && !no))
    }
  }

  // --- Wallet handoff: always needs the real app ------------------------------------------------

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

  private fun speak(text: String) {
    if (!ttsReady) return
    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, UUID.randomUUID().toString())
  }

  private fun speakThenListen(text: String, onResult: (String) -> Unit) {
    if (!ttsReady) { startListening(onResult); return } // degrade gracefully rather than hang forever
    val utteranceId = UUID.randomUUID().toString()
    tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(id: String?) {}
      override fun onError(id: String?) { if (id == utteranceId) startListening(onResult) }
      override fun onDone(id: String?) { if (id == utteranceId) startListening(onResult) }
    })
    tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, utteranceId)
  }

  private fun startListening(onResult: (String) -> Unit) {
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

    // Safety net — never listen forever if endpointing never fires (e.g. total silence). Must
    // clear server.js's 10s endpointing wait with real room left for actual speech before it, not
    // just barely exceed the pause itself — 15s was fine against the old ~10ms default but would
    // now cut someone off mid-thought right as a legitimate pause was about to finalize.
    handler.postDelayed({ stopAndReport() }, 30_000)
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
