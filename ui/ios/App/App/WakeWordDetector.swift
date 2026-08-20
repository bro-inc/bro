import Foundation
import AVFoundation
import OnnxRuntimeBindings

/// Ports openWakeWord's streaming inference pipeline (melspectrogram -> embedding -> wakeword
/// classifier, three chained ONNX models) to run natively on-device via AVAudioEngine + ONNX
/// Runtime, instead of routing through cloud STT. Buffer windowing/hop sizes/transform verified
/// directly against openWakeWord's own model.py/utils.py (AudioFeatures class), not guessed.
///
/// Pipeline per 80ms (1280-sample) audio chunk:
///   1. melspectrogram.onnx on the last 1760 raw samples (1280 new + 480 samples of lookback
///      context) -> 8 new mel-spectrogram rows (32 bins each), transformed by x/10+2.
///   2. embedding_model.onnx on the last 76 accumulated mel rows -> one 96-dim embedding vector.
///   3. hey_jarvis_v0.1.onnx on the last 16 accumulated embedding vectors -> one score in [0,1].
/// hey_jarvis is a stand-in for "hey bro" until that's actually trained (see project.md) — same
/// pipeline, only the final classifier .onnx file changes once a real "hey bro" model exists.
final class WakeWordDetector {
  static let shared = WakeWordDetector()

  private let sampleRate: Double = 16000
  private let chunkSize = 1280       // 80ms @ 16kHz — openWakeWord's native frame size
  private let melLookback = 480      // 3 extra hops of context the melspec model needs
  private let melWindow = 76         // rows of melspectrogram the embedding model consumes
  private let embedWindow = 16       // rows of embedding the wakeword model consumes
  private let melBins = 32
  private let embedDim = 96
  let threshold: Float = 0.5

  private var audioEngine: AVAudioEngine?
  private var ortEnv: ORTEnv?
  private var melspecSession: ORTSession?
  private var embeddingSession: ORTSession?
  private var wakewordSession: ORTSession?

  // Raw audio history (enough for chunkSize + melLookback), and the two feature buffers that
  // grow across chunks — same roles as openWakeWord's raw_data_buffer/melspectrogram_buffer/
  // feature_buffer, just fixed-capacity Swift arrays instead of Python deques.
  private var rawBuffer: [Int16] = []
  private var melBuffer: [[Float]] = []      // rows of melBins floats; capped, oldest dropped
  private var featureBuffer: [[Float]] = []  // rows of embedDim floats; capped, oldest dropped
  private let melBufferCap = 970    // ~10s, matches openWakeWord's melspectrogram_max_len
  private let featureBufferCap = 120  // ~10s, matches openWakeWord's feature_buffer_max_len
  private var chunksProcessed = 0   // warm-up counter — mirrors "zero predictions for first 5 frames"
  private var pending: [Int16] = [] // leftover samples smaller than one full chunk

  // Separate from rawBuffer on purpose — rawBuffer only retains the short window the wake-word
  // model itself needs for melspectrogram lookback context (~0.43s), nowhere near enough for a
  // reliable TitaNet embedding (voiceprints.js's sidecar rejects anything under 0.3s outright, so
  // 0.43s would be right at the noisy edge). This is what WakeWordPlugin's voice-gate check
  // actually sends to /voiceprint/classify at trigger time — see recentAudioForVerification().
  private var verificationBuffer: [Int16] = []
  private let verificationBufferMaxSamples = Int(2.0 * 16000) // ~2s — real margin above the 0.3s floor
  // Score can stay above threshold for several consecutive 80ms chunks while the phrase is being
  // said — without this, onTrigger would fire repeatedly for one utterance before stop() (called
  // async, on the main queue, from the trigger handler) actually tears the tap down. Cleared by
  // start(), so the very next start()/stop() cycle re-arms it.
  private var hasTriggered = false

  /// Called (on the main queue) whenever a chunk's score crosses `threshold`.
  var onTrigger: ((Float) -> Void)?
  private(set) var isRunning = false

  private init() {}

