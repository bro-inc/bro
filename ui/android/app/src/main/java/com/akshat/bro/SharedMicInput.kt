package com.akshat.bro

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Log
import org.json.JSONObject
import kotlin.math.log10
import kotlin.math.sqrt

/**
 * The single owner of the app's microphone for its entire lifetime — one AudioRecord, opened once
 * and never released during normal operation, with samples routed to whichever consumer (wake-word
 * detection, or an active command/answer-window capture) is currently selected via `mode`. Direct
 * Kotlin counterpart of SharedMicInput.swift (the `voicereg` branch's iOS app) — see that file's
 * header for the full story of why this exists: repeatedly tearing down and recreating real audio
 * hardware on every wake-word <-> active-listen handoff was confirmed there, directly and
 * repeatedly on real hardware, to be genuinely non-deterministic (the exact same stop-then-start
 * call sequence sometimes just fails, no code-level difference between the successful and failing
 * case). No amount of retry tuning fixes a coin flip; the fix is to stop flipping it — open the
 * hardware once, and switch what happens to its audio in software (an enum + a couple of
 * closures) instead. Switching `mode` can't fail the way opening/starting a fresh AudioRecord can.
 *
 * Captures real CHANNEL_IN_STEREO now, not mono — confirmed directly (StereoProximityTest, see
 * git history/project notes) that this device hands back two genuinely distinct physical mics,
 * not a duplicated fake stereo: sustained, directionally-consistent inter-channel level
 * differences up to 24dB during close/loud events, vs. small noisy near-zero differences during
 * quiet stretches. That raw stereo feeds ProximityGate (see that file) on every chunk, always,
 * regardless of `mode` — proximity sensing runs continuously, independent of whether wake-word or
 * an active capture currently owns the mono-downmixed audio. Existing consumers (WakeWordDetector,
 * BroBackgroundService's command capture) still get plain mono ShortArray — but it's no longer a
 * flat L+R average. SpatialVoiceMask (see that file for the full mechanism) turns each stereo
 * chunk into a continuously isolated mono signal instead: per frequency band, per ~16ms, whichever
 * mic that band is louder in right now decides how much of it passes through — someone else
 * talking nearby gets turned down live, without ever needing to know whose voice it is. Neither
 * consumer has to know stereo capture (or the masking) exists underneath; they just get cleaner
 * mono than a flat downmix would give them.
 */
object SharedMicInput {
  private const val TAG = "SharedMicInput"
  private const val SAMPLE_RATE = 16000
  private const val READ_CHUNK_FRAMES = 1280 // 80ms @ 16kHz, per channel — matches WakeWordDetector's native frame size

  enum class Mode { IDLE, WAKE_WORD, CAPTURE }

  @Volatile var mode: Mode = Mode.IDLE
    private set

  @Volatile private var isRunning = false
  private var audioRecord: AudioRecord? = null
  private var recordingThread: Thread? = null
  @Volatile private var recording = false

  private var wakeWordSink: ((ShortArray) -> Unit)? = null
  private var captureSink: ((ShortArray) -> Unit)? = null

