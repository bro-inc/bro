import Foundation
import AVFoundation
import UserNotifications

/// The single, always-alive owner of the /bridge websocket for the WHOLE app session — started
/// once at app launch (see WakeWordPlugin.start()) and never fully torn down again until listening
/// is explicitly disarmed (shutdown()). Direct Swift counterpart of BroBackgroundService.kt
/// (Android) — see that file for the fuller design notes; this mirrors it function-for-function.
/// This service spends most of its life idle (SharedMicInput + ProximityGate own the mic, the
/// server knows via client_idle it's safe to speak up unprompted — see enterIdle()) and only
/// actively listens for the duration of one real conversation, returning to idle afterward rather
/// than stopping. `history`/pending callbacks persist across the whole session.
///
/// No wake word anymore — mic capture and the one /stt connection run continuously for the whole
/// app session (see startContinuousListening); ProximityGate's near/far verdict, computed live off
/// SharedMicInput's real stereo feed, is what actually gates whether a chunk's audio reaches
/// Deepgram at all. WakeWordDetector/WakeWordPlugin stay in the tree (their JS call sites are
/// unchanged — WakeWord.start() is still what arms this service) but nothing routes real audio
/// through the detector anymore; see WakeWordPlugin's own comment.
///
/// Anything wallet-related (wallet_pick_card, wallet_collect_identity, etc.) is deliberately NOT
/// handled hands-free here — that always needs the real app open. If the app is in the foreground
/// when one arrives, it's forwarded live to BroBackgroundPlugin, which hands it to app.js's
/// existing sheet UI exactly as before. If the app isn't open, this speaks a short "open the app"
/// prompt, posts a local notification, and caches the request (UserDefaults, survives the app
/// being killed) so app.js can pick it back up the moment it opens.
final class BroBackgroundService: NSObject {

  static let shared = BroBackgroundService()

  private static let pendingIdKey = "bro_pending_id"
  private static let pendingTypeKey = "bro_pending_type"
  private static let pendingPayloadKey = "bro_pending_payload"

  // Same literal as agent.js's exported NOT_FOR_ME — kept as a plain string constant, same
  // tradeoff the Android/web clients already accept (no shared import across this language
  // boundary; has to be kept in sync by hand).
  private static let notForMe = "NOT_FOR_ME"
  private static let prerollChunks = 8 // 640ms of pre-roll (8 * 80ms chunks) — see prerollBuffer's own comment.

  private var apiBase = ""
  private var token = ""
  private var urlSession = URLSession(configuration: .default)
  private var bridgeTask: URLSessionWebSocketTask?
  private var shuttingDown = false

  // Two independent switches, both set from JS (BroBackground.setTextMode/setHandsOff) — mirrors
  // BroBackgroundService.kt's own textMode/handsOff exactly (see that file's header for the
  // OUTPUT/INPUT split). Touched from a handful of call sites across this file's mixed queues
  // (bridge/stt websocket callbacks, the main queue, AVFoundation's own tap/notification queues) —
  // same @Volatile-for-visibility-not-atomicity guarantee the Kotlin original relies on, not
  // stricter; nothing here needs a lock, only for a write to become visible to the next read.
  private var textMode = true
  private var handsOff = false
  func setTextMode(_ on: Bool) { textMode = on; remoteLog("textMode = \(on)") }
  func setHandsOff(_ on: Bool) { handsOff = on; remoteLog("handsOff = \(on)") }

  private var isIdle = true
  private var assistantSpeaking = false
  private var pendingProactive: [String: Any]?
  private var pendingReplyShots: [String: Any]?

  private var history: [[String: Any]] = []
  private var pendingMainAgentCallbacks: [String: ([String: Any]) -> Void] = [:]

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  // MARK: - Lifecycle (called by WakeWordPlugin/BroBackgroundPlugin)

