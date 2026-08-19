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
    self.token = token
    self.apiBase = apiBase
    shuttingDown = false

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
    shuttingDown = true
    bridgeTask?.cancel(with: .normalClosure, reason: nil)
    bridgeTask = nil
    stopListening()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  // MARK: - Bridge websocket

  private func connectBridge() {
    let wsBase = apiBase.replacingOccurrences(of: "^http", with: "ws", options: .regularExpression)
    guard let url = URL(string: "\(wsBase)/bridge?token=\(token)") else { return }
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
      case .failure:
        // Mirrors app.js's own reconnect-on-close logic, just native. shuttingDown guards
        // against reconnecting after an intentional stop() from the plugin.
        if !self.shuttingDown {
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
      if type == "task_done" || type == "task_error" {
        BroBackgroundPlugin.forwardRaw(event: "taskFinished", jsonText: text)
        stop()
      }
      return
    }

    let type = msg["type"] as? String ?? ""
    let payload = msg["payload"] as? [String: Any] ?? [:]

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
    if !delivered {
      // No JS listener attached (app not open) — cache it so app.js's consumePendingRequest()
      // picks it back up the moment the app opens, and let the notification carry the rest.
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

  private func speak(_ text: String) {
    let utterance = AVSpeechUtterance(string: text)
    synthesizer.speak(utterance)
  }

  private func speakThenListen(_ text: String, onResult: @escaping (String) -> Void) {
    pendingSpeechCompletion = { [weak self] in self?.startListening(onResult: onResult) }
    synthesizer.speak(AVSpeechUtterance(string: text))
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
      converter.convert(to: converted, error: &convError) { _, outStatus in
        outStatus.pointee = .haveData
        return buffer
      }
      guard convError == nil, let channelData = converted.int16ChannelData else { return }
      let frameLength = Int(converted.frameLength)
      let data = Data(bytes: channelData[0], count: frameLength * MemoryLayout<Int16>.size)
      task.send(.data(data)) { _ in }
    }

    do {
      try engine.start()
    } catch {
      NSLog("[BroBackground] failed to start audio engine: \(error)")
      stopAndReport()
      return
    }

    // Safety net — never listen forever if endpointing never fires (e.g. total silence).
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { stopAndReport() }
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
