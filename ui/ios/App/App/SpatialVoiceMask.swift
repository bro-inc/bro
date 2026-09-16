import Foundation

/// Continuous, per-frequency-band spatial voice isolation off the same real stereo feed
/// ProximityGate already reads (see SharedMicInput's header for how the two-mic capture works,
/// and ProximityGate for the raw ILD signal this builds on). Turns down whichever frequency
/// content of THIS INSTANT isn't dominant in the near mic, live, the same way a graphic EQ's
/// sliders would move automatically ~60x/sec — not a per-utterance decision, not a lookahead, not
/// a separate "stream" per speaker. There is no per-speaker stream to split apart; there is one
/// mixed signal, continuously re-weighted band by band by which mic each band is louder in right
/// now.
///
/// Direct Swift counterpart of SpatialVoiceMask.kt (Android) — see that file for the fuller design
/// notes (why no ML model, how this mirrors Apple's own Voice Isolation approach per public
/// patents). No external DSP dependency on purpose, matching this codebase's "plain, no framework"
/// bias elsewhere — a minimal in-place iterative radix-2 Cooley-Tukey FFT, ported bit for bit.
///
/// --- How it works, concretely, per HOP (16ms) ---
/// 1. Keep a short rolling tail (FFT_SIZE - HOP samples) per channel so each analysis window
///    straddles two hops (50% overlap), same as any STFT.
/// 2. FFT both channels' windowed samples.
/// 3. Group bins into NUM_BANDS log-spaced bands (low-frequency detail matters more for speech
///    than high, same reasoning as a mel/bark scale).
/// 4. Per band: compare this instant's energy across the two mics (in dB), unsigned — whichever
///    mic is louder is treated as "near," not a fixed side. Someone speaking closer to either mic
///    gets isolated the same way; only a roughly-equal reading (neither mic meaningfully closer)
///    means "far."
/// 5. Map that per-band |ILD| through a smooth sigmoid into a 0..1 gain (either mic clearly
///    dominant -> gain near 1, passed through; roughly-equal-loudness band -> gain near 0, turned
///    down) — smooth, not a hard binary, so there's no audible on/off snap.
/// 6. Apply that gain to the MONO DOWNMIX's spectrum for this window (not just the near channel
///    alone — keeps the same tonal balance existing consumers already expect), inverse-FFT, and
///    overlap-add into the output stream.
///
/// Biased toward NOT attenuating when uncertain (near-silence bands pass through unchanged rather
/// than being forced to zero) — a dropped syllable is unrecoverable downstream, a little residual
/// noise is exactly what Deepgram already has to tolerate anyway.
final class SpatialVoiceMask {
  static let shared = SpatialVoiceMask()

  private let fftSize = 512 // 32ms @ 16kHz
  private let hop = 256 // 16ms — 50% overlap; every SharedMicInput chunk (1280 samples, 80ms)
  // divides into exactly 5 hops with no remainder.
  private let numBands = 24 // roughly bark-scale resolution
  private let minFreqHz = 80.0
  private let maxFreqHz = 7900.0

  private let sigmoidCenterDb = 7.5
  private let sigmoidSlopeDb = 3.0
  private let minBandDbfs = -50.0

  private let hannWindow: [Float]
  private let sqrtHann: [Float]

  private struct Band { let loBin: Int; let hiBinExclusive: Int }
  private let bands: [Band]

  // Persistent across chunks (the mic never restarts mid-session — see SharedMicInput's header)
  // so the very first hop of a new chunk still has real history to window against instead of
  // zeros at every chunk boundary.
  private var tailL: [Float]
  private var tailR: [Float]
  // Overlap-add accumulator for the output — one fftSize window wider than a single hop so the
  // next window's contribution has somewhere to land before this hop is finalized and shifted out.
  private var olaBuffer: [Float]

