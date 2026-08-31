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

  // Runs on ExoPlayer's own internal loading thread, never the main thread — blocking here is
  // exactly as safe as OkHttp's enqueue() callback thread was for the old download-first path.
  override fun open(dataSpec: DataSpec): Long {
    openedUri = dataSpec.uri
    transferInitializing(dataSpec)
    val newCall = client.newCall(request)
    call = newCall
    val response = newCall.execute()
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
    transferStarted(dataSpec)
    return bytesRemaining
  }

  override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
    if (length == 0) return 0
    val read = input?.read(buffer, offset, length) ?: -1
    if (read == -1) return C.RESULT_END_OF_INPUT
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