  /** Starts the mic once, for the app's whole lifetime — a no-op past the first successful call.
   *  Safe to call from multiple places (WakeWordDetector and BroBackgroundService both do, since
   *  either could plausibly be the first thing that needs the mic) without any coordination
   *  between them. */
  @Synchronized
  fun startIfNeeded() {
    if (isRunning) return
    val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT)
    val bufSize = if (minBuf > 0) minBuf * 4 else SAMPLE_RATE * 2 * 2
    val record = AudioRecord(
      MediaRecorder.AudioSource.MIC, SAMPLE_RATE, AudioFormat.CHANNEL_IN_STEREO, AudioFormat.ENCODING_PCM_16BIT, bufSize,
    )
    if (record.state != AudioRecord.STATE_INITIALIZED) {
      Log.e(TAG, "AudioRecord failed to initialize (state=${record.state}) — mic unavailable this session")
      record.release()
      return
    }
    audioRecord = record
    recording = true
    record.startRecording()
    recordingThread = Thread {
      // Interleaved L/R, so a READ_CHUNK_FRAMES-frame chunk is 2x that many shorts.
      val interleaved = ShortArray(READ_CHUNK_FRAMES * 2)
      while (recording) {
        val read = record.read(interleaved, 0, interleaved.size)
        if (read <= 0) continue
        val frames = read / 2
        ProximityGate.onChunk(interleaved, frames)
        // SpatialVoiceMask.process needs a HOP(256)-aligned frame count — true for every real
        // read here (READ_CHUNK_FRAMES=1280 is 5 full hops) except a short last read right before
        // the stream stops, which just falls back to the old flat downmix rather than crash.
        val monoChunk = if (frames % 256 == 0) {
          SpatialVoiceMask.process(interleaved, frames)
        } else {
          ShortArray(frames) { i -> ((interleaved[i * 2] + interleaved[i * 2 + 1]) / 2).toShort() }
        }
        when (mode) {
          Mode.IDLE -> {} // samples arrive and are simply dropped
          Mode.WAKE_WORD -> wakeWordSink?.invoke(monoChunk)
          Mode.CAPTURE -> captureSink?.invoke(monoChunk)
        }
      }
    }.also { it.start() }
    isRunning = true
    Log.i(TAG, "started — persists for the app's lifetime, never restarted")
  }

  /** Registered once by WakeWordDetector. Doesn't change `mode` itself — call setMode(WAKE_WORD)
   *  (or WakeWordDetector.start(), which does both) to actually route samples here. */
  fun setWakeWordSink(sink: ((ShortArray) -> Unit)?) {
    wakeWordSink = sink
  }

  fun setMode(newMode: Mode) {
    mode = newMode
  }

  /** Registers a capture sink and switches to CAPTURE mode in one call — used by
   *  BroBackgroundService's command/answer-window listening. */
  fun startCapture(sink: (ShortArray) -> Unit) {
    captureSink = sink
    mode = Mode.CAPTURE
  }

  /** Clears the capture sink and drops back to idle — callers that want wake-word listening
   *  resumed immediately after should call setMode(WAKE_WORD) (or WakeWordDetector.start())
   *  themselves right after, same as before. */
  fun stopCapture() {
    captureSink = null
    mode = Mode.IDLE
  }
}

/**
 * Real-time proximity sensing off SharedMicInput's raw stereo feed — turns the confirmed
 * inter-channel level difference (ILD) signal from StereoProximityTest into a live, continuously
 * updated near/far verdict. Runs unconditionally, every chunk, independent of SharedMicInput's
 * `mode`. BroBackgroundService's onStartCommand wires onStateChanged straight into starting a
 * conversation turn — this IS the trigger now, replacing the wake word (see that file's own
 * comments on the swap).
 *
 * All the tunable knobs live at the top on purpose — the whole point of this file for now is
 * iterating these against how @Akshat actually holds/talks to the phone, not the algorithm.
 */
object ProximityGate {
  private const val TAG = "ProximityGate"

