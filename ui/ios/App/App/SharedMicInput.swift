import Foundation
import AVFoundation

/// The single owner of the app's microphone for its entire lifetime — one AVAudioEngine, started
/// once and never stopped during normal operation, with one input tap whose converted samples are
/// routed to whichever consumer (wake-word detection, or an active command/answer-window capture)
/// is currently selected via `mode`. Switching `mode` can't fail the way engine.start() can — see
/// the original voicereg-branch header (git history) for the full story of why a single
/// never-restarted engine replaced tearing one down and rebuilding it on every handoff
/// (AURemoteIO restart was confirmed genuinely non-deterministic on real hardware).
///
/// Captures real stereo now, not mono — mirrors SharedMicInput.kt (Android), which confirmed
/// (StereoProximityTest) that its device hands back two genuinely distinct physical mics. iPhones
/// with more than one mic support the same thing via AVAudioSession's stereo polar pattern
/// (`setPreferredDataSource`/`setPreferredPolarPattern(.stereo)`) — `startIfNeeded` asks for it,
/// but falls back to whatever channel count the hardware actually hands back (mono on an older
/// device or the Simulator) rather than failing outright; see `isStereo` below for how consumers
/// find out which they got. That raw stereo feeds ProximityGate on every chunk, always, regardless
/// of `mode` — proximity sensing runs continuously, independent of whether wake-word or an active
/// capture currently owns the mono-downmixed audio. Existing consumers (WakeWordDetector,
/// BroBackgroundService's command capture) still get plain mono samples — but when real stereo is
/// available, it's SpatialVoiceMask's continuously isolated mono, not a flat L+R average. Neither
/// consumer has to know stereo capture (or the masking) exists underneath.
final class SharedMicInput {
  static let shared = SharedMicInput()

  private static let sampleRate: Double = 16000
  private static let readChunkFrames = 1280 // 80ms @ 16kHz — matches WakeWordDetector's native frame size

  enum Mode {
    case idle       // engine running, tap installed, samples arrive and are simply dropped
    case wakeWord    // samples go to whatever sink setWakeWordSink() registered
    case capture     // samples go to whatever sink startCapture() registered
  }

  private(set) var mode: Mode = .idle
  private(set) var isRunning = false
  /// True once real two-channel capture was actually negotiated with the hardware — false means
  /// every consumer just gets a flat mono downmix (no ProximityGate/SpatialVoiceMask processing;
  /// ProximityGate reports permanently near in that case, see its own `onChunk`).
  private(set) var isStereo = false

  private let engine = AVAudioEngine()
  private var wakeWordSink: (([Int16]) -> Void)?
  private var captureSink: (([Int16]) -> Void)?

  private init() {}

  /// Starts the engine once, for the app's whole lifetime — a no-op past the first successful
  /// call. Safe to call from multiple places without any coordination between them.
  func startIfNeeded() throws {
    guard !isRunning else { return }

    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
    requestStereoInput(session)
    try session.setActive(true)

    let inputNode = engine.inputNode
    let inputFormat = inputNode.outputFormat(forBus: 0)
    let stereo = inputFormat.channelCount >= 2
    isStereo = stereo
    NSLog("[SharedMicInput] input format: \(inputFormat) — stereo=\(stereo)")

    guard let targetFormat = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: Self.sampleRate,
      channels: stereo ? 2 : 1, interleaved: true
    ) else {
      throw NSError(domain: "SharedMicInput", code: 1, userInfo: [NSLocalizedDescriptionKey: "Could not create 16kHz target audio format"])
    }
    guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      throw NSError(domain: "SharedMicInput", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not create audio converter (input format \(inputFormat))"])
    }

