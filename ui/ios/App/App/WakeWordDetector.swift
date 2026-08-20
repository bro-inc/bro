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

  // No longer owns an AVAudioEngine at all — SharedMicInput.shared owns the one engine for the
  // app's whole lifetime now (see that file's header for the full story of why: restarting
  // AVAudioEngine on every wake-word <-> task cycle was confirmed, directly and repeatedly, to be
  // genuinely non-deterministic on real hardware, no backoff/retry scheme ever made 100%
  // reliable). This class now just registers a sample sink and toggles whether it's the active
  // consumer — see start()/stop() below.

  // Same reasoning as SharedMicInput's persistent engine, applied to ONNX Runtime's own resources: recreating a
  // fresh ORTEnv/ORTSession set on every start() is also against ONNX Runtime's own documented
  // guidance (one environment instance is meant to be created and reused for a process's whole
  // lifetime, not recreated repeatedly) — a second plausible contributor to the same
  // accumulates-across-cycles, fixed-by-relaunch pattern, addressed the same way: load once,
  // reuse. Loaded lazily on first start() rather than at init() so a fresh app launch that never
  // arms wake-word (e.g. the plugin genuinely isn't available) never pays this cost at all.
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
  //
  // Cap raised from 2s to 4s (2026-08-20) — but a bigger cap alone doesn't help much here on its
  // own: verifySpeaker snapshots this buffer the INSTANT onTrigger fires, and at that exact
  // moment the only real speech in it is the ~1s "hey jarvis" phrase itself, so a bigger rolling
  // window mostly just adds more leading silence, not more signal. The cap increase pairs with
  // WakeWordPlugin now delaying its classify call briefly after the trigger (see
  // verificationCaptureDelay there) so this buffer keeps accumulating real trailing audio during
  // that wait — the 4s cap is headroom for that combined pre+post-trigger window, not the fix by
  // itself. Real-device testing showed genuine/impostor cosine scores overlapping badly on the
  // old ~1s-of-actual-speech snapshot (floor/ceiling from real vs. impostor attempts crossed);
  // this is the "extend the capture window" fix for that, not just another threshold nudge.
  private var verificationBuffer: [Int16] = []
  private let verificationBufferMaxSamples = Int(4.0 * 16000) // ~4s — see comment above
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

    // Load once, reuse forever — see the property comment above for why. A no-op past the very
    // first successful start() of the app's lifetime (melspecSession etc. already non-nil).
    if melspecSession == nil {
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
    }

    rawBuffer = []
    verificationBuffer = []
    melBuffer = Array(repeating: Array(repeating: Float(1.0), count: melBins), count: melWindow)
    featureBuffer = []
    chunksProcessed = 0
    pending = []
    hasTriggered = false

    // Starts the shared engine if this is the very first caller (WakeWordDetector or
    // BroBackgroundService, whichever needs the mic first) — a no-op on every subsequent call for
    // the rest of the app's lifetime. See SharedMicInput's own header for why this replaced a
    // per-cycle engine of our own.
    try SharedMicInput.shared.startIfNeeded()
    SharedMicInput.shared.setWakeWordSink { [weak self] samples in self?.feed(samples) }
    SharedMicInput.shared.setMode(.wakeWord)
    isRunning = true
    NSLog("[WakeWordDetector] started — listening for wake word")
  }

  func stop() {
    guard isRunning else { return }
    // Doesn't touch SharedMicInput's engine at all anymore — just stops being the active mode's
    // consumer (whoever calls next, e.g. BroBackgroundService.start(), sets mode elsewhere).
    // isRunning here is purely this class's own idempotency bookkeeping.
    isRunning = false
    NSLog("[WakeWordDetector] stopped")
  }

  /// Snapshot of the last ~4s of raw audio, for WakeWordPlugin's voice-gate check at trigger time
  /// — see verificationBuffer above for why this is separate from rawBuffer, and why the caller
  /// delays briefly before calling this rather than snapshotting the instant onTrigger fires.
  func recentAudioForVerification() -> [Int16] {
    verificationBuffer
  }

  /// Re-arms hasTriggered after a trigger the voice gate rejected (WakeWordPlugin calls this on
  /// its "ignoring trigger" path). Without this, hasTriggered stays stuck true forever after the
  /// FIRST trigger of any session, matched or not — it's only ever cleared inside start() — so a
  /// single false reject (or a stranger triggering it) would silently deafen the detector to every
  /// later attempt, including the legitimate enrolled user's, until the app relaunches. Confirmed
  /// directly: this is what "said hey jarvis myself right after and it just never activated" was.
  /// Just the one flag — no need to touch rawBuffer/melBuffer/featureBuffer, which keep feeding
  /// continuously regardless of hasTriggered (see processChunk below).
  func resetTrigger() {
    hasTriggered = false
  }

  /// Wipes the verification buffer so the NEXT recentAudioForVerification() snapshot is built
  /// from fresh audio instead of mostly overlapping what a previous check already scored.
  /// WakeWordPlugin's two-pass confirmation calls this between passes — without it, pass 2 would
  /// just be re-scoring nearly the same ~4s window pass 1 already saw (the buffer only shifts by
  /// however long the gap between passes is), which barely reduces a lucky/unlucky score's odds
  /// of repeating. Clearing first means pass 2 is a genuinely independent sample, which is what
  /// actually lets two-in-a-row meaningfully squeeze down the false-accept probability instead of
  /// just checking the same coin flip twice.
  func clearVerificationBuffer() {
    verificationBuffer.removeAll()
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
