package com.akshat.bro

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Continuous, per-frequency-band spatial voice isolation off the same real stereo feed
 * ProximityGate already reads (see SharedMicInput's header for how the two-mic capture was
 * confirmed genuine, and ProximityGate for the raw ILD signal this builds on). Replaces
 * ProximityGate's old job of gating WHETHER to listen at all with something that runs on every
 * frame regardless: turning down whichever frequency content of THIS INSTANT isn't dominant in
 * the near mic, live, the same way a graphic EQ's sliders would move automatically ~60x/sec —
 * not a per-utterance decision, not a lookahead, not a separate "stream" per speaker. There is no
 * per-speaker stream to split apart; there is one mixed signal, continuously re-weighted band by
 * band by which mic each band is louder in right now.
 *
 * No model, no enrollment, no training — deliberately, by request, after the two neural
 * target-speaker-extraction options that were actually investigated (OpenSpeakerBeam-SS: only
 * public checkpoint hard-clips 38% of samples, negative SI-SNR, confirmed directly; WeSep: no
 * pretrained weights at all, training-toolkit-only) both turned out to need a real training run
 * before being trustworthy for anything live. This is pure arithmetic on two channels already
 * being captured, so it adds no inference latency at all — just one small FFT window's worth of
 * unavoidable buffering (see WINDOW_LATENCY_MS below).
 *
 * Mirrors what Apple's Voice Isolation actually does per public patents/description (beamforming
 * off mic-array geometry, not per-speaker ML classification) — this device's exact two-mic
 * geometry (confirmed via StereoProximityTest) is the same raw ingredient, just applied
 * continuously per band instead of as ProximityGate's binary near/far gate.
 *
 * --- How it works, concretely, per HOP (16ms) ---
 * 1. Keep a short rolling tail (FFT_SIZE - HOP samples) per channel so each analysis window
 *    straddles two hops (50% overlap), same as any STFT.
 * 2. FFT both channels' windowed samples.
 * 3. Group bins into NUM_BANDS log-spaced bands (low-frequency detail matters more for speech
 *    than high, same reasoning as a mel/bark scale).
 * 4. Per band: compare this instant's energy across the two mics (in dB) — this IS the same ILD
 *    ProximityGate computes, just per-band instead of broadband, per ~16ms hop instead of per
 *    80ms chunk, AND unsigned (see the abs() at the gain computation below) — whichever mic is
 *    louder is treated as "near," not a fixed "bottom mic must be the loud one." Someone speaking
 *    closer to the top mic gets isolated exactly the same as someone speaking closer to the
 *    bottom one; only a roughly-equal reading (neither mic meaningfully closer) means "far."
 * 5. Map that per-band |ILD| through a smooth sigmoid into a 0..1 gain (either mic clearly
 *    dominant -> gain near 1, passed through; roughly-equal-loudness band -> gain near 0, turned
 *    down) — smooth, not the hard NEAR/FAR binary ProximityGate used, so there's no audible
 *    on/off snap.
 * 6. Apply that gain to the MONO DOWNMIX's spectrum for this window (not just the near channel
 *    alone — keeps the same tonal balance existing consumers already expect), inverse-FFT, and
 *    overlap-add into the output stream.
 *
 * Biased toward NOT attenuating when uncertain (near-silence bands pass through unchanged rather
 * than being forced to zero) — a dropped syllable is unrecoverable downstream, a little residual
 * noise is exactly what Deepgram already has to tolerate anyway.
 */
object SpatialVoiceMask {
  private const val FFT_SIZE = 512 // 32ms @ 16kHz
  private const val HOP = 256 // 16ms — 50% overlap, so each SharedMicInput chunk (1280 samples,
  // 80ms) divides into exactly 5 hops with no remainder.
  private const val NUM_BANDS = 24 // roughly bark-scale resolution — enough to separate speech's
  // formant structure band-by-band without the per-bin cost/noise of masking every one of the
  // 257 individual FFT bins independently.
  private const val MIN_FREQ_HZ = 80.0 // below typical speech F0 floor
  private const val MAX_FREQ_HZ = 7900.0 // just under Nyquist (8000 @ 16kHz)