    // Taps at the hardware's native rate/channel count — every buffer is converted down to 16kHz
    // Int16 here, ONCE, before being handed to whichever consumer is currently selected.
    let tapBufferSize: AVAudioFrameCount = stereo ? AVAudioFrameCount(Self.readChunkFrames * 2) : AVAudioFrameCount(Self.readChunkFrames)
    inputNode.installTap(onBus: 0, bufferSize: tapBufferSize, format: inputFormat) { [weak self] buffer, _ in
      guard let self else { return }
      let capacity = AVAudioFrameCount(Self.readChunkFrames) * 4 // headroom — resampling ratio isn't exactly 1:1
      guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else { return }
      var error: NSError?
      // AVAudioConverter pulls from this block as many times as it needs to fill `converted`'s
      // capacity — NOT just once. Without this guard, every pull after the first re-hands the
      // exact same `buffer` back, duplicating audio into the output.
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

      if stereo {
        // Interleaved L/R in a single buffer, same shape Android's AudioRecord.read hands
        // SharedMicInput.kt — channelData[0] is the interleaved stream for an interleaved format.
        var interleaved = [Int16](repeating: 0, count: frameLength * 2)
        for i in 0..<(frameLength * 2) { interleaved[i] = channelData[0][i] }
        let frames = frameLength
        ProximityGate.shared.onChunk(interleaved, frames: frames)
        let monoChunk: [Int16]
        if frames % 256 == 0 {
          monoChunk = SpatialVoiceMask.shared.process(interleaved, frames: frames)
        } else {
          // Short last read right before the stream stops — fall back to a flat downmix rather
          // than feed SpatialVoiceMask a non-hop-aligned frame count.
          monoChunk = (0..<frames).map { i in Int16((Int(interleaved[i * 2]) + Int(interleaved[i * 2 + 1])) / 2) }
        }
        self.dispatch(monoChunk)
      } else {
        // No real second channel — ProximityGate can't compute anything meaningful; report
        // permanently near (see its own onChunkMonoOnly) so downstream gating still works, just
        // without the isolation/false-trigger protection stereo would have given it.
        let samples = Array(UnsafeBufferPointer(start: channelData[0], count: frameLength))
        ProximityGate.shared.onChunkMonoOnly()
        self.dispatch(samples)
      }
    }

    engine.prepare()
    try engine.start()
    isRunning = true
    NSLog("[SharedMicInput] engine started — persists for the app's lifetime, never restarted")
  }

  private func dispatch(_ samples: [Int16]) {
    switch mode {
    case .idle: break
    case .wakeWord: wakeWordSink?(samples)
    case .capture: captureSink?(samples)
    }
  }

  /// Tries to select the built-in mic's stereo polar pattern before the engine's tap is installed
  /// — a no-op (silently) on hardware/Simulator that doesn't offer one, in which case `startIfNeeded`
  /// just falls back to mono. Best-effort by design: nothing here should ever prevent the mic from
  /// starting at all just because stereo wasn't available.
  private func requestStereoInput(_ session: AVAudioSession) {
    guard let builtInMic = (session.preferredInput ?? session.availableInputs?.first(where: { $0.portType == .builtInMic })) else { return }
    guard let dataSources = builtInMic.dataSources,
          let stereoSource = dataSources.first(where: { $0.supportedPolarPatterns?.contains(.stereo) == true }) else {
      NSLog("[SharedMicInput] no stereo-capable data source on this device — falling back to mono")
      return
    }
    do {
      try stereoSource.setPreferredPolarPattern(.stereo)
      try builtInMic.setPreferredDataSource(stereoSource)
      try session.setPreferredInput(builtInMic)
      try session.setPreferredInputNumberOfChannels(2)
    } catch {
      NSLog("[SharedMicInput] failed to select stereo input: \(error) — falling back to mono")
    }
  }

  /// Registered once by WakeWordDetector. Doesn't change `mode` itself — call setMode(.wakeWord)
  /// to actually route samples here.
  func setWakeWordSink(_ sink: (([Int16]) -> Void)?) {
    wakeWordSink = sink
  }

  func setMode(_ newMode: Mode) {
    mode = newMode
  }

  /// Registers a capture sink and switches to .capture mode in one call — used by
  /// BroBackgroundService's command/answer-window listening.
  func startCapture(sink: @escaping ([Int16]) -> Void) {
    captureSink = sink
    mode = .capture
  }

  /// Clears the capture sink and drops back to idle.
  func stopCapture() {
    captureSink = nil
    mode = .idle
  }
}

