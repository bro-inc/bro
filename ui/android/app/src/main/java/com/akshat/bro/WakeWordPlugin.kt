package com.akshat.bro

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
 * On trigger, the whole "Hey Bro" -> speak -> listen -> user_message handoff runs natively via
 * BroBackgroundService.startFromWake() — not by notifying JS and waiting for app.js to react.
 * That's deliberate: this needs to work with the screen off / app backgrounded, and a WebView in
 * that state can't be relied on to run a JS listener promptly (Android can suspend/kill it).
 * token/apiBase are passed in at start() and captured for reuse on every future trigger —
 * WakeWordDetector's onTrigger is a single long-lived closure, not re-supplied per call. The
 * "wake" event still fires afterwards, best-effort, purely so a foregrounded app can update its
 * UI; nothing about the actual task depends on it.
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
    val detector = WakeWordDetector.get(context)
    detector.onTrigger = { score ->
      android.util.Log.i("WakeWordPlugin", "triggered (score=$score)")
      // onTrigger fires from WakeWordDetector's own recording thread, not the main thread —
      // BroBackgroundService.startFromWake() drives TextToSpeech/AudioRecord/OkHttp, none of
      // which require the main thread, so no explicit hop is needed here; startFromWake stops
      // the detector itself (releasing the mic) before claiming it for the command listen.
      BroBackgroundService.startFromWakeStatic(context, token, apiBase)
      val data = JSObject()
      data.put("score", score.toDouble())
      notifyListeners("wake", data)
    }
    try {
      detector.start()
      call.resolve()
    } catch (e: Exception) {
      call.reject("Failed to start wake-word detection: ${e.message}")
    }
  }

  @PluginMethod
  fun stop(call: PluginCall) {
    WakeWordDetector.get(context).stop()
    call.resolve()
  }
}
