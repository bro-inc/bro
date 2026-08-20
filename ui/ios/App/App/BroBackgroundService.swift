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
  // resumeDirectSocket() -> BroBackground.stop() in app.js). Originally this was to stop that call
  // from deactivating the audio session mid-utterance and cutting the result off — that specific
  // risk is gone now that stop() no longer deactivates the session at all (see stop() below), but
  // the guard still earns its keep for a different reason: without it, stop() would re-arm
  // wake-word listening WHILE the final result is still being spoken, and the mic would pick up
  // the assistant's own TTS output as live audio for the wake-word model to process — noisy at
  // best, a spurious self-trigger at worst.
  private var pendingFinalSpeech = false

  private let synthesizer = AVSpeechSynthesizer()
  private var pendingSpeechCompletion: (() -> Void)?

  // No longer owns an AVAudioEngine — SharedMicInput.shared owns the one engine for the app's
  // whole lifetime now (see that file's header for why). sttTask is still this class's own, since
  // it's a websocket, not audio hardware.
  private var sttTask: URLSessionWebSocketTask?

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  // MARK: - Lifecycle (called by BroBackgroundPlugin)

  // sessionReady fires once SharedMicInput's engine is confirmed running (or once the one-time
  // start attempt has failed and given up) — startFromWake() below needs this so it doesn't
  // speak/listen before the mic is real, but connectBridge() doesn't (a websocket doesn't need
  // the mic), so that still happens immediately rather than waiting on this too.
  func start(token: String, apiBase: String, sessionReady: (() -> Void)? = nil) {
    NSLog("[BroBackground] start() — apiBase=\(apiBase)")
    self.token = token
    self.apiBase = apiBase
    shuttingDown = false

    // Stop being wake-word's active consumer for the duration of this task — including while
    // TTS is about to speak, so the mic doesn't feed the assistant's own "Yeah?" back into the
    // wake-word model. No audio hardware operation happens here anymore (see WakeWordDetector.stop()
    // and SharedMicInput's header) — this is just a mode flag, so it can't fail or race the way
    // the old per-cycle engine restart could.
    WakeWordDetector.shared.stop()
    SharedMicInput.shared.setMode(.idle)

    do {
      // No-op past the very first call in the app's lifetime — see SharedMicInput's header for
      // why this replaced the old activateSession()/retry-with-backoff dance entirely: there's
      // no repeated "reactivate the session" operation left to retry, so there's nothing left
      // that can fail the way it used to.
      try SharedMicInput.shared.startIfNeeded()
      sessionReady?()
    } catch {
      NSLog("[BroBackground] failed to start shared mic input: \(error)")
      sessionReady?() // still let the caller proceed rather than getting stuck silent forever
    }
    connectBridge()
  }

  func stop() {
    // Idempotency guard — this fires from two independent places for the same task-done event:
    // handleBridgeMessage() calls it directly the instant this service's own bridge socket sees
    // task_done/task_error, AND separately forwards that same event to JS (taskFinished), whose
    // onTaskDone/onTaskError -> resumeDirectSocket() calls BroBackground.stop() through the plugin
    // bridge right after. Without this guard both calls would run the teardown+re-arm sequence
    // twice — harmless in the new design (re-arming wake-word is idempotent, see
    // WakeWordDetector.start()'s own guard), but there's no reason to do the work twice either.
    guard !shuttingDown else {
      NSLog("[BroBackground] stop() — already stopping/stopped, ignoring duplicate call")
      return
    }
    guard !pendingFinalSpeech else {
      // The JS-triggered call above winning the race against our own completion-triggered one —
      // swallow it. The legitimate stop() still comes, once speak(...) below's completion fires.
      // See pendingFinalSpeech's own property comment for why this still matters even though the
      // original "cuts off mid-utterance" risk is gone.
      NSLog("[BroBackground] stop() — still speaking the final result, deferring")
      return
    }
    NSLog("[BroBackground] stop() — task ending, handing mic back to wake-word detector")
    shuttingDown = true
    bridgeTask?.cancel(with: .normalClosure, reason: nil)
    bridgeTask = nil
    stopListening()
    // Re-arm wake-word listening — instant now, not a retried hardware operation: the shared
    // engine never stopped, this just switches SharedMicInput's mode back to .wakeWord. Confirmed
    // directly this is the actual fix for the "sometimes just doesn't come back" bug the old
    // backoff/last-resort-retry machinery here was working around without ever fully solving.
    do {
      try WakeWordDetector.shared.start()
    } catch {
      NSLog("[BroBackground] failed to re-arm wake-word after task: \(error)")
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
    start(token: token, apiBase: apiBase) { [weak self] in
      guard let self else { return }
      self.speakThenListen("Yeah?") { [weak self] transcript in
        guard let self else { return }
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
          self.speak("Didn't catch that.") { self.stop() }
          return
        }
        self.sendStartTask(trimmed)
      }
    }
  }

  private func sendStartTask(_ prompt: String) {
    guard let data = try? JSONSerialization.data(withJSONObject: ["type": "start_task", "prompt": prompt]),
          let text = String(data: data, encoding: .utf8) else { return }
    bridgeTask?.send(.string(text)) { _ in }
  }

  // How long the user has to reply directly to the final result — WITHOUT saying the wake word
  // again — before the mic falls back to normal wake-word listening. By request: the final
  // result often itself asks a follow-up ("...was that a test, or is there something else you're
  // after?"), and previously there was no window at all to just answer it — stop() ran right
  // after speaking, straight back to needing "hey jarvis" again for even an immediate reply.
  // Kept shorter than the ~30s a DIRECT ask_questions/confirm_action gets (see startListening's
  // timeout param below) — those are explicit questions the user knows they need to answer; this
  // is a much lower-key, easy-to-miss window, so erring short keeps a genuine "no follow-up" case
  // from leaving the mic tied up in capture mode for no reason.
  private static let followUpWindowSeconds: TimeInterval = 8.0

  private func listenForFollowUp() {
    startListening(timeout: Self.followUpWindowSeconds) { [weak self] transcript in
      guard let self else { return }
      self.pendingFinalSpeech = false
      let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        self.stop() // nothing said in the window — back to needing the wake word
        return
      }
      // Treat it as a new message in the same ongoing conversation, same bridge socket, no new
      // wake-word trigger needed — the same handoff shape as the initial "Yeah?" -> first request.
      // Caveat: like that initial handoff, this doesn't carry conversation history into the new
      // start_task (server.js's legacy start_task path doesn't accept any yet — see its own
      // comment) — the follow-up genuinely gets heard and acted on without repeating the wake
      // word, but the sub-agent won't itself already know what "that" or "it" referred to in the
      // prior turn. A real fix for that is a separate, bigger change (giving this path a message
      // history the way the newer communicator-driven flow already has); flagging honestly rather
      // than pretending this closes that gap too.
      self.sendStartTask(trimmed)
    }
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
        // than speaking nothing. Spoken before stop()/listenForFollowUp() (see pendingFinalSpeech
        // above) so the audio session doesn't get torn down mid-utterance.
        let spokenText = (msg["result"] as? String) ?? (msg["error"] as? String) ?? "Done."
        pendingFinalSpeech = true
        speak(spokenText) { [weak self] in
          self?.listenForFollowUp()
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

  /// Same voice-gate check as WakeWordPlugin's own verifySpeaker (server.js's
  /// /voiceprint/classify), deliberately not shared with it directly: that one takes explicit
  /// token/apiBase params because it fires at the wake-word trigger itself, before a
  /// BroBackgroundService session necessarily exists; this one uses self.token/self.apiBase,
  /// which are only guaranteed fresh within an active session — exactly the context every caller
  /// here already has. Fails OPEN the same two ways: no enrolled profile (nothing to gate
  /// against) or the classify call itself failing (network blip) — a broken gate check should
  /// never be what silently breaks the hands-free loop for its legitimate owner.
  private func verifySpeaker(_ samples: [Int16], completion: @escaping (_ matched: Bool, _ enrolled: Bool) -> Void) {
    guard !samples.isEmpty, let url = URL(string: "\(apiBase)/voiceprint/classify?token=\(token)") else {
      completion(true, false)
      return
    }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    request.httpBody = samples.withUnsafeBufferPointer { Data(buffer: $0) }

    urlSession.dataTask(with: request) { data, _, error in
      guard error == nil, let data,
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        NSLog("[BroBackground] voice-gate check failed, letting the response through: \(error?.localizedDescription ?? "bad response")")
        completion(true, false)
        return
      }
      let matched = json["matched"] as? Bool ?? true
      let enrolled = json["enrolled"] as? Bool ?? false
      completion(matched, enrolled)
    }.resume()
  }

  private func startListening(timeout: TimeInterval = 30, onResult: @escaping (String) -> Void) {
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

    // Rolling ~4s tail of raw capture samples (raised from 2s — see WakeWordDetector's own
    // verificationBuffer comment for the real-device data behind that number) — reset after every
    // utterance (accepted or rejected) so it always reflects "whoever just finished speaking," not
    // audio from an earlier, already-judged attempt within the same listening window. Unlike
    // WakeWordDetector's trigger-time check, this one doesn't need an extra post-snapshot delay:
    // it's already snapshotted at speechFinal, i.e. right as the person finishes actually
    // talking, so a bigger cap directly means more of their real utterance survives the rolling
    // window instead of getting trimmed off the front.
    var verificationBuffer: [Int16] = []
    let verificationBufferMaxSamples = Int(4.0 * 16000)
    let bufferLock = NSLock()

    func stopAndReport() {
      finishLock.lock()
      if finished { finishLock.unlock(); return }
      finished = true
      finishLock.unlock()
      SharedMicInput.shared.stopCapture()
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
            if speechFinal {
              // Gate this utterance against the enrolled voiceprint before treating it as the
              // real user's answer. A mismatch doesn't end the window — it discards just this
              // utterance and keeps listening, so the actual owner still gets their full
              // remaining time to answer instead of losing the turn to whoever spoke over them.
              bufferLock.lock()
              let sample = verificationBuffer
              verificationBuffer.removeAll()
              bufferLock.unlock()
              self.verifySpeaker(sample) { matched, enrolled in
                guard matched || !enrolled else {
                  NSLog("[BroBackground] listening window: voice didn't match enrolled profile — ignoring this utterance, still listening")
                  finalTranscript = ""
                  receiveLoop()
                  return
                }
                stopAndReport()
              }
              return
            }
          }
          receiveLoop()
        case .failure:
          stopAndReport()
        }
      }
    }
    receiveLoop()

    // Samples arrive already converted to 16kHz mono Int16 by SharedMicInput's own tap — no
    // engine, tap, or converter of our own anymore (see that file's header for why: this used to
    // be its own AVAudioEngine, started fresh on every call, which was confirmed to be the actual
    // source of the "sometimes just doesn't come back" bug). This also means there's no engine
    // start to fail here anymore — SharedMicInput.shared.startIfNeeded() (called back in start()
    // above) already handled that, once, for the app's whole lifetime.
    SharedMicInput.shared.startCapture { samples in
      bufferLock.lock()
      verificationBuffer.append(contentsOf: samples)
      if verificationBuffer.count > verificationBufferMaxSamples {
        verificationBuffer.removeFirst(verificationBuffer.count - verificationBufferMaxSamples)
      }
      bufferLock.unlock()
      let data = samples.withUnsafeBufferPointer { Data(buffer: $0) }
      task.send(.data(data)) { _ in }
    }

    // Safety net — never listen forever if endpointing never fires (e.g. total silence). The
    // default 30s clears server.js's 10s endpointing wait with real room left for actual speech
    // before it, not just barely exceed the pause itself; callers with a lower-key/optional
    // listening window (e.g. listenForFollowUp() above) pass a much shorter one instead. Not
    // extended by a rejected/mismatched utterance in between — that's intentional: it keeps a
    // stranger talking near the end of the window from indefinitely holding the mic open.
    DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { stopAndReport() }
  }

  private func stopListening() {
    SharedMicInput.shared.stopCapture()
    sttTask?.cancel(with: .normalClosure, reason: nil)
    sttTask = nil
  }

  // MARK: - Voice enrollment (voiceprints.js / server.js's /voiceprint)
  //
  // Deliberately separate from the /bridge-based task flow above (own websocket property, own
  // connect function) rather than reusing bridgeTask/sttTask — enrollment isn't a task and isn't
  // tied to one being active, so sharing that state with start()/stop() would mean an enrollment
  // session and a real task could stomp on each other if they ever overlapped. Both this and the
  // task-capture path above now go through SharedMicInput.shared.startCapture()/stopCapture() for
  // the actual microphone, though — no engine of its own anymore either.
  // Mirrors mans-best-friend's start-enrollment/finish-enrollment control-message protocol (that
  // repo's original voice design) but over its own dedicated socket instead of a shared
  // always-open audio stream — this app only ever opens a connection when it actually needs one.

  private var enrollmentTask: URLSessionWebSocketTask?

  func startEnrollment(token: String, apiBase: String) throws {
    self.token = token
    self.apiBase = apiBase

    // Stop being wake-word's active consumer for the duration of enrollment — same reasoning as
    // start() above, now just a mode flag rather than a real hardware handoff.
    WakeWordDetector.shared.stop()
    SharedMicInput.shared.setMode(.idle)
    try SharedMicInput.shared.startIfNeeded() // no-op past the app's first call, same as start() above

    let wsBase = apiBase.replacingOccurrences(of: "^http", with: "ws", options: .regularExpression)
    guard let url = URL(string: "\(wsBase)/voiceprint?token=\(token)") else {
      throw NSError(domain: "BroBackground", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid apiBase — could not build /voiceprint URL"])
    }
    let wsTask = urlSession.webSocketTask(with: url)
    enrollmentTask = wsTask
    wsTask.resume()
    receiveEnrollmentMessage()
    sendEnrollmentControl(["type": "start-enrollment"])

    // Samples arrive already converted to 16kHz mono Int16 by SharedMicInput — no engine, tap, or
    // converter of our own anymore (see that file's header for why).
    SharedMicInput.shared.startCapture { [weak self] samples in
      let data = samples.withUnsafeBufferPointer { Data(buffer: $0) }
      self?.enrollmentTask?.send(.data(data)) { _ in }
    }
  }

  /// Tells the server recording is done and to average+save — actual teardown (tap/session/socket)
  /// happens once enrollment-done/enrollment-error comes back over the socket (see
  /// handleEnrollmentMessage below), not here, so whatever's still in flight has a chance to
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
    SharedMicInput.shared.stopCapture()
    // Hand the mic back to the wake-word detector — instant now, not a retried hardware
    // operation (see stop()'s matching comment above for the full story of why this used to need
    // a backoff/retry dance at all).
    do {
      try WakeWordDetector.shared.start()
    } catch {
      NSLog("[BroBackground] failed to re-arm wake-word after enrollment: \(error)")
    }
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
      case .failure(let error):
        // Compare identity, not just "is enrollmentTask nil" — cancelEnrollment() nils it out
        // *before* this pending receive's completion fires, so `self.enrollmentTask === task`
        // is what actually distinguishes "this socket really failed" from "the user backed out
        // and we're just hearing about the cancellation we ourselves triggered."
        guard self.enrollmentTask === task else { return }
        // Previously this branch did nothing — silently swallowed connection failures (dev
        // server unreachable, network drop, wrong LAN IP, etc.), leaving app.js stuck showing
        // "Listening…" forever with no progress and no error, and the 20s auto-stop timer's
        // later finishEnrollment() call just vanishing into a dead socket. Synthesize the same
        // enrollment-error shape a real server response would send so the existing JS handler
        // (handleEnrollmentEvent) surfaces it instead.
        NSLog("[BroBackground] enrollment socket failed: \(error)")
        self.teardownEnrollmentCapture()
        self.enrollmentTask = nil
        let payload: [String: Any] = [
          "type": "enrollment-error",
          "error": "Lost connection while recording (\(error.localizedDescription)) — check that the app can reach the server.",
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload), let text = String(data: data, encoding: .utf8) {
          BroBackgroundPlugin.forwardRaw(event: "enrollment-error", jsonText: text)
        }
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
