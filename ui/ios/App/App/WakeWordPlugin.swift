import Foundation
import Capacitor

/// JS-facing entry point that arms the whole session — direct Swift counterpart of
/// WakeWordPlugin.kt (Android). The name is legacy (app.js's call site, `WakeWord.start()`, is
/// unchanged from when this really did just arm wake-word detection) but the semantics moved: mic
/// capture and the one /stt connection now run continuously for the whole app session (see
/// BroBackgroundService.startIdle/startContinuousListening) — real-time proximity gating off
/// SharedMicInput's stereo feed is what actually decides whether a chunk's audio is real speech or
/// silence sent to Deepgram, not a wake word. WakeWordDetector.shared.onTrigger is still wired up
/// below (kept callable, exactly like Android keeps WakeWordDetector.get(context) reachable) as a
/// one-line swap back to wake-word-as-a-trigger if that's ever wanted again — but nothing ever
/// routes real audio to it right now (SharedMicInput's mode goes straight to .capture, never
/// .wakeWord), so in practice this closure never fires.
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
    BroBackgroundService.shared.startIdle(token: token, apiBase: apiBase)
    WakeWordDetector.shared.onTrigger = { [weak self] score in
      NSLog("[WakeWord] triggered (score=\(score)) — currently unreachable, see this file's header")
      self?.notifyListeners("wake", data: ["score": score])
    }
    call.resolve() // the detector's own start() is never called — listening is already continuous
  }

  @objc func stop(_ call: CAPPluginCall) {
    BroBackgroundService.shared.shutdown()
    call.resolve()
  }
}