  /// Called once from WakeWordPlugin.start() (app launch) — starts this service as a session-long
  /// presence, exactly like the browser client's own always-open bridge socket. Idempotent — a
  /// second call while already connected is a no-op, same as Android re-delivering onStartCommand
  /// to an already-running instance.
  func startIdle(token: String, apiBase: String) {
    let alreadyConnected = bridgeTask != nil
    self.token = token
    self.apiBase = apiBase
    shuttingDown = false
    if alreadyConnected { return }

    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
      try session.setActive(true)
      try SharedMicInput.shared.startIfNeeded()
    } catch {
      remoteLog("startIdle: failed to start mic/audio session", error)
    }
    startContinuousListening()
    connectBridge()
  }

  /// Called from WakeWordPlugin.stop() — a real, final shutdown (signed out, listening disarmed
  /// entirely), as opposed to just going idle between conversations.
  func shutdown() {
    shuttingDown = true
    bridgeTask?.cancel(with: .normalClosure, reason: nil)
    bridgeTask = nil
    SharedMicInput.shared.stopCapture()
    sttWs?.cancel(with: .normalClosure, reason: nil)
    sttWs = nil
    pendingMainAgentCallbacks.removeAll()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  // MARK: - Bridge websocket

  private func connectBridge() {
    let wsBase = apiBase.replacingOccurrences(of: "^http", with: "ws", options: .regularExpression)
    guard let url = URL(string: "\(wsBase)/bridge?token=\(token)") else {
      remoteLog("connectBridge() — could not build a valid /bridge URL from apiBase=\(apiBase)")
      return
    }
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
        if self.shuttingDown {
          self.remoteLog("bridge socket closed (shutting down, no reconnect)")
        } else {
          self.remoteLog("bridge socket dropped — reconnecting in 2s")
          DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
            if !self.shuttingDown { self.connectBridge() }
          }
        }
      }
      // Only re-enter idle on a fresh connect if nothing's actively happening — a reconnect
      // landing mid-conversation shouldn't yank state out from under a live listen.
      if self.isIdle { self.enterIdle() }
    }
  }

  // MARK: - Idle <-> active conversation state

  /// Enter (or re-enter) idle — nothing is actively being processed right now. Listening itself
  /// never stops (see startContinuousListening) — this is purely state/server-side bookkeeping.
  /// The server knows via client_idle that it's safe to speak up unprompted the moment something
  /// needs the user — same gate agent.js's maybeSurfaceNow checks. Safe to call repeatedly.
  private func enterIdle() {
    isIdle = true
    guard let data = try? JSONSerialization.data(withJSONObject: ["type": "client_idle"]),
          let text = String(data: data, encoding: .utf8) else { return }
    bridgeTask?.send(.string(text)) { _ in }
  }

  private func enterActive() {
    isIdle = false
  }

  private func handleBridgeMessage(_ text: String) {
    guard let data = text.data(using: .utf8),
          let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
    let type = msg["type"] as? String ?? ""

    if type == "task_working" { return } // purely informational status ping; nothing to do natively

    // Live browser-view — a thread's cloud browser opened/paused/resumed/closed. Forwarded
    // straight to JS to render (or update) an embedded stream card. Never spoken.
    if type == "browser_view" {
      _ = BroBackgroundPlugin.forwardRaw(event: "browserView", jsonText: text)
      return
    }

    guard let id = msg["id"] as? String else {
      // No id -> a proactive main_reply/main_reply_error (a background task checking in
      // unprompted). Defer it if the user is actively mid-turn or the assistant is still
      // speaking; otherwise handle it right now.
      if type == "main_reply" || type == "main_reply_error" {
        if !pendingMainAgentCallbacks.isEmpty || assistantSpeaking {
          pendingProactive = msg
          remoteLog("deferring proactive push — holding until the current turn ends")
        } else {
          enterActive()
          handleProactivePush(msg)
        }
      }
      return
    }

    if type == "main_reply" || type == "main_reply_error" {
      // A reply to a user_message THIS service sent — route to whichever handler is waiting on
      // this exact id.
      let callback = pendingMainAgentCallbacks.removeValue(forKey: id)
      callback?(msg)
      return
    }

    // Anything else with an id (wallet_pick_card, wallet_collect_identity, etc.) is an unprompted
    // request from bridge.js's own request() — always needs the real app open.
    let payload = msg["payload"] as? [String: Any] ?? [:]
    handleWalletMessage(id: id, type: type, payload: payload)
  }

  // MARK: - The conversation loop: always-on mic, proximity as a send-time gate ------------------
  // Direct counterpart of BroBackgroundService.kt's own conversation loop — see that file for the
  // fuller design reasoning (why proximity gates the audio Deepgram RECEIVES, at capture time,
  // rather than filtering its output after the fact; why a checkpoint fires immediately on
  // is_final without pausing the mic; why cancellation happens on interim, not just on a new
  // dispatch).

  private var sttWs: URLSessionWebSocketTask?
  private var transcript = ""
  private var consideredStart = 0 // String.Index offset tracked as a UTF-16 count, see transcriptSuffix()
  private var lastCheckpointedText = ""
  private var checkpointGen = 0
  private var inFlightCheckpointId: String?
  private var ttsMuted = false
  private var checkpointLocked = false
  private var prerollBuffer: [Data] = []
  private var wasSendingRealAudio = false

  /// Called once at service startup — opens the one /stt connection this whole app session uses
  /// and points SharedMicInput's already-running mic at it. Never reopened, never torn down
  /// (short of the connection itself failing).
  private func startContinuousListening() {
    let wsBase = apiBase.replacingOccurrences(of: "^http", with: "ws", options: .regularExpression)
    guard let url = URL(string: "\(wsBase)/stt?token=\(token)&encoding=linear16&sample_rate=16000") else { return }
    let task = urlSession.webSocketTask(with: url)
    sttWs = task
    task.resume()
    receiveSttMessage()

    // ALWAYS send something, every chunk — see BroBackgroundService.kt's own comment for the two
    // confirmed reasons (Deepgram's own no-data timeout, and a post-hoc near/far filter's real
    // race with finalization lag). Real audio when near+handsOff+not TTS-muted; silence otherwise.
    SharedMicInput.shared.startCapture { [weak self] samples in
      guard let self else { return }
      let sendReal = !self.ttsMuted && self.handsOff && ProximityGate.shared.isNearOrRecent
      let pcm = Self.toPcm16(samples)
      if sendReal {
        if !self.wasSendingRealAudio {
          // Gate just opened — flush the real audio buffered during the ramp-up before NEAR
          // caught up, so the actual lead-in words aren't lost to detection lag.
          for chunk in self.prerollBuffer { task.send(.data(chunk)) { _ in } }
          self.prerollBuffer.removeAll()
        }
        task.send(.data(pcm)) { _ in }
      } else {
        if !self.ttsMuted {
          self.prerollBuffer.append(pcm)
          while self.prerollBuffer.count > Self.prerollChunks { self.prerollBuffer.removeFirst() }
        } else {
          self.prerollBuffer.removeAll()
        }
        task.send(.data(Data(count: samples.count * 2))) { _ in } // silence, same byte length
      }
      self.wasSendingRealAudio = sendReal
    }
  }

  private func receiveSttMessage() {
    guard let task = sttWs else { return }
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        if case .string(let text) = message { self.handleSttMessage(text) }
        self.receiveSttMessage()
      case .failure(let error):
        self.remoteLog("stt connection failed — retrying in 2s", error)
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
          if !self.shuttingDown { self.startContinuousListening() }
        }
      }
    }
  }

  private static func toPcm16(_ samples: [Int16]) -> Data {
    var data = Data(capacity: samples.count * 2)
    for s in samples {
      data.append(UInt8(truncatingIfNeeded: s))
      data.append(UInt8(truncatingIfNeeded: Int(s) >> 8))
    }
    return data
  }

  private func handleSttMessage(_ text: String) {
    guard handsOff else { return } // hands-off is disabled — the mic path is inert
    guard let data = text.data(using: .utf8),
          let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let channel = msg["channel"] as? [String: Any],
          let alternatives = channel["alternatives"] as? [[String: Any]],
          let piece = alternatives.first?["transcript"] as? String else { return }
    let isFinal = msg["is_final"] as? Bool ?? false

    if !piece.isEmpty {
      if transcript.isEmpty { transcript = piece } else if isFinal { transcript += " \(piece)" }
      pushTranscriptUi(active: true, text: transcriptSuffix())
    }

    // The instant ANY new speech arrives — interim or final — while a checkpoint is still just
    // awaiting its reply, kill it right there. See BroBackgroundService.kt's own comment for the
    // exact bug this prevents.
    if !piece.isEmpty { cancelInFlightCheckpoint() }

    if isFinal {
      let candidateText = transcriptSuffix().trimmingCharacters(in: .whitespacesAndNewlines)
      if candidateText.isEmpty || candidateText == lastCheckpointedText { return }
      _ = BroBackgroundPlugin.forwardRaw(event: "userText", jsonText: "{\"text\":\(jsonString(candidateText))}")
      dispatchCheckpoint(candidateText)
    }
  }

  private func transcriptSuffix() -> String {
    let idx = transcript.index(transcript.startIndex, offsetBy: min(consideredStart, transcript.count))
    return String(transcript[idx...])
  }

  private func jsonString(_ s: String) -> String {
    (try? String(data: JSONSerialization.data(withJSONObject: [s]), encoding: .utf8).map { String($0.dropFirst().dropLast()) }) ?? "\"\""
  }

  private func cancelInFlightCheckpoint() {
    guard !checkpointLocked else { return }
    guard let staleId = inFlightCheckpointId else { return }
    checkpointGen += 1
    if let data = try? JSONSerialization.data(withJSONObject: ["type": "cancel_user_message", "id": staleId]),
       let text = String(data: data, encoding: .utf8) {
      bridgeTask?.send(.string(text)) { _ in }
    }
    pendingMainAgentCallbacks.removeValue(forKey: staleId)
    inFlightCheckpointId = nil
  }

  private func dispatchCheckpoint(_ candidateText: String) {
    guard !checkpointLocked else { return } // a reply is already committed and being spoken
    guard !candidateText.isEmpty, candidateText != lastCheckpointedText else { return }
    remoteLog("checkpoint dispatched: \"\(candidateText)\"")
    lastCheckpointedText = candidateText
    cancelInFlightCheckpoint() // supersede whatever's still awaiting a reply, if anything
    checkpointGen += 1
    let myGen = checkpointGen

    if isIdle { enterActive() }
    let id = UUID().uuidString
    inFlightCheckpointId = id
    pendingMainAgentCallbacks[id] = { [weak self] reply in self?.handleCheckpointReply(myGen: myGen, userText: candidateText, msg: reply) }
    let msg: [String: Any] = ["type": "user_message", "id": id, "text": candidateText, "history": history, "directednessCheckNeeded": false]
    if let data = try? JSONSerialization.data(withJSONObject: msg), let text = String(data: data, encoding: .utf8) {
      bridgeTask?.send(.string(text)) { _ in }
    }
  }

  /// `myGen` is checked against the CURRENT checkpointGen — if a newer checkpoint has been
  /// dispatched since, this reply is moot and gets silently discarded.
  private func handleCheckpointReply(myGen: Int, userText: String, msg: [String: Any]) {
    guard myGen == checkpointGen else {
      remoteLog("checkpoint superseded — you kept talking, discarding this reply")
      return
    }
    inFlightCheckpointId = nil

    if (msg["type"] as? String) == "main_reply_error" {
      let err = msg["error"] as? String ?? "something went wrong"
      consideredStart = transcript.count
      checkpointLocked = true
      speak("Something went wrong: \(err)") { [weak self] in self?.finishTurn() }
      return
    }

    let replyText = msg["reply"] as? String ?? ""
    if replyText.trimmingCharacters(in: .whitespacesAndNewlines) == Self.notForMe {
      remoteLog("main agent judged this wasn't directed at it — staying silent, still listening")
      consideredStart = transcript.count
      pushTranscriptUi(active: true, text: "")
      finishTurn()
      return
    }

    consideredStart = transcript.count
    if replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      history.append(["role": "user", "content": userText])
      finishTurn()
      return
    }
    checkpointLocked = true
    pendingReplyShots = msg["shots"] as? [String: Any]
    speak(replyText) { [weak self] in
      guard let self else { return }
      self.history.append(["role": "user", "content": userText])
      self.history.append(["role": "assistant", "content": replyText])
      self.finishTurn()
    }
  }

  /// A background task's own question/result, arriving with nothing said to prompt it.
  private func handleProactivePush(_ msg: [String: Any]) {
    if (msg["type"] as? String) == "main_reply_error" {
      let err = msg["error"] as? String ?? "something went wrong"
      checkpointLocked = true
      speak("Something went wrong: \(err)") { [weak self] in self?.finishTurn() }
      return
    }
    let replyText = msg["reply"] as? String ?? ""
    if replyText.trimmingCharacters(in: .whitespacesAndNewlines) == Self.notForMe { finishTurn(); return }
    if replyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { finishTurn(); return }
    checkpointLocked = true
    pendingReplyShots = msg["shots"] as? [String: Any]
    speak(replyText) { [weak self] in
      guard let self else { return }
      self.history.append(["role": "assistant", "content": replyText])
      self.finishTurn()
    }
  }

  private func finishTurn() {
    transcript = ""
    consideredStart = 0
    checkpointLocked = false
    goIdleOrDeliverPending()
  }

  private func pushTranscriptUi(active: Bool, text: String) {
    let payload: [String: Any] = ["active": active, "text": text]
    if let data = try? JSONSerialization.data(withJSONObject: payload), let json = String(data: data, encoding: .utf8) {
      _ = BroBackgroundPlugin.forwardRaw(event: "transcript", jsonText: json)
    }
  }

  private func goIdleOrDeliverPending() {
    if let next = pendingProactive {
      pendingProactive = nil
      remoteLog("turn ended — delivering held proactive push")
      enterActive()
      handleProactivePush(next)
      return
    }
    pushTranscriptUi(active: false, text: "")
    enterIdle()
  }

  // MARK: - JS entry points (BroBackgroundPlugin)

  private func sendReply(id: String, payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: ["id": id, "payload": payload]),
          let text = String(data: data, encoding: .utf8) else { return }
    bridgeTask?.send(.string(text)) { _ in }
  }

  func replyFromPlugin(id: String, payload: [String: Any]) {
    sendReply(id: id, payload: payload)
  }

  /// Chat-bar entry point — a typed message is really just another way of producing a
  /// candidateText for dispatchCheckpoint. Posted onto the main queue, same reasoning as Android's
  /// own Handler(mainLooper).post: dispatchCheckpoint's mutable state has no locking of its own.
  func sendUserMessageFromJs(_ text: String) {
    DispatchQueue.main.async { [weak self] in self?.dispatchCheckpoint(text) }
  }

  func sendTypingFromJs() {
    if let data = try? JSONSerialization.data(withJSONObject: ["type": "typing"]), let text = String(data: data, encoding: .utf8) {
      bridgeTask?.send(.string(text)) { _ in }
    }
  }

  func stopThreadFromJs(_ taskId: String) {
    if let data = try? JSONSerialization.data(withJSONObject: ["type": "stop_thread", "taskId": taskId]), let text = String(data: data, encoding: .utf8) {
      bridgeTask?.send(.string(text)) { _ in }
    }
  }

  // MARK: - Wallet handoff: always needs the real app

  private func handleWalletMessage(id: String, type: String, payload: [String: Any]) {
    // wallet_save_card is the one wallet_* message that's genuinely silent — CardVaultPlugin's
    // addCard needs no biometric/UI at all, it's just persisting a card that already, definitely
    // worked a moment ago. Best effort only, no cache-and-notify fallback.
    if type == "wallet_save_card" {
      _ = BroBackgroundPlugin.forwardBridgeMessage(id: id, type: type, payload: payload)
      return
    }
    let prompt = walletPrompt(for: type)
    let delivered = BroBackgroundPlugin.forwardBridgeMessage(id: id, type: type, payload: payload)
    if !delivered {
      cachePendingRequest(id: id, type: type, payload: payload)
      speak(prompt)
      showNeedsAttentionNotification(prompt)
    }
  }

  private func walletPrompt(for type: String) -> String {
    switch type {
    case "wallet_pick_card", "wallet_collect_card":
      return "I need you to pick a card from your wallet. Open the Bro app."
    case "wallet_pick_login", "wallet_confirm_default_login", "wallet_collect_identity":
      return "I need you to pick your login in the app. Open Bro."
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

  static func consumePendingRequest() -> (id: String, type: String, payload: [String: Any])? {
    let defaults = UserDefaults.standard
    guard let id = defaults.string(forKey: pendingIdKey), let type = defaults.string(forKey: pendingTypeKey) else { return nil }
    let payloadText = defaults.string(forKey: pendingPayloadKey) ?? "{}"
    defaults.removeObject(forKey: pendingIdKey)
    defaults.removeObject(forKey: pendingTypeKey)
    defaults.removeObject(forKey: pendingPayloadKey)
    let payload = payloadText.data(using: .utf8).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
    return (id, type, payload)
  }

  // MARK: - Speak (TTS): Fish Audio streamed via AVPlayer, on-device fallback -------------------

  private let synthesizer = AVSpeechSynthesizer()
  private var pendingSpeechCompletion: (() -> Void)?
  private var ttsPlayer: AVPlayer?
  private var ttsLoader: TtsStreamingLoader?
  private var ttsEndObserver: NSObjectProtocol?
  private var ttsFailObserver: NSObjectProtocol?
  private var ttsStatusObservation: NSKeyValueObservation?

  private func speak(_ text: String, then completion: (() -> Void)? = nil) {
    let agentTextPayload: [String: Any] = pendingReplyShots.map { ["text": text, "shots": $0] } ?? ["text": text]
    pendingReplyShots = nil
    if let data = try? JSONSerialization.data(withJSONObject: agentTextPayload), let json = String(data: data, encoding: .utf8) {
      _ = BroBackgroundPlugin.forwardRaw(event: "agentText", jsonText: json)
    }

    let foregrounded = BroBackgroundPlugin.isForegrounded()
    let shouldSpeak = (!textMode || !foregrounded) && (handsOff || foregrounded)
    guard shouldSpeak else { completion?(); return }

    ttsMuted = true
    fetchAndPlayFishTts(text) { [weak self] in
      self?.ttsMuted = false
      completion?()
    }
  }

  /// POSTs to server.js's /tts (Fish Audio proxy) and plays the reply as bytes ARRIVE via
  /// TtsStreamingLoader — see that file for why this needs a custom AVAssetResourceLoaderDelegate
  /// at all (AVPlayer has no first-class "POST with a JSON body" concept).
  private func fetchAndPlayFishTts(_ text: String, onDone: (() -> Void)?) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      guard let ttsURL = URL(string: "\(self.apiBase)/tts"),
            var components = URLComponents(url: ttsURL, resolvingAgainstBaseURL: false) else {
        self.speakSystemTts(text, onDone)
        return
      }
      var req = URLRequest(url: ttsURL)
      req.httpMethod = "POST"
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try? JSONSerialization.data(withJSONObject: ["token": self.token, "text": text])

      let loader = TtsStreamingLoader(request: req)
      self.ttsLoader = loader
      components.scheme = TtsStreamingLoader.scheme
      guard let loaderURL = components.url else { self.speakSystemTts(text, onDone); return }
      let asset = AVURLAsset(url: loaderURL)
      asset.resourceLoader.setDelegate(loader, queue: DispatchQueue(label: "com.akshat.bro.tts-loader"))
      let item = AVPlayerItem(asset: asset)
      let player = AVPlayer(playerItem: item)
      self.ttsPlayer = player

      func cleanup() {
        guard self.ttsPlayer === player else { return } // a newer utterance already replaced/cleaned this one up
        self.assistantSpeaking = false
        self.ttsPlayer = nil
        self.ttsLoader?.invalidate()
        self.ttsLoader = nil
        if let o = self.ttsEndObserver { NotificationCenter.default.removeObserver(o) }
        if let o = self.ttsFailObserver { NotificationCenter.default.removeObserver(o) }
        self.ttsEndObserver = nil
        self.ttsFailObserver = nil
        self.ttsStatusObservation = nil
      }
      func finish() { cleanup(); onDone?() }
      func fallback() { cleanup(); self.speakSystemTts(text, onDone) }

      self.ttsEndObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { _ in finish() }
      self.ttsFailObserver = NotificationCenter.default.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { _ in fallback() }
      self.ttsStatusObservation = item.observe(\.status, options: [.new]) { item, _ in
        if item.status == .failed {
          self.remoteLog("AVPlayerItem failed: \(item.error?.localizedDescription ?? "?")")
          fallback()
        }
      }

      self.assistantSpeaking = true
      player.play()
    }
  }

  private func speakSystemTts(_ text: String, _ onDone: (() -> Void)?) {
    pendingSpeechCompletion = onDone
    assistantSpeaking = true
    synthesizer.speak(AVSpeechUtterance(string: text))
  }

  // MARK: - Logging

  /// Native-side counterpart of ui/text/app.js's own remoteLog — POSTs to server.js's /log so this
  /// service's events land in diag.log too, not just Xcode's console.
  func remoteLog(_ message: String, _ error: Error? = nil) {
    if let error { NSLog("[BroBackground] \(message) — \(error)") } else { NSLog("[BroBackground] \(message)") }
    guard !apiBase.isEmpty, let url = URL(string: "\(apiBase)/log") else { return }
    let full = error != nil ? "\(message) — \(error!)" : message
    var req = URLRequest(url: url)
    req.httpMethod = "POST"
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.httpBody = try? JSONSerialization.data(withJSONObject: ["message": "[native] \(full)"])
    urlSession.dataTask(with: req).resume()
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
    assistantSpeaking = false
    let completion = pendingSpeechCompletion
    pendingSpeechCompletion = nil
    completion?()
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    assistantSpeaking = false
    let completion = pendingSpeechCompletion
    pendingSpeechCompletion = nil
    completion?()
  }
}
