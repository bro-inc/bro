package com.akshat.bro

import android.content.Intent
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject

/**
 * JS-facing half of BroBackgroundService — see that file for the actual TTS/mic/websocket logic.
 * Registered manually in MainActivity (local plugin, not an npm package) and called from
 * ui/src/app.js via `registerPlugin('BroBackground')`.
 *
 * The `current` static is how BroBackgroundService (a separate Android component with no direct
 * reference to the Activity) reaches back into JS — set while this plugin's owning Activity is
 * alive, null the instant it isn't. That's exactly the signal the service needs to decide between
 * "forward this wallet request live" (app is open) and "cache it + notify" (it isn't).
 */
@CapacitorPlugin(name = "BroBackground")
class BroBackgroundPlugin : Plugin() {

  companion object {
    private var current: BroBackgroundPlugin? = null

    // True while the app's Activity is actually VISIBLE (between onStart and onStop) — not just
    // "the process is alive." `current != null` only means the Activity hasn't been destroyed, so
    // it stays true when the app is merely backgrounded; this is the real "is the user looking at
    // it" signal the service needs to decide speech vs. a text bubble (see BroBackgroundService's
    // speak()).
    @Volatile private var foregrounded = false
    fun isForegrounded(): Boolean = foregrounded

    /** Raw passthrough (e.g. task_done/task_error) — no id/type/payload envelope needed. */
    fun forwardRaw(event: String, jsonText: String): Boolean {
      val plugin = current ?: return false
      val obj = try { JSONObject(jsonText) } catch (e: Exception) { JSONObject() }
      plugin.notifyListeners(event, JSObject.fromJSONObject(obj))
      return true
    }

    /** Returns true only if a JS listener actually received it (app was open). */
    fun forwardBridgeMessage(id: String, type: String, payloadJson: String): Boolean {
      val plugin = current ?: return false
      val payload = try { JSONObject(payloadJson) } catch (e: Exception) { JSONObject() }
      val data = JSObject()
      data.put("id", id)
      data.put("type", type)
      data.put("payload", JSObject.fromJSONObject(payload))
      plugin.notifyListeners("bridgeMessage", data)
      return true
    }
  }

  override fun load() {
    current = this
  }

  override fun handleOnStart() {
    foregrounded = true
    super.handleOnStart()
  }

  override fun handleOnStop() {
    foregrounded = false
    super.handleOnStop()
  }

  override fun handleOnDestroy() {
    foregrounded = false
    if (current === this) current = null
    super.handleOnDestroy()
  }

  @PluginMethod
  fun start(call: PluginCall) {
    val token = call.getString("token")
    val apiBase = call.getString("apiBase")
    if (token == null || apiBase == null) {
      call.reject("token and apiBase are both required")
      return
    }
    val intent = Intent(context, BroBackgroundService::class.java)
    intent.putExtra("token", token)
    intent.putExtra("apiBase", apiBase)
    context.startForegroundService(intent)
    call.resolve()
  }

  @PluginMethod
  fun stop(call: PluginCall) {
    context.stopService(Intent(context, BroBackgroundService::class.java))
    call.resolve()
  }

  /** JS resolved a wallet-type request it rendered itself — forward the reply over the one live
   *  bridge socket, which the service (not this plugin) owns for the duration of the task. */
  @PluginMethod
  fun reply(call: PluginCall) {
    val id = call.getString("id")
    if (id == null) { call.reject("id is required"); return }
    val payload = call.getObject("payload") ?: JSObject()
    val service = BroBackgroundService.instance
    if (service == null) { call.reject("background service is not running"); return }
    service.replyFromPlugin(id, payload.toString())
    call.resolve()
  }