  func start() throws {
    guard !isRunning else { return }

    guard let melspecPath = Bundle.main.path(forResource: "melspectrogram", ofType: "onnx", inDirectory: "WakeWordModels"),
          let embeddingPath = Bundle.main.path(forResource: "embedding_model", ofType: "onnx", inDirectory: "WakeWordModels"),
          let wakewordPath = Bundle.main.path(forResource: "hey_jarvis_v0.1", ofType: "onnx", inDirectory: "WakeWordModels")
    else {
      throw NSError(domain: "WakeWordDetector", code: 1, userInfo: [NSLocalizedDescriptionKey: "Bundled ONNX models not found in WakeWordModels/"])
    }

    let env = try ORTEnv(loggingLevel: .warning)
    ortEnv = env
    melspecSession = try ORTSession(env: env, modelPath: melspecPath, sessionOptions: nil)
    embeddingSession = try ORTSession(env: env, modelPath: embeddingPath, sessionOptions: nil)
    wakewordSession = try ORTSession(env: env, modelPath: wakewordPath, sessionOptions: nil)

    rawBuffer = []
    verificationBuffer = []
    melBuffer = Array(repeating: Array(repeating: Float(1.0), count: melBins), count: melWindow)
    featureBuffer = []
    chunksProcessed = 0
    pending = []
    hasTriggered = false

    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.record, mode: .measurement, options: [.mixWithOthers])
    try session.setActive(true)

    let engine = AVAudioEngine()
    audioEngine = engine
    let inputNode = engine.inputNode
    let inputFormat = inputNode.outputFormat(forBus: 0)

