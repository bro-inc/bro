import Foundation
import AVFoundation
import UserNotifications

/// The single, always-alive owner of the /bridge websocket for the whole duration of one running
/// task (see ui/src/app.js's startTask()/onTaskDone() — that's what starts/stops this). Speaks
/// ask_user/request_confirmation questions aloud (AVSpeechSynthesizer) and answers them by
/// recording a reply (AVAudioEngine mic tap -> server.js's /stt Deepgram proxy) completely
/// hands-free, screen off or on — same "active session" justification Maps uses for turn-by-turn
/// audio: legitimate the whole time a task the user started is actively running, via
/// UIBackgroundModes "audio" + an active AVAudioSession, not a permanent always-on listener.
///
/// This is the direct Swift counterpart of BroBackgroundService.kt (Android) — same protocol,
/// same split of responsibilities. See that file for the fuller design notes.
///
/// Anything wallet-related (wallet_pick_card, wallet_collect_identity, unlock_phone, etc.) is
/// deliberately NOT handled here — that always needs the real app open. If the app is in the
/// foreground when one arrives, it's forwarded live to BroBackgroundPlugin, which hands it to
/// app.js's existing sheet UI exactly as before. If the app isn't open, this speaks a short "open
/// the app" prompt, posts a local notification, and caches the request (UserDefaults, survives
/// the app being killed) so app.js can pick it back up the moment it opens.
final class BroBackgroundService: NSObject {

  static let shared = BroBackgroundService()

  private static let pendingIdKey = "bro_pending_id"
  private static let pendingTypeKey = "bro_pending_type"
  private static let pendingPayloadKey = "bro_pending_payload"

  private var apiBase = ""
  private var token = ""
  private var urlSession = URLSession(configuration: .default)
  private var bridgeTask: URLSessionWebSocketTask?
  private var shuttingDown = false
  // Set while speaking the task's final result/error aloud, cleared once that utterance actually
  // finishes. Guards stop() below against the JS-triggered call that arrives almost immediately
  // after handleBridgeMessage forwards task_done/task_error to JS (see onTaskDone/onTaskError ->
  // resumeDirectSocket() -> BroBackground.stop() in app.js) — without this, that call would race
  // ahead of the native completion-triggered stop() and deactivate the audio session mid-utterance,
  // cutting the result off before you hear it.
  private var pendingFinalSpeech = false

  private let synthesizer = AVSpeechSynthesizer()
  private var pendingSpeechCompletion: (() -> Void)?

  private var audioEngine: AVAudioEngine?
  private var sttTask: URLSessionWebSocketTask?

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  // MARK: - Lifecycle (called by BroBackgroundPlugin)

  func start(token: String, apiBase: String) {
    NSLog("[BroBackground] start() — apiBase=\(apiBase)")
    self.token = token
    self.apiBase = apiBase
    shuttingDown = false

    // Only one AVAudioEngine can own the mic at a time — release WakeWordDetector's tap before
    // grabbing the session ourselves. Harmless no-op if it wasn't running (e.g. a task started
    // from the mic button, not a wake word).
    WakeWordDetector.shared.stop()

    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
      try session.setActive(true)
    } catch {
      NSLog("[BroBackground] failed to activate audio session: \(error)")
    }