  // Signed ILD at/above this counts as NEAR — NOT abs(ILD). Only the bottom mic (channel 0/"L" in
  // dbL - dbR — confirmed directly, live, talking normally reliably reads positive here) being
  // louder counts; the top mic reading louder never does, regardless of magnitude. 9dB raised well
  // above the original 4dB — chosen live, off the proximityBadge's L/R pills, to require a much
  // more decisive close-talking signal than the original threshold's "closer to the far side"
  // framing did.
  private const val NEAR_THRESHOLD_DB = 9.0
  // Hysteresis — once NEAR, only drop back to FAR when signed ILD falls below this LOWER bar.
  // Without a gap between the near/far thresholds, a value hovering right at the boundary would
  // flap state on every single window, which is worse than useless for anything downstream that
  // reacts to the transition (e.g. "gate just opened"). Scaled up with NEAR_THRESHOLD_DB, same
  // proportional gap as the original 4.0/2.5 pair.
  private const val FAR_THRESHOLD_DB = 6.0
  // Rolling average window (in chunks — each chunk is READ_CHUNK_FRAMES=1280 frames, 80ms @
  // 16kHz) — smooths out the real per-chunk jitter StereoProximityTest showed even within one
  // "phase" (e.g. bouncing between +2dB and +11dB while still clearly in the close phase).
  // TEMP EXPERIMENT: set to 1 (no averaging — each chunk's own raw ILD decides NEAR/FAR
  // immediately) to see whether the ~480ms smoothing delay is still needed at all, or whether it
  // was only masking a since-fixed problem. Revert to 6 if false-NEAR chatter comes back.
  private const val SMOOTHING_WINDOW = 1 // was 6 (~480ms)
  // Confirmed directly as a real bug, live: the moment SharedMicInput's AudioRecord actually
  // starts, the first ~1s of chunks can carry handling noise (picking the phone up, a screen
  // tap) or just buffer-priming artifacts, easily reading as a false NEAR — which, wired straight
  // into starting a conversation turn, silently ate the mic for a full ~20-30s answer window
  // before the person had said anything at all. No transitions are reported at all until this
  // much real time has passed since the very first chunk.
  private const val WARMUP_MS = 2_000L
  // isNearOrRecent used to gate whether an already-arrived Deepgram transcript counted (Deepgram's
  // own finalization lag meant a message for something said while genuinely near could land after
  // the phone had already been pulled away). That usage is gone — BroBackgroundService now gates
  // the AUDIO Deepgram receives, at capture time, not its output after the fact (see
  // startContinuousListening's own comment for why). isNearOrRecent's job now is trailing cover on
  // that send-time gate: a real sentence has brief low-signal gaps between words/clauses where ILD
  // legitimately reads FAR for a beat without the person having actually stopped talking — without
  // this grace window, those gaps would each get zeroed out and sent to Deepgram as silence,
  // clipping the tail of a still-continuing thought. 1000ms is long enough to ride out an ordinary
  // mid-sentence pause without holding the gate open long enough to leak much genuinely-far speech.
  private const val NEAR_GRACE_MS = 1_000L
  // Confirmed directly, live: the ILD-based check above (magnitude of dbL - dbR) gets unstable,
  // not just noisy, when both channels are near the noise floor — two near-silent channels can
  // easily swing a *relative* dB difference past NEAR_THRESHOLD_DB on sample noise alone, with
  // neither channel carrying any real signal (confirmed on real logs: constant NEAR/FAR chatter
  // while both channels sat at -65 to -70dBFS the whole time — that's silence, not sound). Gate:
  // at least one channel's raw dBFS must clear this bar before ILD is trusted at all; below it,
  // force FAR regardless of what the ILD math says. -40dBFS is a starting point — same hand-
  // tuning-in-progress status as the two thresholds above.
  private const val MIN_SIGNAL_DBFS = -40.0

  @Volatile var isNear: Boolean = false
    private set
  @Volatile var smoothedIldDb: Double = 0.0
    private set
  @Volatile private var lastNearAtMs: Long = 0L

  /** True if actually near right now, OR was near within the last NEAR_GRACE_MS — see that
   *  constant's own comment for why "right now" alone isn't the right check for gating whether a
   *  just-arrived transcript piece counts. */
  val isNearOrRecent: Boolean
    get() = System.currentTimeMillis() - lastNearAtMs <= NEAR_GRACE_MS

  private val recentIld = ArrayDeque<Double>()
  // Same smoothing as recentIld, applied to the two raw per-mic readings themselves — without
  // this, the badge's L/R pills jump every single ~80ms chunk (confirmed directly, live: too fast
  // to actually read), even though ILD right next to them already looks calm from its own
  // averaging. Same SMOOTHING_WINDOW so all three numbers reflect the same ~480ms of audio.
  private val recentDbL = ArrayDeque<Double>()
  private val recentDbR = ArrayDeque<Double>()
  var onStateChanged: ((near: Boolean, ildDb: Double) -> Unit)? = null
  private var startedAtMs: Long = 0L

