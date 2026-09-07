import Foundation
import Capacitor

/// JS-facing wrapper around WakeWordDetector — mirrors BroBackgroundPlugin's shape (auto-discovered
/// by Capacitor's plugin scan via CAPBridgedPlugin conformance, no manual registration needed).
///
/// On trigger, the whole "Hey Bro" -> speak -> listen -> start_task handoff runs natively via
/// BroBackgroundService.startFromWake() — not by notifying JS and waiting for app.js to react.
/// That's deliberate: this needs to work with the screen off / app backgrounded, and a WKWebView
/// in that state can't be relied on to run a JS listener promptly (or ever, before iOS decides to
/// suspend it). token/apiBase are passed in at start() and captured for reuse on every future
/// trigger — WakeWordDetector.shared.onTrigger is a single long-lived closure, not called with
/// fresh args each time. The "wake" event still fires afterwards, best-effort, purely so a
/// foregrounded app can update its UI; nothing about the actual task depends on it.
@objc(WakeWordPlugin)
public class WakeWordPlugin: CAPPlugin, CAPBridgedPlugin {
  public let identifier = "WakeWordPlugin"
  public let jsName = "WakeWord"
  public let pluginMethods: [CAPPluginMethod] = [
    CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
  ]

  @objc func start(_ call: CAPPluginCall) {
    guard let token = call.getString("token"), let apiBase = call.getString("apiBase") else {
      call.reject("token and apiBase are both required")
      return
    }
    WakeWordDetector.shared.onTrigger = { [weak self] score in
      NSLog("[WakeWord] triggered (score=\(score))")
      BroBackgroundService.shared.startFromWake(token: token, apiBase: apiBase)
      self?.notifyListeners("wake", data: ["score": score])
    }
    do {
      try WakeWordDetector.shared.start()
      call.resolve()
    } catch {
      call.reject("Failed to start wake-word detection: \(error.localizedDescription)")
    }
  }

  @objc func stop(_ call: CAPPluginCall) {
    WakeWordDetector.shared.stop()
    call.resolve()
  }
}
