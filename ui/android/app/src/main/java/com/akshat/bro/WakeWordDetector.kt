package com.akshat.bro

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.util.Log
import java.nio.FloatBuffer

/**
 * Ports openWakeWord's streaming inference pipeline (melspectrogram -> embedding -> wakeword
 * classifier, three chained ONNX models) to run natively on-device via AudioRecord + ONNX
 * Runtime — direct Kotlin counterpart of WakeWordDetector.swift (see that file for the fuller
 * design notes; buffer windowing/hop sizes/transform were verified there directly against
 * openWakeWord's own model.py/utils.py, not guessed — kept byte-for-byte identical here).
 *
 * Pipeline per 80ms (1280-sample) audio chunk:
 *   1. melspectrogram.onnx on the last 1760 raw samples (1280 new + 480 samples of lookback
 *      context) -> 8 new mel-spectrogram rows (32 bins each), transformed by x/10+2.
 *   2. embedding_model.onnx on the last 76 accumulated mel rows -> one 96-dim embedding vector.
 *   3. hey_jarvis_v0.1.onnx on the last 16 accumulated embedding vectors -> one score in [0,1].
 * hey_jarvis is a stand-in for "hey bro" until that's actually trained (see project.md) — same
 * pipeline, only the final classifier .onnx file changes once a real "hey bro" model exists.
 *
 * Unlike iOS's AVAudioEngine (which taps the mic at the hardware's native rate and needs an
 * explicit AVAudioConverter down to 16kHz first — a real, previously-buggy step, see that file's
 * comment on it), Android's AudioRecord can be opened at 16kHz mono PCM16 directly. No separate
 * resampling stage exists here because none is needed.
 */
class WakeWordDetector private constructor(private val appContext: Context) {

  companion object {
    private const val TAG = "WakeWordDetector"

    @Volatile private var instance: WakeWordDetector? = null

    fun get(context: Context): WakeWordDetector =
      instance ?: synchronized(this) {
        instance ?: WakeWordDetector(context.applicationContext).also { instance = it }
      }
  }

  private val sampleRate = 16000
  private val chunkSize = 1280 // 80ms @ 16kHz — openWakeWord's native frame size
  private val melLookback = 480 // 3 extra hops of context the melspec model needs
  private val melWindow = 76 // rows of melspectrogram the embedding model consumes
  private val embedWindow = 16 // rows of embedding the wakeword model consumes
  private val melBins = 32
  private val embedDim = 96
  val threshold = 0.5f

  private var ortEnv: OrtEnvironment? = null
  private var melspecSession: OrtSession? = null
  private var embeddingSession: OrtSession? = null
  private var wakewordSession: OrtSession? = null

  // Same roles as WakeWordDetector.swift's rawBuffer/melBuffer/featureBuffer — fixed-capacity,
  // oldest-dropped, grown across chunks.
  private var rawBuffer = ShortArray(0)
  private var melBuffer: MutableList<FloatArray> = mutableListOf()
  private var featureBuffer: MutableList<FloatArray> = mutableListOf()
  private val melBufferCap = 970 // ~10s, matches openWakeWord's melspectrogram_max_len
  private val featureBufferCap = 120 // ~10s, matches openWakeWord's feature_buffer_max_len
  private var chunksProcessed = 0 // warm-up counter — mirrors "zero predictions for first 5 frames"
  private var pending = ShortArray(0) // leftover samples smaller than one full chunk

  // Score can stay above threshold for several consecutive 80ms chunks while the phrase is being
  // said — without this, onTrigger would fire repeatedly for one utterance before stop() (called
  // from the trigger handler, see WakeWordPlugin) actually tears the recorder down. Cleared by
  // start(), so the very next start()/stop() cycle re-arms it.
  private var hasTriggered = false

  private var audioRecord: AudioRecord? = null
  private var recordingThread: Thread? = null

  @Volatile private var recording = false