  /** Chat-bar send — forwards a typed message into the exact same pipeline a spoken utterance
   *  goes through (BroBackgroundService.sendUserMessageFromJs -> dispatchCheckpoint), over the ONE
   *  live bridge socket the service already owns (there's no second socket for JS to open; see
   *  project.md). Fire-and-forget: the reply is not returned here — in voice mode the service
   *  SPEAKS it, in text mode (setTextMode) it forwards it back as an 'agentText' event. Rejects
   *  synchronously only if the background
   *  service isn't running at all yet (e.g. WakeWord.start() hasn't resolved, or failed) — callers
   *  should surface that rather than have the message silently vanish. */
  @PluginMethod
  fun sendUserMessage(call: PluginCall) {
    val text = call.getString("text")
    if (text == null) { call.reject("text is required"); return }
    val service = BroBackgroundService.instance
    if (service == null) { call.reject("background service is not running"); return }
    service.sendUserMessageFromJs(text)
    call.resolve()
  }

  /** Chat-bar "still typing" ping — debounced from app.js's askInput input listener, so the
   *  server's stuck-item reminder (agent.js's checkStuckItems) never fires into someone actively
   *  composing a reply in the text box, same protection real speech already gets from live STT
   *  transcript activity. Pure fire-and-forget activity signal, not a real message — no
   *  dispatchCheckpoint, no reply expected, nothing rejects except the plugin call itself never
   *  completing; resolves immediately even if the background service isn't running yet (nothing
   *  to signal in that case — not an error, there's just no server connection to ping over). */
  @PluginMethod
  fun typing(call: PluginCall) {
    BroBackgroundService.instance?.sendTypingFromJs()
    call.resolve()
  }

  /** Stop button on a browser-view card — forwards { type: "stop_thread", taskId } over the one
   *  live bridge socket the service owns. Fire-and-forget; resolves even if the service isn't up. */
  @PluginMethod
  fun stopThread(call: PluginCall) {
    val taskId = call.getString("taskId")
    if (taskId == null) { call.reject("taskId is required"); return }
    BroBackgroundService.instance?.stopThreadFromJs(taskId)
    call.resolve()
  }

  /** Text-mode toggle — OUTPUT only. On: the service renders the agent's reply as an 'agentText'
   *  chat message instead of speaking it via /tts. Off (default): spoken. Doesn't touch the mic.
   *  Resolves even if the service isn't up yet — re-applied on next start from app.js. */
  @PluginMethod
  fun setTextMode(call: PluginCall) {
    val on = call.getBoolean("on") ?: false
    BroBackgroundService.instance?.setTextMode(on)
    call.resolve()
  }

  /** Hands-off toggle — INPUT. On (default): the mic is live, voice is transcribed and dispatched,
   *  replies are spoken even with the app backgrounded. Off: the mic path is fully inert and
   *  nothing is spoken while the app isn't foregrounded — for when it's mis-hearing someone else
   *  or the phone's out of range. Typing still works. Re-applied on next start from app.js. */
  @PluginMethod
  fun setHandsOff(call: PluginCall) {
    val on = call.getBoolean("on") ?: true
    BroBackgroundService.instance?.setHandsOff(on)
    call.resolve()
  }

  /** Picks up a wallet request that arrived while the app wasn't open — cached to disk
   *  (SharedPreferences) by the service, so this works even if Android killed the service itself
   *  while backgrounded. Called from app.js right after sign-in / on resume. */
  @PluginMethod
  fun consumePendingRequest(call: PluginCall) {
    val prefs = context.getSharedPreferences(BroBackgroundService.PENDING_PREFS, 0)
    val id = prefs.getString("id", null)
    if (id == null) {
      call.resolve(JSObject().put("pending", false))
      return
    }
    val type = prefs.getString("type", "")
    val payloadText = prefs.getString("payload", "{}")
    prefs.edit().clear().apply()

    val payload = try { JSONObject(payloadText ?: "{}") } catch (e: Exception) { JSONObject() }
    val result = JSObject()
    result.put("pending", true)
    result.put("id", id)
    result.put("type", type)
    result.put("payload", JSObject.fromJSONObject(payload))
    call.resolve(result)
  }
}