  // Same center-of-transition framing as ProximityGate's NEAR_THRESHOLD_DB(9.0)/FAR_THRESHOLD_DB
  // (6.0) pair, but continuous here instead of hysteresis-gated — SIGMOID_CENTER_DB sits at
  // their midpoint, SIGMOID_SLOPE_DB controls how sharp the pass/attenuate transition is (smaller
  // = sharper, closer to ProximityGate's old hard cutoff; larger = gentler, less likely to chop a
  // band that's only barely on the wrong side of the line for one frame). Same
  // hand-tune-against-real-use status as every constant in ProximityGate — start here, adjust
  // live against how @Akshat actually holds/wears the device.
  private const val SIGMOID_CENTER_DB = 7.5
  private const val SIGMOID_SLOPE_DB = 3.0

  // Below this per-band energy floor (roughly dBFS, same convention as ProximityGate's
  // MIN_SIGNAL_DBFS), the L/R ratio is noise-floor jitter, not signal — force gain to 1.0 (pass
  // through unchanged) rather than trust the ratio, same "don't lose real audio on a coin flip"
  // reasoning as ProximityGate's own floor, but inverted: that gate defaults to FAR (safe to miss
  // a trigger) on uncertain signal, this defaults to PASS (safe to not destroy real speech) on
  // uncertain signal — the two gates protect against opposite failure modes.
  private const val MIN_BAND_DBFS = -50.0

  // Periodic (not symmetric) Hann — denominator is FFT_SIZE, not FFT_SIZE-1 — deliberately: with
  // 50% overlap and sqrt-Hann on both analysis and synthesis sides, only the periodic form sums
  // to an exactly constant 1.0 across the overlap region (true COLA). The symmetric form (the
  // usual textbook Hann, denominator N-1) is close but leaves a small ripple in reconstructed
  // amplitude — cheap to get right, so get it right.
  private val hannWindow = FloatArray(FFT_SIZE) { i ->
    (0.5 - 0.5 * cos(2.0 * PI * i / FFT_SIZE)).toFloat()
  }
  // sqrt-Hann on both analysis and synthesis sides is the standard COLA-safe choice for 50%
  // overlap-add — the two windows multiply out to a flat unity gain across the overlap region.
  private val sqrtHann = FloatArray(FFT_SIZE) { i -> sqrt(hannWindow[i].toDouble()).toFloat() }

  // Persistent across chunks (this device's mic never restarts mid-session — see SharedMicInput's
  // header) so the very first hop of a new chunk still has real history to window against instead
  // of zeros at every chunk boundary.
  private var tailL = FloatArray(FFT_SIZE - HOP)
  private var tailR = FloatArray(FFT_SIZE - HOP)
  // Overlap-add accumulator for the output — one FFT_SIZE window wider than a single hop so the
  // next window's contribution has somewhere to land before this hop is finalized and shifted out.
  private var olaBuffer = FloatArray(FFT_SIZE)

  // Precomputed band edges (bin index ranges), log-spaced — built once, reused every hop.
  private data class Band(val loBin: Int, val hiBinExclusive: Int)
  private val bands: List<Band> = run {
    val binHz = 16000.0 / FFT_SIZE
    val logLo = kotlin.math.ln(MIN_FREQ_HZ)
    val logHi = kotlin.math.ln(MAX_FREQ_HZ)
    val edges = (0..NUM_BANDS).map { i ->
      val logF = logLo + (logHi - logLo) * i / NUM_BANDS
      (kotlin.math.exp(logF) / binHz).toInt().coerceIn(1, FFT_SIZE / 2)
    }
    (0 until NUM_BANDS).mapNotNull { i ->
      val lo = edges[i]
      val hi = max(edges[i + 1], lo + 1)
      if (lo < FFT_SIZE / 2) Band(lo, min(hi, FFT_SIZE / 2 + 1)) else null
    }
  }

  /** Resets all rolling state — call if the mic is ever actually torn down/restarted (it isn't,
   *  normally; see SharedMicInput), so a fresh session doesn't inherit stale overlap history. */
  fun reset() {
    tailL = FloatArray(FFT_SIZE - HOP)
    tailR = FloatArray(FFT_SIZE - HOP)
    olaBuffer = FloatArray(FFT_SIZE)
  }