  /** Called on the calling thread's own background recording thread, NOT the main thread —
   *  callers that touch UI/other native audio (e.g. handing off to BroBackgroundService) must
   *  post back to the main thread themselves, same contract as WakeWordPlugin does. */
  var onTrigger: ((Float) -> Unit)? = null

  var isRunning = false
    private set

  @Synchronized
  fun start() {
    if (isRunning) return

    val env = OrtEnvironment.getEnvironment()
    ortEnv = env
    val opts = OrtSession.SessionOptions()
    melspecSession = env.createSession(readAsset("wakeword_models/melspectrogram.onnx"), opts)
    embeddingSession = env.createSession(readAsset("wakeword_models/embedding_model.onnx"), opts)
    wakewordSession = env.createSession(readAsset("wakeword_models/hey_jarvis_v0.1.onnx"), opts)

    rawBuffer = ShortArray(0)
    melBuffer = MutableList(melWindow) { FloatArray(melBins) { 1.0f } }
    featureBuffer = mutableListOf()
    chunksProcessed = 0
    pending = ShortArray(0)
    hasTriggered = false

    val minBuf = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val bufSize = if (minBuf > 0) minBuf * 4 else sampleRate * 2
    val record = AudioRecord(
      MediaRecorder.AudioSource.MIC, sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize,
    )
    audioRecord = record
    recording = true
    record.startRecording()
    recordingThread = Thread {
      val buf = ShortArray(chunkSize)
      while (recording) {
        val read = record.read(buf, 0, buf.size)
        if (read > 0) feed(buf.copyOfRange(0, read))
      }
    }.also { it.start() }

    isRunning = true
    Log.i(TAG, "started — listening for wake word")
  }

  @Synchronized
  fun stop() {
    if (!isRunning) return
    recording = false
    try {
      recordingThread?.join(500)
    } catch (e: InterruptedException) {
      /* fine — we're tearing down anyway */
    }
    recordingThread = null
    try {
      audioRecord?.stop()
    } catch (e: Exception) {
      /* already stopped */
    }
    audioRecord?.release()
    audioRecord = null
    melspecSession?.close(); melspecSession = null
    embeddingSession?.close(); embeddingSession = null
    wakewordSession?.close(); wakewordSession = null
    ortEnv = null
    isRunning = false
    Log.i(TAG, "stopped")
  }

  private fun readAsset(path: String): ByteArray = appContext.assets.open(path).use { it.readBytes() }

  // --- Chunking ---

  private fun feed(samples: ShortArray) {
    pending += samples
    while (pending.size >= chunkSize) {
      val chunk = pending.copyOfRange(0, chunkSize)
      pending = pending.copyOfRange(chunkSize, pending.size)
      processChunk(chunk)
    }
  }

  private fun processChunk(chunk: ShortArray) {
    rawBuffer += chunk
    val maxRaw = chunkSize + melLookback + chunkSize * 4 // slack; doesn't need to be exact
    if (rawBuffer.size > maxRaw) rawBuffer = rawBuffer.copyOfRange(rawBuffer.size - maxRaw, rawBuffer.size)

    // Need chunkSize + melLookback samples of context for the melspectrogram model; pad the
    // front with zeros until enough real history has accumulated (first ~0.5s after start()).
    val needed = chunkSize + melLookback
    var window = rawBuffer
    if (window.size < needed) {
      window = ShortArray(needed - window.size) + window
    } else if (window.size > needed) {
      window = window.copyOfRange(window.size - needed, window.size)
    }

    val melRows = runMelspectrogram(window) ?: return
    melBuffer.addAll(melRows)
    if (melBuffer.size > melBufferCap) melBuffer = melBuffer.subList(melBuffer.size - melBufferCap, melBuffer.size).toMutableList()

    if (melBuffer.size < melWindow) return
    val melSlice = melBuffer.subList(melBuffer.size - melWindow, melBuffer.size)
    val embedding = runEmbedding(melSlice) ?: return
    featureBuffer.add(embedding)
    if (featureBuffer.size > featureBufferCap) featureBuffer = featureBuffer.subList(featureBuffer.size - featureBufferCap, featureBuffer.size).toMutableList()

    chunksProcessed++
    if (chunksProcessed <= 5 || featureBuffer.size < embedWindow) return

    val featureSlice = featureBuffer.subList(featureBuffer.size - embedWindow, featureBuffer.size)
    val score = runWakeword(featureSlice) ?: return

    // Heartbeat so "is it actually listening" is answerable from logcat without waiting on a
    // real trigger — every ~2s (25 chunks * 80ms), not every chunk, to keep this readable.
    if (chunksProcessed % 25 == 0) Log.d(TAG, "listening — score=$score")

    if (score > threshold && !hasTriggered) {
      hasTriggered = true
      onTrigger?.invoke(score)
    }
  }