    connectBridge()
  }

  func stop() {
    // Idempotency guard — this fires from two independent places for the same task-done event:
    // handleBridgeMessage() calls it directly the instant this service's own bridge socket sees
    // task_done/task_error, AND separately forwards that same event to JS (taskFinished), whose
    // onTaskDone/onTaskError -> resumeDirectSocket() calls BroBackground.stop() through the plugin
    // bridge right after. Without this guard both calls ran the full teardown+restart sequence,
    // spawning two parallel restartWakeWordDetector chains that fought each other for the same
    // AVAudioEngine — confirmed directly: duplicated "stop()"/retry log lines, and the restart
    // failing on every attempt regardless of delay, because it was never really a solo restart.
    guard !shuttingDown else {
      NSLog("[BroBackground] stop() — already stopping/stopped, ignoring duplicate call")
      return
    }
    guard !pendingFinalSpeech else {
      // The JS-triggered call above winning the race against our own completion-triggered one —
      // swallow it. The legitimate stop() still comes, once speak(...) below's completion fires.
      NSLog("[BroBackground] stop() — still speaking the final result, deferring")
      return
    }
    NSLog("[BroBackground] stop() — task ending, handing mic back to wake-word detector")
    shuttingDown = true
    bridgeTask?.cancel(with: .normalClosure, reason: nil)
    bridgeTask = nil
    stopListening()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    // Hand the mic back for the next "Hey Bro" — whether this task started from the wake word or
    // the mic button, listening for the next one resumes the moment this one's done. Not
    // synchronously, though: setActive(false) above returns immediately in Swift, but Core Audio's
    // hardware I/O teardown for the session we were just running (.playAndRecord/.voiceChat) isn't
    // instant — starting WakeWordDetector's engine (its own setCategory/.record + setActive(true))
    // too soon loses the race, failing with AUIOClient_StartIO error 'what' (2003329396). See
    // restartWakeWordDetector's backoff schedule for how much margin this actually needs.
    restartWakeWordDetector(attempt: 1) { [weak self] in self?.shuttingDown ?? false }
  }

  // See stop() above for why this is delayed/retried rather than called inline. Guarded on
  // shuttingDown still being true when the delay fires — if a new task started in the meantime
  // (mic button, or another wake word), start() already reclaimed the mic for it, and firing here
  // would yank it back out from under that task instead of the wake-word detector's own next-run.
  //
  // Backoff, not a flat retry: confirmed directly (real device logs) that a fixed 300ms x 3
  // (under 1s total) fails on every single attempt after the task ends by speaking its result —
  // AVSpeechSynthesizer's didFinish delegate firing doesn't mean the audio hardware it was using
  // is actually free yet, and that handoff gap runs noticeably longer than the plain-mic-capture
  // case this was first tuned against. Growing the delay (0.5/1/2/3.5s) gives real margin instead
  // of just hammering the same too-short wait harder.
  private static let restartDelays: [TimeInterval] = [0.5, 1.0, 2.0, 3.5]

  // shouldStillRestart is checked when the delay actually fires, not when scheduled — same
  // reasoning as the original task-only version: if a new task or a new enrollment started
  // during the delay window, whichever of those reclaimed the mic already owns it, and firing
  // here would yank it back out from under that new activity instead of the wake-word detector's
  // own next-run. Shared by two callers with different notions of "still valid to restart" —
  // stop() below (task lifecycle: still valid iff shuttingDown) and teardownEnrollmentCapture
  // (enrollment lifecycle: still valid iff no new enrollment has started) — rather than hardcoding
  // either one's specific flag here.
  private func restartWakeWordDetector(attempt: Int, shouldStillRestart: @escaping () -> Bool) {
    let delay = Self.restartDelays[min(attempt - 1, Self.restartDelays.count - 1)]
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
      guard let self, shouldStillRestart() else { return }
      do {
        try WakeWordDetector.shared.start()
      } catch {
        NSLog("[BroBackground] failed to restart wake-word detector (attempt \(attempt), delay \(delay)s): \(error)")
        if attempt < Self.restartDelays.count {
          self.restartWakeWordDetector(attempt: attempt + 1, shouldStillRestart: shouldStillRestart)
        } else {
          NSLog("[BroBackground] giving up on wake-word restart after \(attempt) attempts")
        }
      }
    }
  }

  // MARK: - Wake-word handoff

  /// Called by WakeWordPlugin the instant WakeWordDetector fires — entirely native, no JS round
  /// trip, so it works with the app backgrounded/screen off, not just foregrounded (a WKWebView
  /// that's actually suspended can't be relied on to run a JS listener promptly, or at all). Opens
  /// the bridge socket via the normal start(), asks what's up, and sends whatever's heard as a
  /// fresh start_task over that same socket — from there it's a completely normal task, so every
  /// ask_questions/confirm_action/task_done handler above already applies unchanged.
  func startFromWake(token: String, apiBase: String) {
    NSLog("[BroBackground] startFromWake() — wake word fired, handing off from WakeWordDetector")
    start(token: token, apiBase: apiBase)
    speakThenListen("Yeah?") { [weak self] transcript in
      guard let self else { return }
      let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        self.speak("Didn't catch that.") { self.stop() }
        return
      }
      self.sendStartTask(trimmed)
    }
  }

  private func sendStartTask(_ prompt: String) {
    guard let data = try? JSONSerialization.data(withJSONObject: ["type": "start_task", "prompt": prompt]),
          let text = String(data: data, encoding: .utf8) else { return }
    bridgeTask?.send(.string(text)) { _ in }
  }

  // MARK: - Bridge websocket

  private func connectBridge() {
    let wsBase = apiBase.replacingOccurrences(of: "^http", with: "ws", options: .regularExpression)
    guard let url = URL(string: "\(wsBase)/bridge?token=\(token)") else {
      NSLog("[BroBackground] connectBridge() — could not build a valid /bridge URL from apiBase=\(apiBase)")
      return
    }
    NSLog("[BroBackground] connecting bridge socket to \(url)")
    let task = urlSession.webSocketTask(with: url)
    bridgeTask = task
    task.resume()
    receiveBridgeMessage()
  }

  private func receiveBridgeMessage() {
    guard let task = bridgeTask else { return }
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        if case .string(let text) = message { self.handleBridgeMessage(text) }
        self.receiveBridgeMessage()
      case .failure(let error):
        // Mirrors app.js's own reconnect-on-close logic, just native. shuttingDown guards
        // against reconnecting after an intentional stop() from the plugin.
        if self.shuttingDown {
          NSLog("[BroBackground] bridge socket closed (shutting down, no reconnect)")
        } else {
          NSLog("[BroBackground] bridge socket dropped (\(error)) — reconnecting in 2s")
          DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
            if !self.shuttingDown { self.connectBridge() }
          }
        }
      }
    }
  }

  private func sendReply(id: String, payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: ["id": id, "payload": payload]),
          let text = String(data: data, encoding: .utf8) else { return }
    bridgeTask?.send(.string(text)) { _ in }
  }

  /// Called by BroBackgroundPlugin when JS resolves a wallet-type request it rendered itself.
  func replyFromPlugin(id: String, payload: [String: Any]) {
    sendReply(id: id, payload: payload)
  }

  private func handleBridgeMessage(_ text: String) {
    guard let data = text.data(using: .utf8),
          let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }

    guard let id = msg["id"] as? String else {
      let type = msg["type"] as? String
      NSLog("[BroBackground] bridge message: type=\(type ?? "?") (no id)")
      if type == "task_done" || type == "task_error" {
        BroBackgroundPlugin.forwardRaw(event: "taskFinished", jsonText: text)
        // result can occasionally be a non-string shape (agent.js's stop_task tool returns an
        // object) — same as app.js's own display path, fall back to something generic rather
        // than speaking nothing. Spoken before stop() (see pendingFinalSpeech above) so the
        // audio session doesn't get torn down mid-utterance.
        let spokenText = (msg["result"] as? String) ?? (msg["error"] as? String) ?? "Done."
        pendingFinalSpeech = true
        speak(spokenText) { [weak self] in
          self?.pendingFinalSpeech = false
          self?.stop()
        }
      }
      return
    }

    let type = msg["type"] as? String ?? ""
    let payload = msg["payload"] as? [String: Any] ?? [:]
    NSLog("[BroBackground] bridge message: type=\(type) id=\(id)")

    switch type {
    case "ask_questions": handleAskQuestions(id: id, payload: payload)
    case "confirm_action": handleConfirmAction(id: id, payload: payload)
    default: handleWalletMessage(id: id, type: type, payload: payload) // wallet_*, unlock_phone
    }
  }

  // MARK: - Voice loop: ask_user / request_confirmation

  private func handleAskQuestions(id: String, payload: [String: Any]) {
    let questions = (payload["questions"] as? [String]) ?? []
    let spoken = questions.joined(separator: ". ")
    speakThenListen(spoken.isEmpty ? "I have a question for you." : spoken) { transcript in
      // Simplification: a hands-free reply is one utterance. If the agent batched multiple
      // questions in one call (rare — see agent.js's system prompt, it asks one at a time in
      // practice) the same transcript is used for every slot rather than trying to split it.
      let answers = questions.isEmpty ? [transcript] : Array(repeating: transcript, count: questions.count)
      self.sendReply(id: id, payload: ["answers": answers])
    }
  }

  private func handleConfirmAction(id: String, payload: [String: Any]) {
    let summary = (payload["summary"] as? String) ?? ""
    speakThenListen("\(summary). Say yes or no.") { transcript in
      let normalized = transcript.lowercased()
      let yes = normalized.range(of: #"\b(yes|yeah|yep|sure|confirm|go ahead|do it|okay)\b"#, options: .regularExpression) != nil
      let no = normalized.range(of: #"\b(no|nope|cancel|don't|stop)\b"#, options: .regularExpression) != nil
      self.sendReply(id: id, payload: ["value": yes && !no])
    }
  }

  // MARK: - Wallet handoff: always needs the real app

  private func handleWalletMessage(id: String, type: String, payload: [String: Any]) {
    let prompt = walletPrompt(for: type)
    speak(prompt)
    let delivered = BroBackgroundPlugin.forwardBridgeMessage(id: id, type: type, payload: payload)
    if delivered {
      NSLog("[BroBackground] wallet message (\(type)) delivered live to foregrounded app")
    } else {
      // No JS listener attached (app not open) — cache it so app.js's consumePendingRequest()
      // picks it back up the moment the app opens, and let the notification carry the rest.
      NSLog("[BroBackground] wallet message (\(type)) — app not open, caching + notifying")
      cachePendingRequest(id: id, type: type, payload: payload)
      showNeedsAttentionNotification(prompt)
    }
  }

  private func walletPrompt(for type: String) -> String {
    switch type {
    case "wallet_pick_card", "wallet_collect_card":
      return "I need you to pick a card from your wallet. Open the Bro app."
    case "wallet_pick_login", "wallet_confirm_default_login", "wallet_collect_identity":
      return "I need you to pick your login in the app. Open Bro."
    case "unlock_phone":
      return "I need you to unlock your phone in the Bro app."
    default:
      return "I need you in the Bro app for a second."
    }
  }

  private func cachePendingRequest(id: String, type: String, payload: [String: Any]) {
    let defaults = UserDefaults.standard
    let payloadText = (try? JSONSerialization.data(withJSONObject: payload)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
    defaults.set(id, forKey: Self.pendingIdKey)
    defaults.set(type, forKey: Self.pendingTypeKey)
    defaults.set(payloadText, forKey: Self.pendingPayloadKey)
  }

  /// Reads back (and clears) a cached wallet request — called from BroBackgroundPlugin's
  /// consumePendingRequest(), which works even if this service instance isn't the one that
  /// originally cached it (UserDefaults persists across process restarts).
  static func consumePendingRequest() -> (id: String, type: String, payload: [String: Any])? {
    let defaults = UserDefaults.standard
    guard let id = defaults.string(forKey: pendingIdKey), let type = defaults.string(forKey: pendingTypeKey) else { return nil }
    let payloadText = defaults.string(forKey: pendingPayloadKey) ?? "{}"
    defaults.removeObject(forKey: pendingIdKey)
    defaults.removeObject(forKey: pendingTypeKey)
    defaults.removeObject(forKey: pendingPayloadKey)
    let payload = (payloadText.data(using: .utf8)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
    return (id, type, payload)
  }

  // MARK: - Speak (TTS) + listen (AVAudioEngine -> /stt)

  /// `then` (if given) fires via the delegate once speech actually finishes, not immediately —
  /// deactivating the audio session (e.g. in stop()) while an utterance is still mid-playback
  /// would cut it off.
  private func speak(_ text: String, then completion: (() -> Void)? = nil) {
    if let completion { pendingSpeechCompletion = completion }
    synthesizer.speak(AVSpeechUtterance(string: text))
  }

  private func speakThenListen(_ text: String, onResult: @escaping (String) -> Void) {
    speak(text) { [weak self] in self?.startListening(onResult: onResult) }
  }

  private func startListening(onResult: @escaping (String) -> Void) {
    let engine = AVAudioEngine()
    audioEngine = engine
    let inputNode = engine.inputNode
    let inputFormat = inputNode.inputFormat(forBus: 0)
    guard let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
          let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      onResult("")
      return
    }

    let wsBase = apiBase.replacingOccurrences(of: "^http", with: "ws", options: .regularExpression)
    guard let sttUrl = URL(string: "\(wsBase)/stt?token=\(token)&encoding=linear16&sample_rate=16000") else {
      onResult("")
      return
    }
    let task = urlSession.webSocketTask(with: sttUrl)
    sttTask = task
    task.resume()

    var finalTranscript = ""
    let finishLock = NSLock()
    var finished = false

    func stopAndReport() {
      finishLock.lock()
      if finished { finishLock.unlock(); return }
      finished = true
      finishLock.unlock()
      engine.stop()
      inputNode.removeTap(onBus: 0)
      self.audioEngine = nil
      task.cancel(with: .normalClosure, reason: nil)
      self.sttTask = nil
      DispatchQueue.main.async { onResult(finalTranscript) }
    }

    func receiveLoop() {
      task.receive { result in
        switch result {
        case .success(let message):
          if case .string(let text) = message,
             let data = text.data(using: .utf8),
             let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
             let channel = json["channel"] as? [String: Any],
             let alternatives = channel["alternatives"] as? [[String: Any]],
             let transcript = alternatives.first?["transcript"] as? String {
            let isFinal = json["is_final"] as? Bool ?? false
            let speechFinal = json["speech_final"] as? Bool ?? false
            if isFinal && !transcript.isEmpty {
              finalTranscript = finalTranscript.isEmpty ? transcript : "\(finalTranscript) \(transcript)"
            }
            if speechFinal { stopAndReport(); return }
          }
          receiveLoop()
        case .failure:
          stopAndReport()
        }
      }
    }
    receiveLoop()

    inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { buffer, _ in
      let ratio = targetFormat.sampleRate / inputFormat.sampleRate
      let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 16
      guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }
      var convError: NSError?
      // Same fix as WakeWordDetector's tap converter: without this guard, AVAudioConverter can
      // pull this block more than once per convert() call and get the identical buffer back
      // each time, duplicating audio into the output instead of erroring or stopping cleanly.
      var suppliedBuffer = false
      converter.convert(to: converted, error: &convError) { _, outStatus in
        if suppliedBuffer {
          outStatus.pointee = .noDataNow
          return nil
        }
        suppliedBuffer = true
        outStatus.pointee = .haveData
        return buffer
      }
      guard convError == nil, let channelData = converted.int16ChannelData else { return }
      let frameLength = Int(converted.frameLength)
      let data = Data(bytes: channelData[0], count: frameLength * MemoryLayout<Int16>.size)
      task.send(.data(data)) { _ in }
    }

    // Starting right after speak() finishes routinely fails with AUIOClient_StartIO error 'what'
    // (2003329396) — confirmed directly on-device, including on a first attempt with a totally
    // fresh engine (so not just an orphaned-resource issue — see WakeWordDetector.start()'s own
    // fix for that separate case). engine.reset() clears any stale internal node/format state
    // left over from the session's last configuration before asking it to claim the hardware
    // again; retrying with backoff on the SAME already-set-up engine/tap/websocket (rather than
    // tearing down and redoing that setup) covers the rest. Only truly gives up — reporting an
    // empty transcript via stopAndReport() — after exhausting every delay below.
    func attemptStart(remainingDelays: [TimeInterval]) {
      engine.reset()
      do {
        try engine.start()
      } catch {
        NSLog("[BroBackground] failed to start audio engine: \(error)")
        guard let delay = remainingDelays.first else {
          stopAndReport()
          return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
          attemptStart(remainingDelays: Array(remainingDelays.dropFirst()))
        }
        return
      }
      // Safety net — never listen forever if endpointing never fires (e.g. total silence). Must
      // clear server.js's 10s endpointing wait with real room left for actual speech before it,
      // not just barely exceed the pause itself. Only armed once the engine is actually running.
      DispatchQueue.main.asyncAfter(deadline: .now() + 30) { stopAndReport() }
    }
    attemptStart(remainingDelays: [0.5, 1.0, 2.0])
  }

  private func stopListening() {
    audioEngine?.stop()
    audioEngine?.inputNode.removeTap(onBus: 0)
    audioEngine = nil
    sttTask?.cancel(with: .normalClosure, reason: nil)
    sttTask = nil
  }

  // MARK: - Voice enrollment (voiceprints.js / server.js's /voiceprint)
  //
  // Deliberately separate from the /bridge-based task flow above (own engine/websocket
  // properties, own connect function) rather than reusing audioEngine/bridgeTask — enrollment
  // isn't a task and isn't tied to one being active, so sharing state with start()/stop() would
  // mean an enrollment session and a real task could stomp on each other if they ever overlapped.
  // Mirrors mans-best-friend's start-enrollment/finish-enrollment control-message protocol (that
  // repo's original voice design) but over its own dedicated socket instead of a shared
  // always-open audio stream — this app only ever opens a connection when it actually needs one.

  private var enrollmentEngine: AVAudioEngine?
  private var enrollmentTask: URLSessionWebSocketTask?

  func startEnrollment(token: String, apiBase: String) throws {
    self.token = token
    self.apiBase = apiBase

    // Only one AVAudioEngine can own the mic at a time — same reasoning as start() above. Added
    // late (after wake-word landed on this branch): this was never a problem while enrollment
    // only ever ran during first-launch onboarding, before wake-word was ever armed. Now that
    // there's a re-enrollment entry point reachable from main-screen — where wake-word is already
    // listening — skipping this would mean two engines fighting over the same input hardware, the
    // exact class of bug the AUIOClient_StartIO 'what' failures elsewhere in this file came from.
    WakeWordDetector.shared.stop()

    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.record, mode: .measurement, options: [.mixWithOthers])
    try session.setActive(true)

    let wsBase = apiBase.replacingOccurrences(of: "^http", with: "ws", options: .regularExpression)
    guard let url = URL(string: "\(wsBase)/voiceprint?token=\(token)") else {
      throw NSError(domain: "BroBackground", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid apiBase — could not build /voiceprint URL"])
    }
    let wsTask = urlSession.webSocketTask(with: url)
    enrollmentTask = wsTask
    wsTask.resume()
    receiveEnrollmentMessage()
    sendEnrollmentControl(["type": "start-enrollment"])

    let engine = AVAudioEngine()
    enrollmentEngine = engine
    let inputNode = engine.inputNode
    let inputFormat = inputNode.inputFormat(forBus: 0)
    guard let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
          let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      teardownEnrollmentCapture()
      throw NSError(domain: "BroBackground", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not create 16kHz mono audio converter"])
    }

    // Same tap/converter shape as startListening() above (and WakeWordDetector's, once that's
    // merged in) — one buffer per convert() call, guarded so AVAudioConverter can't re-pull and
    // duplicate it (see startListening()'s own comment on this exact bug for the full story).
    inputNode.installTap(onBus: 0, bufferSize: 1600, format: inputFormat) { [weak self] buffer, _ in
      guard let self else { return }
      let ratio = targetFormat.sampleRate / inputFormat.sampleRate
      let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 16
      guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }
      var convError: NSError?
      var suppliedBuffer = false
      converter.convert(to: converted, error: &convError) { _, outStatus in
        if suppliedBuffer {
          outStatus.pointee = .noDataNow
          return nil
        }
        suppliedBuffer = true
        outStatus.pointee = .haveData
        return buffer
      }
      guard convError == nil, let channelData = converted.int16ChannelData else { return }
      let frameLength = Int(converted.frameLength)
      let data = Data(bytes: channelData[0], count: frameLength * MemoryLayout<Int16>.size)
      self.enrollmentTask?.send(.data(data)) { _ in }
    }

    engine.prepare()
    // engine.reset() before starting: same reasoning as WakeWordDetector's own fix (once merged
    // in) — clears stale internal node/format state left over from whatever this session was
    // last configured for, rather than assuming a freshly-constructed AVAudioEngine has none.
    engine.reset()
    do {
      try engine.start()
    } catch {
      teardownEnrollmentCapture()
      throw error
    }
  }

  /// Tells the server recording is done and to average+save — actual teardown (engine/tap/
  /// session/socket) happens once enrollment-done/enrollment-error comes back over the socket
  /// (see handleEnrollmentMessage below), not here, so whatever's still in flight has a chance to
  /// actually reach the server before the connection closes under it.
  func finishEnrollment() {
    sendEnrollmentControl(["type": "finish-enrollment"])
  }

  /// Involuntary stop (app backgrounded mid-enrollment, user backs out) — unlike finishEnrollment,
  /// discards rather than asking the server to save whatever was captured so far.
  func cancelEnrollment() {
    teardownEnrollmentCapture()
    enrollmentTask?.cancel(with: .normalClosure, reason: nil)
    enrollmentTask = nil
  }

  private func teardownEnrollmentCapture() {
    enrollmentEngine?.stop()
    enrollmentEngine?.inputNode.removeTap(onBus: 0)
    enrollmentEngine = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    // Hand the mic back to the wake-word detector, same backoff-based handoff as stop() uses
    // after a task — enrollment uses the same .record/.measurement category WakeWordDetector
    // itself does (a smaller transition than a task's .playAndRecord/.voiceChat), but there's no
    // reason to assume that makes it immune to the same Core Audio settling race, so this stays
    // consistent rather than assuming it away untested. "Still valid" here means no *new*
    // enrollment has started during the delay — covers all three callers of this function
    // (finishEnrollment's success path, an error response, and cancelEnrollment) with one path.
    restartWakeWordDetector(attempt: 1) { [weak self] in self?.enrollmentEngine == nil }
  }

  private func sendEnrollmentControl(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj), let text = String(data: data, encoding: .utf8) else { return }
    enrollmentTask?.send(.string(text)) { _ in }
  }

  private func receiveEnrollmentMessage() {
    guard let task = enrollmentTask else { return }
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        if case .string(let text) = message { self.handleEnrollmentMessage(text) }
        self.receiveEnrollmentMessage()
      case .failure:
        break // socket closed/errored — nothing more to receive; capture was already torn down
              // by whichever of finishEnrollment/cancelEnrollment/an error response triggered this
      }
    }
  }

  // enrollment-progress forwards straight through as it arrives (app.js renders "N seconds
  // recorded so far" live); enrollment-done/enrollment-error both end the session, so both tear
  // down capture and close the socket the same way, just with a different event name.
  private func handleEnrollmentMessage(_ text: String) {
    guard let data = text.data(using: .utf8),
          let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let type = msg["type"] as? String else { return }

    switch type {
    case "enrollment-progress":
      BroBackgroundPlugin.forwardRaw(event: "enrollment-progress", jsonText: text)
    case "enrollment-done", "enrollment-error":
      teardownEnrollmentCapture()
      BroBackgroundPlugin.forwardRaw(event: type, jsonText: text)
      enrollmentTask?.cancel(with: .normalClosure, reason: nil)
      enrollmentTask = nil
    default:
      break
    }
  }

  // MARK: - Notifications

  private func showNeedsAttentionNotification(_ text: String) {
    let content = UNMutableNotificationContent()
    content.title = "Bro needs you"
    content.body = text
    content.sound = .default
    let request = UNNotificationRequest(identifier: "bro-needs-attention", content: content, trigger: nil)
    UNUserNotificationCenter.current().add(request)
  }
}

extension BroBackgroundService: AVSpeechSynthesizerDelegate {
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    let completion = pendingSpeechCompletion
    pendingSpeechCompletion = nil
    completion?()
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    let completion = pendingSpeechCompletion
    pendingSpeechCompletion = nil
    completion?()
  }
}
