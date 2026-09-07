package com.akshat.bro

import android.os.Handler
import android.os.Looper
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * JS-facing wrapper around WakeWordDetector — direct Kotlin counterpart of WakeWordPlugin.swift.
 * Registered manually in MainActivity (local plugin, not an npm package), same as
 * BroBackgroundPlugin — Capacitor's auto-discovery doesn't reliably find a plugin that's just a
 * loose file compiled into the app module.
 *
 * start() here starts BroBackgroundService as a whole session-long presence (see its own class
 * doc) rather than the detector directly — the service owns starting/stopping the detector itself
 * (via enterIdle()/enterActive()) so mic ownership between "waiting for the wake word" and "in an
 * active conversation" lives in exactly one place. On trigger, the whole "Hey Bro" -> speak ->
 * listen -> user_message handoff runs natively via BroBackgroundService.enterActiveFromWake() —
 * not by notifying JS and waiting for app.js to react. That's deliberate: this needs to work with
 * the screen off / app backgrounded, and a WebView in that state can't be relied on to run a JS
 * listener promptly (Android can suspend/kill it). token/apiBase are captured once here for reuse
 * on every future trigger — WakeWordDetector's onTrigger is a single long-lived closure, not
 * re-supplied per call. The "wake" event still fires afterwards, best-effort, purely so a
 * foregrounded app can update its UI; nothing about the actual task depends on it.
 */
@CapacitorPlugin(name = "WakeWord")
class WakeWordPlugin : Plugin() {

  @PluginMethod
  fun start(call: PluginCall) {
    val token = call.getString("token")
    val apiBase = call.getString("apiBase")
    if (token == null || apiBase == null) {
      call.reject("token and apiBase are both required")
      return
    }
    BroBackgroundService.startIdleStatic(context, token, apiBase)

    val detector = WakeWordDetector.get(context)
    detector.onTrigger = { score ->
      android.util.Log.i("WakeWordPlugin", "triggered (score=$score)")
      // onTrigger fires from WakeWordDetector's own recording thread. enterActiveFromWake() calls
      // the detector's own stop(), which joins that exact thread — calling it synchronously from
      // inside a callback still running ON that thread would deadlock. Hopping to the main thread
      // first sidesteps that; nothing here needs to run before the trigger handler returns.
      Handler(Looper.getMainLooper()).post {
        BroBackgroundService.instance?.enterActiveFromWake()
        val data = JSObject()
        data.put("score", score.toDouble())
        notifyListeners("wake", data)
      }
    }
    call.resolve() // the detector's own start() is driven by the service entering idle mode, not directly here
  }

  @PluginMethod
  fun stop(call: PluginCall) {
    BroBackgroundService.instance?.shutdown()
    call.resolve()
  }
}