  private init() {
    let fftSize = 512
    let hop = 256
    let numBands = 24
    let minFreqHz = 80.0
    let maxFreqHz = 7900.0

    var hann = [Float](repeating: 0, count: fftSize)
    for i in 0..<fftSize { hann[i] = Float(0.5 - 0.5 * cos(2.0 * Double.pi * Double(i) / Double(fftSize))) }
    hannWindow = hann
    sqrtHann = hann.map { sqrt($0) }
    tailL = [Float](repeating: 0, count: fftSize - hop)
    tailR = [Float](repeating: 0, count: fftSize - hop)
    olaBuffer = [Float](repeating: 0, count: fftSize)

    let binHz = 16000.0 / Double(fftSize)
    let logLo = log(minFreqHz)
    let logHi = log(maxFreqHz)
    var edges = [Int](repeating: 0, count: numBands + 1)
    for i in 0...numBands {
      let logF = logLo + (logHi - logLo) * Double(i) / Double(numBands)
      edges[i] = min(max(Int(exp(logF) / binHz), 1), fftSize / 2)
    }
    var builtBands: [Band] = []
    for i in 0..<numBands {
      let lo = edges[i]
      let hi = max(edges[i + 1], lo + 1)
      if lo < fftSize / 2 { builtBands.append(Band(loBin: lo, hiBinExclusive: min(hi, fftSize / 2 + 1))) }
    }
    bands = builtBands
  }

  /// Resets all rolling state — call if the mic is ever actually torn down/restarted (it isn't,
  /// normally; see SharedMicInput), so a fresh session doesn't inherit stale overlap history.
  func reset() {
    tailL = [Float](repeating: 0, count: fftSize - hop)
    tailR = [Float](repeating: 0, count: fftSize - hop)
    olaBuffer = [Float](repeating: 0, count: fftSize)
  }

  /// interleaved: raw stereo PCM16 (L/R interleaved), frames: valid stereo frame count — same
  /// shape SharedMicInput's tap already has on hand. Returns the isolated mono output as PCM16,
  /// same sample count as `frames`. frames MUST be a multiple of `hop` — true for every real call
  /// site (SharedMicInput's chunk size).
  func process(_ interleaved: [Int16], frames: Int) -> [Int16] {
    precondition(frames % hop == 0, "SpatialVoiceMask.process needs a hop-aligned frame count, got \(frames)")
    var out = [Int16](repeating: 0, count: frames)
    var outPos = 0
    var hopStart = 0
    while hopStart < frames {
      var hopL = [Float](repeating: 0, count: hop)
      var hopR = [Float](repeating: 0, count: hop)
      for i in 0..<hop {
        let idx = (hopStart + i) * 2
        hopL[i] = Float(interleaved[idx])
        hopR[i] = Float(interleaved[idx + 1])
      }
      processHop(hopL: hopL, hopR: hopR, out: &out, outPos: outPos)
      outPos += hop
      hopStart += hop
    }
    return out
  }

  private func processHop(hopL: [Float], hopR: [Float], out: inout [Int16], outPos: Int) {
    let fftSize = self.fftSize
    let hop = self.hop

    var winL = [Float](repeating: 0, count: fftSize)
    var winR = [Float](repeating: 0, count: fftSize)
    winL.replaceSubrange(0..<tailL.count, with: tailL)
    winL.replaceSubrange(tailL.count..<fftSize, with: hopL)
    winR.replaceSubrange(0..<tailR.count, with: tailR)
    winR.replaceSubrange(tailR.count..<fftSize, with: hopR)

    // Mono downmix of the SAME window — this is what actually gets masked and sent onward, so
    // tonal balance matches what non-masked consumers used to get.
    var winMono = [Float](repeating: 0, count: fftSize)
    for i in 0..<fftSize { winMono[i] = (winL[i] + winR[i]) / 2 }

    let (reL, imL) = fft(applyWindow(winL, sqrtHann))
    let (reR, imR) = fft(applyWindow(winR, sqrtHann))
    var (reM, imM) = fft(applyWindow(winMono, sqrtHann))

    for band in bands {
      var sumSqL = 0.0
      var sumSqR = 0.0
      for bin in band.loBin..<band.hiBinExclusive {
        sumSqL += Double(reL[bin]) * Double(reL[bin]) + Double(imL[bin]) * Double(imL[bin])
        sumSqR += Double(reR[bin]) * Double(reR[bin]) + Double(imR[bin]) * Double(imR[bin])
      }
      let dbL = dbfsFromPower(sumSqL)
      let dbR = dbfsFromPower(sumSqR)
      let gain: Double
      if max(dbL, dbR) < minBandDbfs {
        gain = 1.0 // no reliable signal either side — pass through rather than guess
      } else {
        let ild = abs(dbL - dbR)
        gain = sigmoid((ild - sigmoidCenterDb) / sigmoidSlopeDb)
      }
      let gainF = Float(gain)
      for bin in band.loBin..<band.hiBinExclusive {
        reM[bin] *= gainF
        imM[bin] *= gainF
        // Mirror bin (fftSize - bin) carries the same band's conjugate for a real-valued signal's
        // negative-frequency half — must get the same gain or the inverse FFT's imaginary part
        // won't cancel to ~0 and the reconstructed audio picks up artifacts.
        if bin > 0 && bin < fftSize / 2 {
          let mirror = fftSize - bin
          reM[mirror] *= gainF
          imM[mirror] *= gainF
        }
      }
    }

    let masked = applyWindow(ifft(reM, imM), sqrtHann) // synthesis window

    // Overlap-add: olaBuffer already holds the previous window's contribution to this region.
    for i in 0..<fftSize { olaBuffer[i] += masked[i] }

    // The first `hop` samples of olaBuffer have now received their full contribution from both
    // the window that produced them as its "new" half last call and this window's "old"-tail
    // half — safe to emit and shift the buffer down by one hop.
    for i in 0..<hop {
      let sample = Int(olaBuffer[i].rounded()).clamped(to: Int(Int16.min)...Int(Int16.max))
      out[outPos + i] = Int16(sample)
    }
    for i in 0..<(fftSize - hop) { olaBuffer[i] = olaBuffer[i + hop] }
    for i in (fftSize - hop)..<fftSize { olaBuffer[i] = 0 }

    tailL = Array(winL[hop..<fftSize])
    tailR = Array(winR[hop..<fftSize])
  }

