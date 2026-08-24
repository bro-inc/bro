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

  // Was 2 — tried requiring a second confirmation pass to squeeze down false-accepts further,
  // but real-device testing (2026-08-24) showed the whole idea doesn't fit how people actually
  // talk: you say "hey jarvis" and go quiet waiting for "Yeah?", so any check taken later just
  // has more trailing silence mixed into its window than pass 1 did. That systematically DRAGS
  // THE SCORE DOWN over time regardless of who's talking — confirmed directly: pass 1 consistently
  // scored 0.37-0.47 (correct) while pass 2 consistently landed at 0.33-0.35, just under
  // threshold, on the SAME genuine attempts, every single time. Not noise, not a lucky/unlucky
  // draw — a structural bias against the normal case. Back to 1 pass: the enrollment-averaging
  // fix (see voiceprints.js) already raised genuine scores enough on their own (0.10-0.62 spread
  // -> consistent ~0.40) that a second pass isn't earning its keep. Left the runConfirmationPass
  // machinery in place (harmless at 1) rather than ripping it out, in case a properly-redesigned
  // second signal — e.g. a deliberate short follow-up utterance, not just "wait longer" — is
  // worth revisiting later.
  private static let confirmationPasses = 1

  @objc func start(_ call: CAPPluginCall) {
    guard let token = call.getString("token"), let apiBase = call.getString("apiBase") else {
      call.reject("token and apiBase are both required")
      return
    }
    WakeWordDetector.shared.onTrigger = { [weak self] score in
      NSLog("[WakeWord] triggered (score=\(score)) — waiting briefly to capture more audio before checking voice gate")
      self?.runConfirmationPass(1, token: token, apiBase: apiBase, score: score)
    }
    do {
      try WakeWordDetector.shared.start()
      call.resolve()
    } catch {
      call.reject("Failed to start wake-word detection: \(error.localizedDescription)")
    }
  }

  /// One round of the confirmationPasses-round voice-gate check: waits verificationCaptureDelay
  /// for real audio to accumulate, classifies it, then either rejects outright, finishes (nothing
  /// enrolled to check against, or this was the final pass and it matched), or recurses for one
  /// more pass after a bit more real audio has had a chance to accumulate.
  ///
  /// Does NOT clear the verification buffer between passes (an earlier version did, and it was a
  /// real bug — confirmed directly against server-side scores, 2026-08-24): clearing assumes the
  /// person keeps talking for another full second after the wake phrase, which nobody actually
  /// does — they say "hey jarvis" and go quiet waiting for "Yeah?". Pass 2 was then classifying
  /// near-silence against the enrolled profile and scoring ~0.02-0.08 almost every time,
  /// regardless of who triggered it — that's not a security check working, that's comparing
  /// nothing to a voiceprint. Letting the buffer keep growing means the worst case (total silence
  /// after the phrase) just re-confirms pass 1's own sample instead of failing against garbage,
  /// while someone who does keep talking gives pass 2 genuinely more signal.
  private func runConfirmationPass(_ pass: Int, token: String, apiBase: String, score: Float) {
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.verificationCaptureDelay) { [weak self] in
      Self.verifySpeaker(token: token, apiBase: apiBase) { matched, enrolled in
        guard matched || !enrolled else {
          NSLog("[WakeWord] voice didn't match the enrolled profile (pass \(pass)/\(Self.confirmationPasses)) — ignoring trigger")
          WakeWordDetector.shared.resetTrigger()
          return
        }
        guard enrolled else {
          // Nothing to gate against at all — one pass tells us as much as any number would.
          NSLog("[WakeWord] voice gate passed (not enrolled) — starting from wake")
          BroBackgroundService.shared.startFromWake(token: token, apiBase: apiBase)
          self?.notifyListeners("wake", data: ["score": score])
          return
        }
        guard pass < Self.confirmationPasses else {
          NSLog("[WakeWord] voice gate passed \(pass)/\(Self.confirmationPasses) checks — starting from wake")
          BroBackgroundService.shared.startFromWake(token: token, apiBase: apiBase)
          self?.notifyListeners("wake", data: ["score": score])
          return
        }
        NSLog("[WakeWord] voice gate pass \(pass)/\(Self.confirmationPasses) succeeded — confirming once more")
        self?.runConfirmationPass(pass + 1, token: token, apiBase: apiBase, score: score)
      }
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
  ///
  /// context=trigger asks the server for its looser TRIGGER_MATCH_THRESHOLD (see voiceprints.js's
  /// classifySpeaker) instead of the standard one — the trigger check only has the ~1s "hey
  /// jarvis" phrase to work with, real testing showed genuine scores there land structurally lower
  /// than a full spoken response does, and this only gates whether "Yeah?" gets spoken at all, not
  /// whether anything real happens (the response right after still uses the standard threshold).
  private static func verifySpeaker(token: String, apiBase: String, completion: @escaping (_ matched: Bool, _ enrolled: Bool) -> Void) {
    let samples = WakeWordDetector.shared.recentAudioForVerification()
    guard !samples.isEmpty, let url = URL(string: "\(apiBase)/voiceprint/classify?token=\(token)&context=trigger") else {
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