  // Heartbeat so "is this actually reading something sane" is answerable from logcat without
  // waiting on a state transition — every ~1s (12 chunks * 80ms), same reasoning as
  // WakeWordDetector's own heartbeat.
  private var chunksProcessed = 0

  /** Called from SharedMicInput's recording thread — `interleaved` is raw L/R PCM16, `frames` is
   *  how many stereo frames are actually valid in it (may be less than the buffer's full size on
   *  a short read). */
  fun onChunk(interleaved: ShortArray, frames: Int) {
    if (frames <= 0) return
    if (startedAtMs == 0L) startedAtMs = System.currentTimeMillis()
    var sumSqL = 0.0
    var sumSqR = 0.0
    for (i in 0 until frames) {
      val l = interleaved[i * 2].toDouble()
      val r = interleaved[i * 2 + 1].toDouble()
      sumSqL += l * l
      sumSqR += r * r
    }
    val rmsL = sqrt(sumSqL / frames)
    val rmsR = sqrt(sumSqR / frames)
    val dbL = if (rmsL > 0) 20 * log10(rmsL / 32767.0) else -96.0
    val dbR = if (rmsR > 0) 20 * log10(rmsR / 32767.0) else -96.0

    recentDbL.addLast(dbL)
    while (recentDbL.size > SMOOTHING_WINDOW) recentDbL.removeFirst()
    recentDbR.addLast(dbR)
    while (recentDbR.size > SMOOTHING_WINDOW) recentDbR.removeFirst()
    val smoothedDbL = recentDbL.average()
    val smoothedDbR = recentDbR.average()
    val ild = dbL - dbR

    recentIld.addLast(ild)
    while (recentIld.size > SMOOTHING_WINDOW) recentIld.removeFirst()
    val smoothed = recentIld.average()
    smoothedIldDb = smoothed

    val hasSignal = maxOf(dbL, dbR) >= MIN_SIGNAL_DBFS
    val wasNear = isNear
    val nowNear = hasSignal && (if (isNear) smoothed >= FAR_THRESHOLD_DB else smoothed >= NEAR_THRESHOLD_DB)
    isNear = nowNear
    if (nowNear) lastNearAtMs = System.currentTimeMillis()
    val warmedUp = System.currentTimeMillis() - startedAtMs >= WARMUP_MS
    if (nowNear != wasNear) {
      if (warmedUp) {
        Log.i(TAG, "${if (nowNear) "NEAR" else "FAR"} — smoothedILD=${"%.1f".format(smoothed)}dB")
        onStateChanged?.invoke(nowNear, smoothed)
      } else {
        Log.d(TAG, "(warming up, ignoring) ${if (nowNear) "NEAR" else "FAR"} — smoothedILD=${"%.1f".format(smoothed)}dB")
      }
    }

    chunksProcessed++
    if (chunksProcessed % 12 == 0) {
      Log.d(TAG, "heartbeat: ${if (isNear) "NEAR" else "far "} smoothedILD=${"%.1f".format(smoothed)}dB rawILD=${"%.1f".format(ild)}dB L=${"%.1f".format(dbL)}dBFS R=${"%.1f".format(dbR)}dBFS")
    }

    // TEMP — pushes to app.js's #proximityBadge for hand-tuning the thresholds above against
    // real behavior, visibly, instead of reading logcat. Throttled to every 2nd chunk (~160ms,
    // ~6/sec) — plenty responsive for a human eye, no reason to push all ~12.5/sec chunks over
    // the JS bridge. Silently a no-op whenever the app isn't foregrounded (forwardRaw returns
    // false when there's no live JS listener) — never queued/cached the way a real wallet
    // request is, this is just a live dial, not something that needs to survive being missed.
    if (chunksProcessed % 2 == 0) {
      val payload = JSONObject().put("near", nowNear).put("ildDb", smoothed).put("dbL", smoothedDbL).put("dbR", smoothedDbR)
      BroBackgroundPlugin.forwardRaw("proximity", payload.toString())
    }
  }
}