  /** interleaved: raw stereo PCM16 (L/R interleaved), frames: valid stereo frame count — same
   *  shape SharedMicInput's recording thread already has on hand. Returns the isolated mono
   *  output as PCM16, same sample count as `frames` (one hop's worth may lag by up to
   *  FFT_SIZE-HOP samples behind the input due to the analysis window's lookback — see the
   *  class-level latency note; this function still returns exactly `frames` output samples per
   *  call so callers never have to reason about a variable-length queue). frames MUST be a
   *  multiple of HOP — true for every real call site (SharedMicInput's READ_CHUNK_FRAMES=1280).
   */
  fun process(interleaved: ShortArray, frames: Int): ShortArray {
    require(frames % HOP == 0) { "SpatialVoiceMask.process needs a HOP-aligned frame count, got $frames" }
    val out = ShortArray(frames)
    var outPos = 0
    var hopStart = 0
    while (hopStart < frames) {
      val hopL = FloatArray(HOP)
      val hopR = FloatArray(HOP)
      for (i in 0 until HOP) {
        val idx = (hopStart + i) * 2
        hopL[i] = interleaved[idx].toFloat()
        hopR[i] = interleaved[idx + 1].toFloat()
      }
      processHop(hopL, hopR, out, outPos)
      outPos += HOP
      hopStart += HOP
    }
    return out
  }

  private fun processHop(hopL: FloatArray, hopR: FloatArray, out: ShortArray, outPos: Int) {
    // Build the full analysis window: [previous tail][this hop], for both channels.
    val winL = FloatArray(FFT_SIZE)
    val winR = FloatArray(FFT_SIZE)
    System.arraycopy(tailL, 0, winL, 0, tailL.size)
    System.arraycopy(hopL, 0, winL, tailL.size, HOP)
    System.arraycopy(tailR, 0, winR, 0, tailR.size)
    System.arraycopy(hopR, 0, winR, tailR.size, HOP)

    // Mono downmix of the SAME window — this is what actually gets masked and sent onward,
    // so tonal balance matches what non-masked consumers used to get.
    val winMono = FloatArray(FFT_SIZE) { i -> (winL[i] + winR[i]) / 2f }

    // Analysis window + FFT, one real/imag pair per channel (mono re-uses winMono's spectrum;
    // L/R spectra are only used to compute per-band levels, never reconstructed from directly).
    val (reL, imL) = fft(applyWindow(winL, sqrtHann))
    val (reR, imR) = fft(applyWindow(winR, sqrtHann))
    val (reM, imM) = fft(applyWindow(winMono, sqrtHann))

    for (band in bands) {
      var sumSqL = 0.0
      var sumSqR = 0.0
      for (bin in band.loBin until band.hiBinExclusive) {
        sumSqL += reL[bin] * reL[bin] + imL[bin] * imL[bin]
        sumSqR += reR[bin] * reR[bin] + imR[bin] * imR[bin]
      }
      val dbL = dbfsFromPower(sumSqL)
      val dbR = dbfsFromPower(sumSqR)
      val gain = if (max(dbL, dbR) < MIN_BAND_DBFS) {
        1.0 // no reliable signal either side — pass through rather than guess, see class header
      } else {
        // abs(), NOT signed like ProximityGate's ILD — deliberately. ProximityGate only ever
        // needs to recognize ONE fixed direction (bottom mic near mouth, confirmed live for that
        // one held-phone orientation) because it's a single global trigger. This mask has to work
        // whichever mic ends up closer to @Akshat's mouth (worn/held differently, or capturing
        // his voice off the top mic instead of the bottom one) — the physics is symmetric: the
        // NEAR mic is whichever one reads louder, not "L specifically." Using abs() means a big
        // gap in EITHER direction reads as near/pass; only a small gap (roughly-equal-loudness,
        // meaning neither mic is meaningfully closer to the source) reads as far/suppress.
        val ild = kotlin.math.abs(dbL - dbR)
        sigmoid((ild - SIGMOID_CENTER_DB) / SIGMOID_SLOPE_DB)
      }
      for (bin in band.loBin until band.hiBinExclusive) {
        reM[bin] *= gain.toFloat()
        imM[bin] *= gain.toFloat()
        // Mirror bin (FFT_SIZE - bin) carries the same band's conjugate for a real-valued
        // signal's negative-frequency half — must get the same gain or the inverse FFT's
        // imaginary part won't cancel to ~0 and the reconstructed audio picks up artifacts.
        if (bin > 0 && bin < FFT_SIZE / 2) {
          val mirror = FFT_SIZE - bin
          reM[mirror] *= gain.toFloat()
          imM[mirror] *= gain.toFloat()
        }
      }
    }

    val masked = applyWindow(ifft(reM, imM), sqrtHann) // synthesis window

    // Overlap-add: olaBuffer already holds the previous window's contribution to this region.
    for (i in 0 until FFT_SIZE) olaBuffer[i] += masked[i]

    // The first HOP samples of olaBuffer have now received their full contribution from both the
    // window that produced them as its "new" half last call and this window's "old"-tail half —
    // safe to emit and shift the buffer down by one hop.
    for (i in 0 until HOP) {
      val sample = olaBuffer[i].toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
      out[outPos + i] = sample.toShort()
    }
    System.arraycopy(olaBuffer, HOP, olaBuffer, 0, FFT_SIZE - HOP)
    for (i in FFT_SIZE - HOP until FFT_SIZE) olaBuffer[i] = 0f

    tailL = winL.copyOfRange(HOP, FFT_SIZE)
    tailR = winR.copyOfRange(HOP, FFT_SIZE)
  }

