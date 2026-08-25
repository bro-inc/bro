import Foundation
import AVFoundation

/// The single owner of the app's microphone for its entire lifetime — one AVAudioEngine, started
/// once and never stopped during normal operation, with one input tap whose converted samples are
/// routed to whichever consumer (wake-word detection, or a task/enrollment capture) is currently
/// selected via `mode`. Replaces what used to be two or three separate AVAudioEngines
/// (WakeWordDetector's own, BroBackgroundService's task-capture one, and its enrollment-capture
/// one), each of which tore itself down and rebuilt on every wake-word <-> task <-> wake-word
/// cycle.
///
/// Why this exists: confirmed directly, repeatedly, on real hardware, across many test cycles —
/// restarting AVAudioEngine's underlying AURemoteIO audio unit is genuinely non-deterministic on
/// this iOS version. Captured via Console.app: the exact same stop-then-start call sequence (same
/// reporter ID, same physical hardware, structurally identical AURemoteIO.cpp log lines) sometimes
/// succeeds and sometimes fails with AUIOClient_StartIO 'what' (2003329396) — no code-level
/// difference between the successful and failing case, and no backoff/retry count that was ever
/// 100% reliable (tried growing delays up to 6s, then a 15s last-resort retry on top of that —
/// still failed sometimes). This matches independent third-party reports of the same error
/// cluster, some tagged specifically to iOS 26. No amount of retry tuning fixes a coin flip; the
/// actual fix is to stop flipping it — start the hardware once, and switch what happens to its
/// audio in software (an enum + a couple of closures) instead of tearing down and rebuilding real
/// Core Audio state on every handoff. Switching `mode` can't fail the way engine.start() can.
final class SharedMicInput {
  static let shared = SharedMicInput()

  enum Mode {
    case idle       // engine running, tap installed, samples arrive and are simply dropped
    case wakeWord    // samples go to whatever sink setWakeWordSink() registered
    case capture     // samples go to whatever sink startCapture() registered (task STT, enrollment)
  }

  private(set) var mode: Mode = .idle
  private(set) var isRunning = false

  private let engine = AVAudioEngine()
  private var wakeWordSink: (([Int16]) -> Void)?
  private var captureSink: (([Int16]) -> Void)?

  private init() {}

  /// Starts the engine once, for the app's whole lifetime — a no-op past the first successful
  /// call (checked here, not left to callers). Safe to call from multiple places (WakeWordDetector
  /// and BroBackgroundService both do, since either could plausibly be the first thing that needs
  /// the mic) without any coordination between them.
  func startIfNeeded() throws {
    guard !isRunning else { return }

    let session = AVAudioSession.sharedInstance()
    // One category/mode for the engine's entire lifetime, deliberately never switched per mode —
    // switching categories on a live session was part of what made the old design's restarts
    // fragile. .playAndRecord + .voiceChat supports simultaneous recording and TTS playback
    // (needed once a task starts speaking-then-listening) and works perfectly well for wake-word
    // listening too — .measurement mode's lack of AGC/echo-cancellation was never a hard
    // requirement for the wake-word model, just what WakeWordDetector happened to use on its own
    // before this file existed.
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
    try session.setActive(true)

    let inputNode = engine.inputNode
    // Round 2 on iOS's voice-processing DSP chain (AEC/AGC/noise suppression). Round 1
    // (2026-08-24) just flipped inputNode.setVoiceProcessingEnabled(true) and broke real capture —
    // continuous "auou/vpio/appl, render err: -1" from the underlying Voice-Processing I/O unit.
    // Root cause: VPIO needs a genuinely complete render graph to function — its echo-cancellation
    // reference needs output frames actually being rendered each cycle, and this engine never
    // connected anything to engine.outputNode at all (it only ever taps input; TTS plays through a
    // completely separate AVSpeechSynthesizer path). This round completes that graph: input ->
    // mainMixerNode -> output, with the mixer's volume floored to 0. Nothing becomes audible (nor
    // is that the point) — this exists purely so the engine actually pulls an output render each
    // cycle, giving VPIO a valid (silent) reference to run against instead of erroring.
    // voiceProcessingEnabled gates the connect below: no point wiring up a render graph for VPIO's
    // benefit if VPIO itself never actually turned on.
    var voiceProcessingEnabled = false
    do {
      try inputNode.setVoiceProcessingEnabled(true)
      voiceProcessingEnabled = true
    } catch {
      NSLog("[SharedMicInput] voice processing (noise suppression/AGC) unavailable, continuing without it: \(error)")
    }
    let inputFormat = inputNode.outputFormat(forBus: 0)
    guard let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true) else {
      throw NSError(domain: "SharedMicInput", code: 1, userInfo: [NSLocalizedDescriptionKey: "Could not create 16kHz mono target audio format"])
    }
    guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      throw NSError(domain: "SharedMicInput", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not create audio converter (input format \(inputFormat))"])
    }