/// Real-time proximity sensing off SharedMicInput's raw stereo feed — turns the inter-channel
/// level difference (ILD) signal into a live, continuously updated near/far verdict. Runs
/// unconditionally, every chunk, independent of SharedMicInput's `mode`. Direct Swift counterpart
/// of ProximityGate (Android, in SharedMicInput.kt) — see that file for the fuller tuning notes;
/// every constant below is copied over unchanged as a starting point, not independently retuned.
final class ProximityGate {
  static let shared = ProximityGate()
  private init() {}

  private let nearThresholdDb = 9.0
  private let farThresholdDb = 6.0
  private let smoothingWindow = 1 // was 6 (~480ms) — see Android's own comment; currently no averaging
  private let warmupMs: Double = 2_000
  private let nearGraceMs: Double = 1_000
  private let minSignalDbfs = -40.0

  private(set) var isNear = false
  private(set) var smoothedIldDb = 0.0
  private var lastNearAtMs: Double = 0

  /// True if actually near right now, OR was near within the last nearGraceMs — see the Kotlin
  /// original's comment on why "right now" alone isn't the right check for gating whether a
  /// just-arrived transcript piece counts.
  var isNearOrRecent: Bool {
    nowMs() - lastNearAtMs <= nearGraceMs
  }

  private var recentIld: [Double] = []
  private var recentDbL: [Double] = []
  private var recentDbR: [Double] = []
  var onStateChanged: ((_ near: Bool, _ ildDb: Double) -> Void)?
  private var startedAtMs: Double = 0
  private var chunksProcessed = 0

  private func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

  /// Called when the hardware only gave up one real channel (no stereo available) — nothing to
  /// compute proximity from, so this just reports permanently near so the rest of the pipeline
  /// (gated on isNearOrRecent) still works, minus the actual isolation/false-trigger protection.
  func onChunkMonoOnly() {
    isNear = true
    lastNearAtMs = nowMs()
  }

  /// `interleaved` is raw L/R PCM16, `frames` is how many stereo frames are actually valid in it.
  func onChunk(_ interleaved: [Int16], frames: Int) {
    guard frames > 0 else { return }
    if startedAtMs == 0 { startedAtMs = nowMs() }
    var sumSqL = 0.0
    var sumSqR = 0.0
    for i in 0..<frames {
      let l = Double(interleaved[i * 2])
      let r = Double(interleaved[i * 2 + 1])
      sumSqL += l * l
      sumSqR += r * r
    }
    let rmsL = sqrt(sumSqL / Double(frames))
    let rmsR = sqrt(sumSqR / Double(frames))
    let dbL = rmsL > 0 ? 20 * log10(rmsL / 32767.0) : -96.0
    let dbR = rmsR > 0 ? 20 * log10(rmsR / 32767.0) : -96.0

    recentDbL.append(dbL)
    while recentDbL.count > smoothingWindow { recentDbL.removeFirst() }
    recentDbR.append(dbR)
    while recentDbR.count > smoothingWindow { recentDbR.removeFirst() }
    let ild = dbL - dbR

    recentIld.append(ild)
    while recentIld.count > smoothingWindow { recentIld.removeFirst() }
    let smoothed = recentIld.reduce(0, +) / Double(recentIld.count)
    smoothedIldDb = smoothed

    let hasSignal = max(dbL, dbR) >= minSignalDbfs
    let wasNear = isNear
    let nowNear = hasSignal && (isNear ? smoothed >= farThresholdDb : smoothed >= nearThresholdDb)
    isNear = nowNear
    if nowNear { lastNearAtMs = nowMs() }
    let warmedUp = nowMs() - startedAtMs >= warmupMs
    if nowNear != wasNear && warmedUp {
      onStateChanged?(nowNear, smoothed)
    }

    chunksProcessed += 1
    if chunksProcessed % 2 == 0 {
      let smoothedDbL = recentDbL.reduce(0, +) / Double(recentDbL.count)
      let smoothedDbR = recentDbR.reduce(0, +) / Double(recentDbR.count)
      let payload: [String: Any] = ["near": nowNear, "ildDb": smoothed, "dbL": smoothedDbL, "dbR": smoothedDbR]
      if let payloadData = try? JSONSerialization.data(withJSONObject: payload), let json = String(data: payloadData, encoding: .utf8) {
        _ = BroBackgroundPlugin.forwardRaw(event: "proximity", jsonText: json)
      }
    }
  }
}
