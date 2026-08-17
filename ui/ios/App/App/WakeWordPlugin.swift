import Foundation
import Capacitor

/// JS-facing wrapper around WakeWordDetector — mirrors BroBackgroundPlugin's shape (auto-discovered
/// by Capacitor's plugin scan via CAPBridgedPlugin conformance, no manual registration needed).
/// start()/stop() arm/disarm on-device wake-word listening; a "wake" event fires (with the
/// detection score) the moment the trigger phrase is heard, so app.js can jump straight into
/// startListening() without the user tapping the mic button first. Called from ui/src/app.js via
/// `registerPlugin('WakeWord')`.
@objc(WakeWordPlugin)
public class WakeWordPlugin: CAPPlugin, CAPBridgedPlugin {
  public let identifier = "WakeWordPlugin"
  public let jsName = "WakeWord"
  public let pluginMethods: [CAPPluginMethod] = [
    CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
  ]

  @objc func start(_ call: CAPPluginCall) {
    WakeWordDetector.shared.onTrigger = { [weak self] score in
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
