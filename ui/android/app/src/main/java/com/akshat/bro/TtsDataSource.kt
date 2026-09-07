package com.akshat.bro

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.ResponseBody
import java.io.IOException
import java.io.InputStream

/** A Media3 DataSource that always performs the SAME fixed OkHttp request (built once, up front,
 *  by the caller) regardless of the DataSpec ExoPlayer hands it — Media3's own MediaItem/DataSpec
 *  model is GET-URI shaped, with no first-class "POST with a JSON body" concept the way our /tts
 *  endpoint needs, so this bypasses that mismatch entirely: `open()` ignores dataSpec.uri and just
 *  executes `request` directly, exposing the response body as a readable stream ExoPlayer can pull
 *  from as it buffers. This is what actually lets ExoPlayer's progressive playback (play what's
 *  arrived, keep fetching the rest) work against a POST endpoint at all — see
 *  fetchAndPlayFishTts's own comment for why MediaPlayer (Android's older, simpler player) can't
 *  do this safely: it has no equivalent of the browser's MediaSource/SourceBuffer, and faking one
 *  with a pipe deadlocks (confirmed directly, live: setDataSource on a pipe can block reading
 *  ahead to probe the format, forever, if nothing's been written to it yet). */
@UnstableApi
class TtsHttpDataSource(private val client: OkHttpClient, private val request: Request) : BaseDataSource(/* isNetwork= */ true) {
  private var call: Call? = null
  private var responseBody: ResponseBody? = null
  private var input: InputStream? = null
  private var bytesRemaining: Long = C.LENGTH_UNSET.toLong()
  private var openedUri: Uri? = null

  // Total bytes actually read across this open() — logged at EOF/close/error so a stalled
  // playback's last log line shows exactly how much (if any) audio actually arrived before it
  // stopped, not just "it stopped somewhere."
  private var totalRead: Long = 0
  private var readCount: Int = 0
  private val openedAtMs = System.currentTimeMillis()

  // Runs on ExoPlayer's own internal loading thread, never the main thread — blocking here is
  // exactly as safe as OkHttp's enqueue() callback thread was for the old download-first path.
  override fun open(dataSpec: DataSpec): Long {
    openedUri = dataSpec.uri
    transferInitializing(dataSpec)
    BroBackgroundService.instance?.remoteLog("tts-datasource: open() calling")
    val newCall = client.newCall(request)
    call = newCall
    val response = try {
      newCall.execute()
    } catch (e: Exception) {
      // Confirmed directly as a real gap while debugging a stuck-forever playback: nothing here
      // used to log a network-level failure at all — added while chasing why a reply's audio
      // seemingly finished streaming server-side but never resolved client-side.
      BroBackgroundService.instance?.remoteLog("tts-datasource: newCall.execute() threw — ${e.javaClass.simpleName}: ${e.message}")
      throw e
    }
    if (!response.isSuccessful) {
      response.close()
      throw IOException("TTS request failed: HTTP ${response.code}")
    }
    val body = response.body
    if (body == null) {
      response.close()
      throw IOException("TTS response had no body")
    }
    responseBody = body
    input = body.byteStream()
    val contentLength = body.contentLength()
    bytesRemaining = if (contentLength >= 0) contentLength else C.LENGTH_UNSET.toLong()
    BroBackgroundService.instance?.remoteLog("tts-datasource: open() succeeded, contentLength=$contentLength")
    transferStarted(dataSpec)
    return bytesRemaining
  }

  override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
    if (length == 0) return 0
    val read = try {
      input?.read(buffer, offset, length) ?: -1
    } catch (e: Exception) {
      // The read() this catches is the actual blocking network call — if this throws (a real
      // SocketTimeoutException, a connection reset, anything), that's a genuine, confirmable
      // network-level failure, as opposed to silently hanging with nothing to show for it.
      BroBackgroundService.instance?.remoteLog(
        "tts-datasource: read() threw after ${System.currentTimeMillis() - openedAtMs}ms, " +
          "totalRead=$totalRead bytes over $readCount reads — ${e.javaClass.simpleName}: ${e.message}"
      )
      throw e
    }
    readCount++
    if (read == -1) {
      BroBackgroundService.instance?.remoteLog(
        "tts-datasource: EOF reached after ${System.currentTimeMillis() - openedAtMs}ms, totalRead=$totalRead bytes over $readCount reads"
      )
      return C.RESULT_END_OF_INPUT
    }
    totalRead += read
    // Heartbeat every 20 reads, not every single one — enough to see "still actively receiving
    // data" vs. a real gap in the timeline without flooding diag.log for every audio chunk.
    if (readCount % 20 == 0) {
      BroBackgroundService.instance?.remoteLog("tts-datasource: still reading — totalRead=$totalRead bytes over $readCount reads")
    }
    if (bytesRemaining != C.LENGTH_UNSET.toLong()) bytesRemaining -= read
    bytesTransferred(read)
    return read
  }

  // Media3's own StatsDataSource wraps every DataSource and asserts THIS is non-null immediately
  // after a successful open() (confirmed directly, live: NullPointerException at
  // StatsDataSource.open, Assertions.checkNotNull — this null was silently breaking every single
  // reply, all of them quietly falling back to the robotic on-device voice with no other symptom).
  // The real request always goes to the fixed `request` above regardless of dataSpec.uri (see this
  // class's own top comment), but Media3 still wants SOME uri to report back once opened, so
  // return whatever URI it thinks it asked for.
  override fun getUri(): Uri? = openedUri

  override fun close() {
    BroBackgroundService.instance?.remoteLog("tts-datasource: close() — totalRead=$totalRead bytes over $readCount reads, ${System.currentTimeMillis() - openedAtMs}ms since open")
    try { input?.close() } catch (e: Exception) { /* already closed */ }
    input = null
    try { responseBody?.close() } catch (e: Exception) { /* already closed */ }
    responseBody = null
    call?.cancel()
    call = null
    transferEnded()
  }
}

/** Factory that hands out a fresh TtsHttpDataSource per open — Media3 calls createDataSource()
 *  once per playback attempt, same one-shot-per-utterance lifecycle fetchAndPlayFishTts already
 *  uses for its OkHttp call and player instance. `requestFactory` (not a plain `Request`) so a
 *  retry — should ExoPlayer ever internally reopen the source — builds a fresh, unconsumed
 *  request rather than replaying one whose body/state OkHttp already used. */
@UnstableApi
class TtsDataSourceFactory(private val client: OkHttpClient, private val requestFactory: () -> Request) : DataSource.Factory {
  override fun createDataSource(): DataSource = TtsHttpDataSource(client, requestFactory())
}