  // --- Model calls ---
  // Input/output tensor names below match WakeWordDetector.swift's — read directly off each
  // bundled .onnx model's own graph, not guessed. `.floatBuffer` reads the tensor's raw flat data
  // regardless of its declared rank, same approach as the Swift version's raw tensorData() bytes
  // — simpler and less error-prone than reshaping through ONNX Runtime's nested Java array output.

  private fun runMelspectrogram(samples: ShortArray): List<FloatArray>? {
    val session = melspecSession ?: return null
    val env = ortEnv ?: return null
    return try {
      val floats = FloatArray(samples.size) { samples[it].toFloat() }
      OnnxTensor.createTensor(env, FloatBuffer.wrap(floats), longArrayOf(1, floats.size.toLong())).use { input ->
        session.run(mapOf("input" to input)).use { outputs ->
          val tensor = outputs[0] as OnnxTensor
          val fb = tensor.floatBuffer
          val flat = FloatArray(fb.remaining())
          fb.get(flat)
          // Raw shape is [time, 1, ?, 32], squeezed to [time, 32] in openWakeWord — with our
          // fixed 1760-sample input this is always [8, 32] (verified directly against the
          // Python model, same as the Swift port).
          val rows = flat.size / melBins
          (0 until rows).map { r ->
            FloatArray(melBins) { c -> flat[r * melBins + c] / 10.0f + 2.0f } // melspec_transform
          }
        }
      }
    } catch (e: Exception) {
      Log.e(TAG, "melspectrogram error", e)
      null
    }
  }

  private fun runEmbedding(melRows: List<FloatArray>): FloatArray? {
    val session = embeddingSession ?: return null
    val env = ortEnv ?: return null
    return try {
      val flat = FloatArray(melWindow * melBins)
      var i = 0
      for (row in melRows) { row.copyInto(flat, i); i += melBins }
      val shape = longArrayOf(1, melWindow.toLong(), melBins.toLong(), 1)
      OnnxTensor.createTensor(env, FloatBuffer.wrap(flat), shape).use { input ->
        session.run(mapOf("input_1" to input)).use { outputs ->
          val tensor = outputs[0] as OnnxTensor
          val fb = tensor.floatBuffer
          val out = FloatArray(fb.remaining()) // already [96]
          fb.get(out)
          out
        }
      }
    } catch (e: Exception) {
      Log.e(TAG, "embedding error", e)
      null
    }
  }

  private fun runWakeword(featureRows: List<FloatArray>): Float? {
    val session = wakewordSession ?: return null
    val env = ortEnv ?: return null
    return try {
      val flat = FloatArray(embedWindow * embedDim)
      var i = 0
      for (row in featureRows) { row.copyInto(flat, i); i += embedDim }
      val shape = longArrayOf(1, embedWindow.toLong(), embedDim.toLong())
      OnnxTensor.createTensor(env, FloatBuffer.wrap(flat), shape).use { input ->
        session.run(mapOf("x.1" to input)).use { outputs ->
          val tensor = outputs[0] as OnnxTensor
          val fb = tensor.floatBuffer
          if (fb.remaining() == 0) null else fb.get(0)
        }
      }
    } catch (e: Exception) {
      Log.e(TAG, "wakeword error", e)
      null
    }
  }
}