  private fun dbfsFromPower(sumSq: Double): Double {
    val rms = sqrt(sumSq / FFT_SIZE)
    return if (rms > 0) 20 * log10(rms / 32767.0) else -120.0
  }

  private fun sigmoid(x: Double): Double = 1.0 / (1.0 + kotlin.math.exp(-x))

  private fun applyWindow(x: FloatArray, w: FloatArray): FloatArray =
    FloatArray(x.size) { i -> x[i] * w[i] }

  // --- Minimal in-place iterative radix-2 Cooley-Tukey FFT — FFT_SIZE=512 is a power of two, no
  // general-N support needed. No external DSP dependency on purpose, matching this codebase's
  // "plain, no framework" bias elsewhere (see ui/www's own plain-JS choice). ---
  private fun fft(real: FloatArray): Pair<FloatArray, FloatArray> {
    val re = real.copyOf()
    val im = FloatArray(real.size)
    fftInPlace(re, im, inverse = false)
    return re to im
  }

  private fun ifft(re: FloatArray, im: FloatArray): FloatArray {
    val reC = re.copyOf()
    val imC = im.copyOf()
    fftInPlace(reC, imC, inverse = true)
    // Forward+inverse pair here is unnormalized-forward / 1/N-normalized-inverse, standard convention.
    return reC
  }

  private fun fftInPlace(re: FloatArray, im: FloatArray, inverse: Boolean) {
    val n = re.size
    // Bit-reversal permutation.
    var j = 0
    for (i in 1 until n) {
      var bit = n shr 1
      while (j and bit != 0) {
        j = j xor bit
        bit = bit shr 1
      }
      j = j or bit
      if (i < j) {
        var tmp = re[i]; re[i] = re[j]; re[j] = tmp
        tmp = im[i]; im[i] = im[j]; im[j] = tmp
      }
    }
    var len = 2
    while (len <= n) {
      val ang = (if (inverse) 2.0 else -2.0) * PI / len
      val wReStep = cos(ang).toFloat()
      val wImStep = sin(ang).toFloat()
      var i = 0
      while (i < n) {
        var wRe = 1f
        var wIm = 0f
        for (k in 0 until len / 2) {
          val uRe = re[i + k]
          val uIm = im[i + k]
          val vRe = re[i + k + len / 2] * wRe - im[i + k + len / 2] * wIm
          val vIm = re[i + k + len / 2] * wIm + im[i + k + len / 2] * wRe
          re[i + k] = uRe + vRe
          im[i + k] = uIm + vIm
          re[i + k + len / 2] = uRe - vRe
          im[i + k + len / 2] = uIm - vIm
          val nextWRe = wRe * wReStep - wIm * wImStep
          val nextWIm = wRe * wImStep + wIm * wReStep
          wRe = nextWRe
          wIm = nextWIm
        }
        i += len
      }
      len = len shl 1
    }
    if (inverse) {
      for (i in 0 until n) {
        re[i] = re[i] / n
        im[i] = im[i] / n
      }
    }
  }
}