    // Taps at the hardware's native rate — AVAudioEngine's input tap doesn't reliably resample on
    // its own, so every buffer is converted down to 16kHz mono Int16 here, ONCE, before being
    // handed to whichever consumer is currently selected (each of which used to do this exact
    // same conversion itself, in its own now-removed engine).
    inputNode.installTap(onBus: 0, bufferSize: 1600, format: inputFormat) { [weak self] buffer, _ in
      guard let self else { return }
      guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: 4096) else { return }
      var error: NSError?
      // AVAudioConverter pulls from this block as many times as it needs to fill `converted`'s
      // capacity — NOT just once. Without this guard, every pull after the first re-hands the
      // exact same `buffer` back, duplicating audio into the output (the same bug this exact
      // pattern was already fixed for, twice, in the engines this file replaces).
      var suppliedBuffer = false
      converter.convert(to: converted, error: &error) { _, outStatus in
        if suppliedBuffer {
          outStatus.pointee = .noDataNow
          return nil
        }
        suppliedBuffer = true
        outStatus.pointee = .haveData
        return buffer
      }
      if let error {
        NSLog("[SharedMicInput] convert error: \(error)")
        return
      }
      guard let channelData = converted.int16ChannelData else { return }
      let frameLength = Int(converted.frameLength)
      guard frameLength > 0 else { return }
      let samples = Array(UnsafeBufferPointer(start: channelData[0], count: frameLength))
      switch self.mode {
      case .idle: break
      case .wakeWord: self.wakeWordSink?(samples)
      case .capture: self.captureSink?(samples)
      }
    }

    if voiceProcessingEnabled {
      // See the comment on voiceProcessingEnabled above — this completes the render graph VPIO
      // needs. Muted, not disconnected: engine.connect (unlike setVoiceProcessingEnabled) doesn't
      // throw, so a format mismatch here would be a hard runtime failure rather than a catchable
      // error — inputFormat is the node's own real output format, so this connection uses exactly
      // what the hardware is already producing, not a guessed/hardcoded format.
      engine.connect(inputNode, to: engine.mainMixerNode, format: inputFormat)
      engine.mainMixerNode.outputVolume = 0
    }

    engine.prepare()
    try engine.start()
    isRunning = true
    NSLog("[SharedMicInput] engine started — persists for the app's lifetime, never restarted")
  }

  /// Registered once by WakeWordDetector. Doesn't change `mode` itself — call setMode(.wakeWord)
  /// (or just WakeWordDetector.start(), which does both) to actually route samples here.
  func setWakeWordSink(_ sink: (([Int16]) -> Void)?) {
    wakeWordSink = sink
  }

  func setMode(_ newMode: Mode) {
    mode = newMode
  }

  /// Registers a capture sink and switches to .capture mode in one call — used by both task STT
  /// capture and enrollment capture (BroBackgroundService), which never run at the same time as
  /// each other in practice (each stops wake-word first, same as before). If they ever did
  /// overlap, the later call simply wins — no crash, just whichever registered most recently gets
  /// the audio, matching the implicit single-consumer assumption this whole file's callers already
  /// relied on before this refactor.
  func startCapture(sink: @escaping ([Int16]) -> Void) {
    captureSink = sink
    mode = .capture
  }

  /// Clears the capture sink and drops back to idle — callers that want wake-word listening
  /// resumed immediately after should call WakeWordDetector.shared.start() themselves right after
  /// (or instead of) this, same as they already do.
  func stopCapture() {
    captureSink = nil
    mode = .idle
  }
}
