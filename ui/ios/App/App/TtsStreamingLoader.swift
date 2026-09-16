import Foundation
import AVFoundation

/// Direct Swift counterpart of TtsDataSource.kt's TtsHttpDataSource/TtsDataSourceFactory
/// (Android) — bridges the same mismatch: AVPlayer/AVURLAsset's own model is GET-URI shaped, with
/// no first-class "POST with a JSON body" concept the way server.js's /tts endpoint needs, and
/// downloading the whole reply to a file first (the old approach here, before this file existed)
/// meant several seconds of dead air before a long reply started playing — long enough to read as
/// "didn't hear me." This is what lets AVPlayer start playback as bytes ARRIVE instead, same
/// streaming-start behavior Android's ExoPlayer + TtsHttpDataSource path gets.
///
/// Implemented as an AVAssetResourceLoaderDelegate on a custom URL scheme (`bro-tts:`) — AVPlayer
/// hands any request under that scheme to this delegate instead of trying to fetch it itself, so
/// `startLoading` can perform the real POST via URLSession and feed the response's bytes to
/// AVPlayer progressively via `AVAssetResourceLoadingDataRequest.respond(with:)` as they're read,
/// exactly the incremental-delivery role TtsHttpDataSource.read() plays for ExoPlayer. One loader
/// instance per utterance (fresh MediaItem/AVURLAsset each time, same as fetchAndPlayFishTts
/// building a fresh ExoPlayer/MediaSource per call) — no seeking/byte-range support needed, this
/// only ever plays a reply once, start to finish.
final class TtsStreamingLoader: NSObject, AVAssetResourceLoaderDelegate, URLSessionDataDelegate {
  static let scheme = "bro-tts"

  private let request: URLRequest
  private var session: URLSession?
  private var task: URLSessionDataTask?
  private var pendingRequest: AVAssetResourceLoadingRequest?
  private var buffer = Data()
  private var contentLength: Int64 = -1
  private var offsetDelivered: Int64 = 0
  private var finished = false
  private var failed: Error?

  init(request: URLRequest) {
    self.request = request
    super.init()
  }

  func resourceLoader(_ resourceLoader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
    pendingRequest = loadingRequest
    if task == nil {
      let session = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
      self.session = session
      let t = session.dataTask(with: request)
      task = t
      t.resume()
    } else {
      // A second loading request (e.g. AVPlayer re-asking after content info arrived) — serve
      // whatever's already buffered immediately.
      deliverBufferedData()
    }
    return true
  }

  func resourceLoader(_ resourceLoader: AVAssetResourceLoader, didCancel loadingRequest: AVAssetResourceLoadingRequest) {
    if pendingRequest === loadingRequest { pendingRequest = nil }
  }

  // MARK: - URLSessionDataDelegate

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      failed = NSError(domain: "TtsStreamingLoader", code: 1, userInfo: [NSLocalizedDescriptionKey: "TTS request failed"])
      pendingRequest?.finishLoading(with: failed)
      completionHandler(.cancel)
      return
    }
    contentLength = http.expectedContentLength
    if let info = pendingRequest?.contentInformationRequest {
      info.contentType = "public.mp3"
      info.contentLength = contentLength
      info.isByteRangeAccessSupported = false
    }
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    buffer.append(data)
    deliverBufferedData()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    finished = true
    if let error, (error as NSError).code != NSURLErrorCancelled {
      failed = error
      pendingRequest?.finishLoading(with: error)
    } else {
      deliverBufferedData()
      if buffer.isEmpty { pendingRequest?.finishLoading() }
    }
  }

  private func deliverBufferedData() {
    guard let dataRequest = pendingRequest?.dataRequest else { return }
    guard !buffer.isEmpty else {
      if finished { pendingRequest?.finishLoading() }
      return
    }
    dataRequest.respond(with: buffer)
    offsetDelivered += Int64(buffer.count)
    buffer.removeAll(keepingCapacity: true)
    if finished { pendingRequest?.finishLoading() }
  }

  func invalidate() {
    task?.cancel()
    session?.invalidateAndCancel()
  }
}
