import Foundation
import Capacitor

/// JS-facing half of BroBackgroundService — see that file for the actual TTS/mic/websocket
/// logic. Auto-discovered by Capacitor's runtime plugin scan (CAPBridgedPlugin conformance +
/// @objc, same as GoogleSignInPlugin) — no manual registration needed, unlike Android's
/// MainActivity.registerPlugin(). Called from ui/src/app.js via `registerPlugin('BroBackground')`
/// — same JS call site as the Android implementation, so app.js needs zero platform branching.
///
/// The `current` static is how BroBackgroundService (with no direct reference to this plugin's
/// lifecycle) reaches back into JS — set while this plugin is loaded, nil once it isn't. That's
/// the signal the service uses to decide between "forward this wallet request live" (app open)
/// and "cache it + notify" (it isn't).
@objc(BroBackgroundPlugin)
public class BroBackgroundPlugin: CAPPlugin, CAPBridgedPlugin {
  public let identifier = "BroBackgroundPlugin"
  public let jsName = "BroBackground"
  public let pluginMethods: [CAPPluginMethod] = [
    CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "reply", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "consumePendingRequest", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "log", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "startEnrollment", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "finishEnrollment", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "cancelEnrollment", returnType: CAPPluginReturnPromise),
  ]

  private static weak var current: BroBackgroundPlugin?

  override public func load() {
    Self.current = self
  }

  /// Raw passthrough (e.g. task_done/task_error) — no id/type/payload envelope needed.
  static func forwardRaw(event: String, jsonText: String) -> Bool {
    guard let plugin = current,
          let data = jsonText.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    plugin.notifyListeners(event, data: obj)
    return true
  }

  /// Returns true only if a JS listener actually received it (app was open).
  static func forwardBridgeMessage(id: String, type: String, payload: [String: Any]) -> Bool {
    guard let plugin = current else { return false }
    plugin.notifyListeners("bridgeMessage", data: ["id": id, "type": type, "payload": payload])
    return true
  }

  @objc func start(_ call: CAPPluginCall) {
    guard let token = call.getString("token"), let apiBase = call.getString("apiBase") else {
      call.reject("token and apiBase are both required")
      return
    }
    BroBackgroundService.shared.start(token: token, apiBase: apiBase)
    call.resolve()
  }

  @objc func stop(_ call: CAPPluginCall) {
    BroBackgroundService.shared.stop()
    call.resolve()
  }

  /// JS resolved a wallet-type request it rendered itself — forward the reply over the one live
  /// bridge socket, which the service (not this plugin) owns for the duration of the task.
  @objc func reply(_ call: CAPPluginCall) {
    guard let id = call.getString("id") else {
      call.reject("id is required")
      return
    }
    let payload = call.getObject("payload") ?? [:]
    BroBackgroundService.shared.replyFromPlugin(id: id, payload: payload)
    call.resolve()
  }

  /// Picks up a wallet request that arrived while the app wasn't open — cached to disk
  /// (UserDefaults) by the service, so this works even if iOS suspended/killed the process while
  /// backgrounded. Called from app.js right after sign-in / on resume.
  @objc func consumePendingRequest(_ call: CAPPluginCall) {
    guard let pending = BroBackgroundService.consumePendingRequest() else {
      call.resolve(["pending": false])
      return
    }
    call.resolve([
      "pending": true,
      "id": pending.id,
      "type": pending.type,
      "payload": pending.payload,
    ])
  }

  /// TEMP DEBUG: WKWebView's console.log never reaches Xcode's console (same reason app.js's
  /// remoteLog() forwards to server.js's /log instead) — but Swift's own print() does, since
  /// Xcode is attached directly to this process. app.js calls this from typeBubble() so every bit
  /// of text the assistant ever shows the user (question / confirmation / final result) also
  /// lands here, readable straight from Xcode's console during a debug run.
  @objc func log(_ call: CAPPluginCall) {
    print("[Bro says] \(call.getString("message") ?? "")")
    call.resolve()
  }

  // MARK: - Voice enrollment (voiceprints.js / server.js's /voiceprint) — resolves as soon as
  // recording actually starts, same pattern as start()/stop() above: real progress/completion
  // arrives asynchronously as enrollment-progress / enrollment-done / enrollment-error events
  // (BroBackgroundService.forwardRaw), not by delaying this promise.
  @objc func startEnrollment(_ call: CAPPluginCall) {
    guard let token = call.getString("token"), let apiBase = call.getString("apiBase") else {
      call.reject("token and apiBase are both required")
      return
    }
    do {
      try BroBackgroundService.shared.startEnrollment(token: token, apiBase: apiBase)
      call.resolve()
    } catch {
      call.reject("Failed to start enrollment: \(error.localizedDescription)")
    }
  }

  @objc func finishEnrollment(_ call: CAPPluginCall) {
    BroBackgroundService.shared.finishEnrollment()
    call.resolve()
  }

  @objc func cancelEnrollment(_ call: CAPPluginCall) {
    BroBackgroundService.shared.cancelEnrollment()
    call.resolve()
  }
}