  private func dbfsFromPower(_ sumSq: Double) -> Double {
    let rms = sqrt(sumSq / Double(fftSize))
    return rms > 0 ? 20 * log10(rms / 32767.0) : -120.0
  }

  private func sigmoid(_ x: Double) -> Double { 1.0 / (1.0 + exp(-x)) }

  private func applyWindow(_ x: [Float], _ w: [Float]) -> [Float] {
    var out = [Float](repeating: 0, count: x.count)
    for i in 0..<x.count { out[i] = x[i] * w[i] }
    return out
  }

  // --- Minimal in-place iterative radix-2 Cooley-Tukey FFT — fftSize=512 is a power of two, no
  // general-N support needed. ---
  private func fft(_ real: [Float]) -> (re: [Float], im: [Float]) {
    var re = real
    var im = [Float](repeating: 0, count: real.count)
    fftInPlace(&re, &im, inverse: false)
    return (re, im)
  }

  private func ifft(_ re: [Float], _ im: [Float]) -> [Float] {
    var reC = re
    var imC = im
    fftInPlace(&reC, &imC, inverse: true)
    // Forward+inverse pair here is unnormalized-forward / 1/N-normalized-inverse, standard convention.
    return reC
  }

  private func fftInPlace(_ re: inout [Float], _ im: inout [Float], inverse: Bool) {
    let n = re.count
    // Bit-reversal permutation.
    var j = 0
    for i in 1..<n {
      var bit = n >> 1
      while j & bit != 0 {
        j ^= bit
        bit >>= 1
      }
      j |= bit
      if i < j {
        re.swapAt(i, j)
        im.swapAt(i, j)
      }
    }
    var len = 2
    while len <= n {
      let ang = (inverse ? 2.0 : -2.0) * Double.pi / Double(len)
      let wReStep = Float(cos(ang))
      let wImStep = Float(sin(ang))
      var i = 0
      while i < n {
        var wRe: Float = 1
        var wIm: Float = 0
        for k in 0..<(len / 2) {
          let uRe = re[i + k]
          let uIm = im[i + k]
          let vRe = re[i + k + len / 2] * wRe - im[i + k + len / 2] * wIm
          let vIm = re[i + k + len / 2] * wIm + im[i + k + len / 2] * wRe
          re[i + k] = uRe + vRe
          im[i + k] = uIm + vIm
          re[i + k + len / 2] = uRe - vRe
          im[i + k + len / 2] = uIm - vIm
          let nextWRe = wRe * wReStep - wIm * wImStep
          let nextWIm = wRe * wImStep + wIm * wReStep
          wRe = nextWRe
          wIm = nextWIm
        }
        i += len
      }
      len <<= 1
    }
    if inverse {
      for i in 0..<n {
        re[i] /= Float(n)
        im[i] /= Float(n)
      }
    }
  }
}

private extension Comparable {
  func clamped(to range: ClosedRange<Self>) -> Self { min(max(self, range.lowerBound), range.upperBound) }
}