    guard let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true) else {
      throw NSError(domain: "WakeWordDetector", code: 2, userInfo: [NSLocalizedDescriptionKey: "Could not create 16kHz mono target audio format"])
    }
    guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      throw NSError(domain: "WakeWordDetector", code: 3, userInfo: [NSLocalizedDescriptionKey: "Could not create audio converter (input format \(inputFormat))"])
    }

    // Taps at the hardware's native rate (typically 44.1/48kHz) — AVAudioEngine's input tap
    // doesn't reliably resample on its own, so every buffer is run through an explicit
    // AVAudioConverter down to 16kHz mono Int16 before it reaches the chunker below, which then
    // slices it into exact 1280-sample (80ms) pieces regardless of how the taps happen to align.
    inputNode.installTap(onBus: 0, bufferSize: 1600, format: inputFormat) { [weak self] buffer, _ in
      guard let self = self else { return }
      // Generous fixed capacity rather than computing the exact resampled length — a dropped
      // frame here and there from an undersized buffer would just mean a slightly noisier score,
      // not a crash, but there's no reason to cut it close.
      guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: 4096) else { return }
      var error: NSError?
      // AVAudioConverter pulls from this block as many times as it needs to fill `converted`'s
      // capacity — NOT just once. Without this guard, every pull after the first re-hands the
      // exact same `buffer` back, and the converter treats it as fresh audio each time: the same
      // ~1600 frames get duplicated/repeated into the output, corrupting the resampled signal
      // before it ever reaches the model (confirmed directly — the web port of this exact
      // pipeline scores 0.99 on a real "Hey Jarvis," the on-device one never crossed 0.001).
      var suppliedBuffer = false
      let inputBlock: AVAudioConverterInputBlock = { _, outStatus in
        if suppliedBuffer {
          outStatus.pointee = .noDataNow
          return nil
        }
        suppliedBuffer = true
        outStatus.pointee = .haveData
        return buffer
      }
      converter.convert(to: converted, error: &error, withInputFrom: inputBlock)
      if let error = error {
        NSLog("[WakeWordDetector] convert error: \(error)")
        return
      }
      guard let channelData = converted.int16ChannelData else { return }
      let frameLength = Int(converted.frameLength)
      guard frameLength > 0 else { return }
      let samples = Array(UnsafeBufferPointer(start: channelData[0], count: frameLength))
      self.feed(samples)
    }

    engine.prepare()
    // Clears any stale internal node/format state left over from the session's last
    // configuration (e.g. BroBackgroundService's .playAndRecord/.voiceChat, just torn down)
    // before this engine asks to claim the hardware under a different category/mode. On its own
    // this wasn't sufficient to fix the AUIOClient_StartIO 'what' failures seen restarting after a
    // task — see stop() catch block below and BroBackgroundService's own matching fix — but it's
    // cheap, safe, and addresses the same class of staleness, so keeping it alongside those.
    engine.reset()
    do {
      try engine.start()
    } catch {
      // Don't leave a half-configured engine (tap installed, never actually started) sitting
      // around for the next retry to pile on top of — confirmed directly this is what was turning
      // a plausibly-transient hardware-settling failure into a permanent one: BroBackgroundService
      // retries this call on a growing backoff (up to ~7s total) after a task ends, and every
      // attempt failed identically regardless of delay, which a real settling race wouldn't do.
      // Each retry was creating a brand new engine + tap on top of the previous failed attempt's
      // orphaned one, all competing for the same input hardware, instead of cleanly retrying from
      // scratch. Tearing this one down before rethrowing is what makes the next attempt a real
      // retry rather than one more claim stacked on the pile.
      inputNode.removeTap(onBus: 0)
      audioEngine = nil
      throw error
    }
    isRunning = true
    NSLog("[WakeWordDetector] started — listening for wake word")
  }

  func stop() {
    guard isRunning else { return }
    audioEngine?.inputNode.removeTap(onBus: 0)
    audioEngine?.stop()
    audioEngine = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    melspecSession = nil
    embeddingSession = nil
    wakewordSession = nil
    ortEnv = nil
    isRunning = false
    NSLog("[WakeWordDetector] stopped")
  }

  /// Snapshot of the last ~2s of raw audio, for WakeWordPlugin's voice-gate check at trigger time
  /// — see verificationBuffer above for why this is separate from rawBuffer.
  func recentAudioForVerification() -> [Int16] {
    verificationBuffer
  }

  // MARK: - Chunking

  private func feed(_ samples: [Int16]) {
    pending.append(contentsOf: samples)
    while pending.count >= chunkSize {
      let chunk = Array(pending.prefix(chunkSize))
      pending.removeFirst(chunkSize)
      processChunk(chunk)
    }
  }

  private func processChunk(_ chunk: [Int16]) {
    rawBuffer.append(contentsOf: chunk)
    let maxRaw = chunkSize + melLookback + chunkSize * 4 // slack; doesn't need to be exact
    if rawBuffer.count > maxRaw {
      rawBuffer.removeFirst(rawBuffer.count - maxRaw)
    }

    verificationBuffer.append(contentsOf: chunk)
    if verificationBuffer.count > verificationBufferMaxSamples {
      verificationBuffer.removeFirst(verificationBuffer.count - verificationBufferMaxSamples)
    }

    // Need chunkSize + melLookback samples of context for the melspectrogram model; pad the
    // front with zeros until enough real history has accumulated (first ~0.5s after start()).
    var window = rawBuffer
    let needed = chunkSize + melLookback
    if window.count < needed {
      window = Array(repeating: 0, count: needed - window.count) + window
    } else if window.count > needed {
      window = Array(window.suffix(needed))
    }

    guard let melRows = runMelspectrogram(window) else { return }
    melBuffer.append(contentsOf: melRows)
    if melBuffer.count > melBufferCap {
      melBuffer.removeFirst(melBuffer.count - melBufferCap)
    }

    guard melBuffer.count >= melWindow else { return }
    let melSlice = Array(melBuffer.suffix(melWindow))
    guard let embedding = runEmbedding(melSlice) else { return }
    featureBuffer.append(embedding)
    if featureBuffer.count > featureBufferCap {
      featureBuffer.removeFirst(featureBuffer.count - featureBufferCap)
    }

    chunksProcessed += 1
    guard chunksProcessed > 5, featureBuffer.count >= embedWindow else { return }

    let featureSlice = Array(featureBuffer.suffix(embedWindow))
    guard let score = runWakeword(featureSlice) else { return }

    // Heartbeat so "is it actually listening" is answerable from the console without waiting on
    // a real trigger — every ~2s (25 chunks * 80ms), not every chunk, to keep this readable.
    if chunksProcessed % 25 == 0 {
      NSLog("[WakeWordDetector] listening — score=\(score)")
    }

    if score > threshold && !hasTriggered {
      hasTriggered = true
      DispatchQueue.main.async { [weak self] in
        self?.onTrigger?(score)
      }
    }
  }

  // MARK: - Model calls
  // Input/output tensor names below were read directly off each bundled .onnx model's own
  // graph (`session.get_inputs()`/`get_outputs()` in Python) — not guessed.

  private func runMelspectrogram(_ samples: [Int16]) -> [[Float]]? {
    guard let session = melspecSession else { return nil }
    do {
      let floats = samples.map { Float($0) }
      let data = floats.withUnsafeBufferPointer { Data(buffer: $0) }
      let input = try ORTValue(tensorData: NSMutableData(data: data), elementType: .float, shape: [1, NSNumber(value: floats.count)])
      let outputs = try session.run(withInputs: ["input": input], outputNames: ["output"], runOptions: nil)
      guard let out = outputs["output"] else { return nil }
      let outData = try out.tensorData() as Data
      let flat: [Float] = outData.withUnsafeBytes { raw in Array(raw.bindMemory(to: Float.self)) }
      // Raw shape is [time, 1, ?, 32], squeezed to [time, 32] in openWakeWord — with our fixed
      // 1760-sample input this is always [8, 32] (verified directly against the Python model).
      let rows = flat.count / melBins
      var result: [[Float]] = []
      result.reserveCapacity(rows)
      for r in 0..<rows {
        let start = r * melBins
        let row = Array(flat[start..<start + melBins]).map { $0 / 10.0 + 2.0 } // melspec_transform
        result.append(row)
      }
      return result
    } catch {
      NSLog("[WakeWordDetector] melspectrogram error: \(error)")
      return nil
    }
  }

  private func runEmbedding(_ melRows: [[Float]]) -> [Float]? {
    guard let session = embeddingSession else { return nil }
    do {
      var flat: [Float] = []
      flat.reserveCapacity(melWindow * melBins)
      for row in melRows { flat.append(contentsOf: row) }
      let data = flat.withUnsafeBufferPointer { Data(buffer: $0) }
      let shape: [NSNumber] = [1, NSNumber(value: melWindow), NSNumber(value: melBins), 1]
      let input = try ORTValue(tensorData: NSMutableData(data: data), elementType: .float, shape: shape)
      let outputs = try session.run(withInputs: ["input_1": input], outputNames: ["conv2d_19"], runOptions: nil)
      guard let out = outputs["conv2d_19"] else { return nil }
      let outData = try out.tensorData() as Data
      let flatOut: [Float] = outData.withUnsafeBytes { raw in Array(raw.bindMemory(to: Float.self)) }
      return flatOut // already [96]
    } catch {
      NSLog("[WakeWordDetector] embedding error: \(error)")
      return nil
    }
  }

  private func runWakeword(_ featureRows: [[Float]]) -> Float? {
    guard let session = wakewordSession else { return nil }
    do {
      var flat: [Float] = []
      flat.reserveCapacity(embedWindow * embedDim)
      for row in featureRows { flat.append(contentsOf: row) }
      let data = flat.withUnsafeBufferPointer { Data(buffer: $0) }
      let shape: [NSNumber] = [1, NSNumber(value: embedWindow), NSNumber(value: embedDim)]
      let input = try ORTValue(tensorData: NSMutableData(data: data), elementType: .float, shape: shape)
      let outputs = try session.run(withInputs: ["x.1": input], outputNames: ["53"], runOptions: nil)
      guard let out = outputs["53"] else { return nil }
      let outData = try out.tensorData() as Data
      let flatOut: [Float] = outData.withUnsafeBytes { raw in Array(raw.bindMemory(to: Float.self)) }
      return flatOut.first
    } catch {
      NSLog("[WakeWordDetector] wakeword error: \(error)")
      return nil
    }
  }
}
