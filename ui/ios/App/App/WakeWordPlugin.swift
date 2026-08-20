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

  // A same-instant-as-trigger classify call only has the ~1s "hey jarvis" phrase itself to work
  // with — real-device testing showed that's not enough audio for the embedding to reliably tell
  // the enrolled user and an impostor apart (see voiceprints.js's MATCH_THRESHOLD comment: their
  // score ranges actually overlapped). WakeWordDetector's own tap keeps feeding its verification
  // buffer the whole time regardless (mode stays .wakeWord until BroBackgroundService.start()
  // switches it) — so waiting here before snapshotting just means recentAudioForVerification()
  // returns more real trailing audio, not a frozen instant of the phrase alone. Costs about a
  // beat of extra latency before "Yeah?" is spoken; worth it for the reliability gain.
  private static let verificationCaptureDelay: TimeInterval = 1.0

  @objc func start(_ call: CAPPluginCall) {
    guard let token = call.getString("token"), let apiBase = call.getString("apiBase") else {
      call.reject("token and apiBase are both required")
      return
    }
    WakeWordDetector.shared.onTrigger = { [weak self] score in
      NSLog("[WakeWord] triggered (score=\(score)) — waiting briefly to capture more audio before checking voice gate")
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.verificationCaptureDelay) {
        Self.verifySpeaker(token: token, apiBase: apiBase) { matched, enrolled in
          guard matched || !enrolled else {
            NSLog("[WakeWord] voice didn't match the enrolled profile — ignoring trigger")
            WakeWordDetector.shared.resetTrigger()
            return
          }
          NSLog("[WakeWord] voice gate passed (enrolled=\(enrolled), matched=\(matched)) — starting from wake")
          BroBackgroundService.shared.startFromWake(token: token, apiBase: apiBase)
          self?.notifyListeners("wake", data: ["score": score])
        }
      }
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

  /// Classifies the ~4s of audio WakeWordDetector buffered around the trigger against this
  /// user's enrolled voiceprint (server.js's /voiceprint/classify) before letting the wake word
  /// actually start a task. Fails OPEN in two deliberate cases, both reported as (matched: true,
  /// enrolled: false) to the caller so the guard above reads the same way either way:
  ///   1. No profile enrolled yet — enrollment is skippable (#enroll-screen), so gating
  ///      unconditionally would make "hey bro" permanently unusable for anyone who skipped it.
  ///   2. The classify call itself fails (network blip, server hiccup) — a broken gate check
  ///      should never be what silently breaks the wake word for its legitimate owner.
  /// Only genuinely blocks when a profile exists (enrolled: true) and the voice doesn't match it.
  private static func verifySpeaker(token: String, apiBase: String, completion: @escaping (_ matched: Bool, _ enrolled: Bool) -> Void) {
    let samples = WakeWordDetector.shared.recentAudioForVerification()
    guard !samples.isEmpty, let url = URL(string: "\(apiBase)/voiceprint/classify?token=\(token)") else {
      completion(true, false)
      return
    }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    request.httpBody = samples.withUnsafeBufferPointer { Data(buffer: $0) }

    URLSession.shared.dataTask(with: request) { data, _, error in
      guard error == nil, let data,
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        NSLog("[WakeWord] voice-gate check failed, letting the wake word through: \(error?.localizedDescription ?? "bad response")")
        completion(true, false)
        return
      }
      let matched = json["matched"] as? Bool ?? true
      let enrolled = json["enrolled"] as? Bool ?? false
      completion(matched, enrolled)
    }.resume()
  }
}
