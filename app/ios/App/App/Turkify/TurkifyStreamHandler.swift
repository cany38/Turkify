import Foundation
import WebKit

/// Serves `turkifystream://stream/?u=<encoded upstream url>` requests from the
/// web player by proxying the paired computer's own streaming endpoint.
///
/// Why a scheme handler at all: the computer gates every request behind the
/// pairing cookie. The audio element cannot send cookies cross-origin for a
/// plain http address (SameSite), and the cookie must never ride along to a
/// wrong host. So the element asks this handler; the handler attaches the
/// token - looked up per origin from the device store, never handed to the
/// page - and streams the bytes through. Range requests pass upward verbatim,
/// so seeking inside a streamed track works.
final class TurkifyStreamHandler: NSObject, WKURLSchemeHandler {

    private static let schemeHost = "stream"

    private var session: URLSession!
    private let streamDelegate = StreamDelegate()

    override init() {
        super.init()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 600
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: configuration, delegate: streamDelegate, delegateQueue: nil)
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let state = StreamState(task: urlSchemeTask)
        streamDelegate.register(state)

        guard let url = urlSchemeTask.request.url else {
            state.fail(with: URLError(.badURL))
            return
        }

        // The phone's own resolver: the embedded downloader finds the stream
        // and the bytes come straight from the source, no computer involved.
        if url.host == "local" {
            startLocal(state, url: url)
            return
        }

        guard url.host == TurkifyStreamHandler.schemeHost,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let encoded = components.queryItems?.first(where: { $0.name == "u" })?.value,
              let upstream = URL(string: encoded),
              let scheme = upstream.scheme, scheme == "http" || scheme == "https",
              upstream.host != nil, upstream.path.hasPrefix("/api/") else {
            state.fail(with: URLError(.badURL))
            return
        }

        // Cleartext follows the same rule as the transfer engine: only
        // addresses that cannot leave a trusted network may use http.
        if scheme == "http" && !TurkifySupport.isTrustworthyCleartextHost(upstream.host) {
            state.fail(with: URLError(.appTransportSecurityRequiresSecureConnection))
            return
        }

        // The token exists only for paired origins; an unknown origin gets
        // nothing, exactly like the page's other calls.
        guard let token = TurkifyDeviceStore.shared.tokenForOrigin(upstream) else {
            state.fail(with: URLError(.userAuthenticationRequired))
            return
        }

        proxy(state, upstream: upstream, cookie: "turkify_lan=\(token)")
    }

    /// Serves `turkifystream://local/?<query>` from the phone's own resolver.
    ///
    /// The page pre-resolves through `/api/stream/resolve`, which fills the
    /// cache; a request that arrives without one (a cold start, an expired
    /// signed address) resolves here instead, so the element still gets bytes.
    private func startLocal(_ state: StreamState, url: URL) {
        let query = url.query ?? ""
        if let cached = TurkifyStreamCache.take(query) {
            guard let upstream = URL(string: cached) else {
                state.fail(with: URLError(.badURL))
                return
            }
            proxy(state, upstream: upstream, cookie: nil)
            return
        }

        let videoId = TurkifyStreamHandler.queryValue(query, "v")
        let search = TurkifyStreamHandler.queryValue(query, "q")
        let format = TurkifyStreamHandler.queryValue(query, "format")
        let duration = TurkifyStreamHandler.queryValue(query, "duration")
        let source = videoId.isEmpty ? "spotify" : "youtube"
        let value = videoId.isEmpty ? search : videoId
        guard !value.isEmpty else {
            state.fail(with: URLError(.cannotFindHost))
            return
        }

        let reqFormat = format.isEmpty ? "aac" : format
        let expectedDuration = TurkifyStreamHandler.durationSeconds(duration)
        let videoHeight = Int(TurkifyStreamHandler.queryValue(query, "video")) ?? 0

        // BUG #021: Run yt-dlp Python resolution off the WebKit main thread
        // onto a background queue to eliminate Watchdog Crash (0x8badf00d).
        DispatchQueue.global(qos: .userInitiated).async { [weak self, weak state] in
            guard let self = self, let state = state else { return }
            guard !state.isStopped, !state.isFinished else { return }

            guard TurkifyPython.shared.start() else {
                state.fail(with: URLError(.cannotFindHost))
                return
            }

            guard !state.isStopped, !state.isFinished else { return }

            let outcome = TurkifyPython.shared.resolveStream(
                source: source, value: value,
                format: reqFormat,
                expectedDuration: expectedDuration,
                videoHeight: videoHeight
            )

            guard !state.isStopped, !state.isFinished else { return }

            switch outcome {
            case .failed:
                state.fail(with: URLError(.cannotFindHost))
            case .ok(let json):
                let resolved = TurkifySupport.parseObject(json)
                guard let address = resolved["url"] as? String,
                      let upstream = URL(string: address) else {
                    state.fail(with: URLError(.cannotFindHost))
                    return
                }
                TurkifyStreamCache.store(query, url: address)

                // Return result to main thread callback
                DispatchQueue.main.async { [weak self, weak state] in
                    guard let self = self, let state = state else { return }
                    guard !state.isStopped, !state.isFinished else { return }
                    self.proxy(state, upstream: upstream, cookie: nil)
                }
            }
        }
    }

    /// Streams an upstream address through to WebKit, Range included.
    private func proxy(_ state: StreamState, upstream: URL, cookie: String?) {
        guard !state.isStopped, !state.isFinished else { return }

        var request = URLRequest(url: upstream)
        if let cookie = cookie {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
            if let token = TurkifyLanServer.cookieValue(cookie, name: "turkify_lan") {
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                request.setValue(token, forHTTPHeaderField: "X-Turkify-Token")
            }
        }
        // BUG #154: Forward Range headers to support playback seeking
        if let range = state.schemeTask.request.value(forHTTPHeaderField: "Range") {
            request.setValue(range, forHTTPHeaderField: "Range")
        } else if let headers = state.schemeTask.request.allHTTPHeaderFields {
            for (k, v) in headers where k.caseInsensitiveCompare("Range") == .orderedSame {
                request.setValue(v, forHTTPHeaderField: "Range")
            }
        }
        if let ifRange = state.schemeTask.request.value(forHTTPHeaderField: "If-Range") {
            request.setValue(ifRange, forHTTPHeaderField: "If-Range")
        }

        let task = session.dataTask(with: request)
        state.urlSessionTask = task
        streamDelegate.bind(state, to: task)
        task.resume()
    }

    /// Query parameter from a raw query string, percent-decoded.
    private static func queryValue(_ query: String, _ key: String) -> String {
        for pair in query.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard let name = parts.first, name == key, parts.count > 1 else { continue }
            let raw = String(parts[1]).replacingOccurrences(of: "+", with: " ")
            return raw.removingPercentEncoding ?? raw
        }
        return ""
    }

    /// "3:45" or "1:02:33" to seconds; 0 when unreadable.
    private static func durationSeconds(_ value: String) -> Int {
        guard !value.isEmpty else { return 0 }
        var total = 0
        for part in value.split(separator: ":") {
            guard let number = Int(part) else { return 0 }
            total = total * 60 + number
        }
        return total
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        streamDelegate.stop(task: urlSchemeTask)
    }
}

/// Per-request bookkeeping so URLSession callbacks and background tasks can feed
/// the scheme task safely on the main thread without touching it after WebKit stopped it.
private final class StreamState {
    let schemeTask: WKURLSchemeTask
    var urlSessionTask: URLSessionDataTask?
    private let lock = NSLock()
    private(set) var isStopped = false
    private(set) var isFinished = false

    init(task: WKURLSchemeTask) {
        self.schemeTask = task
    }

    func stop() {
        lock.lock()
        isStopped = true
        let task = urlSessionTask
        lock.unlock()
        task?.cancel()
    }

    func didReceive(_ response: URLResponse) {
        lock.lock()
        if isStopped || isFinished {
            lock.unlock()
            return
        }
        lock.unlock()

        // BUG #155: WKURLSchemeTask methods MUST be dispatched on the Main Thread.
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            guard !self.isStopped, !self.isFinished else {
                self.lock.unlock()
                return
            }
            self.lock.unlock()
            self.schemeTask.didReceive(response)
        }
    }

    func didReceive(_ data: Data) {
        lock.lock()
        if isStopped || isFinished {
            lock.unlock()
            return
        }
        lock.unlock()

        // BUG #155: WKURLSchemeTask methods MUST be dispatched on the Main Thread.
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            guard !self.isStopped, !self.isFinished else {
                self.lock.unlock()
                return
            }
            self.lock.unlock()
            self.schemeTask.didReceive(data)
        }
    }

    func finish() {
        lock.lock()
        if isStopped || isFinished {
            lock.unlock()
            return
        }
        isFinished = true
        lock.unlock()

        // BUG #155 & BUG #156: Verify not stopped on Main Thread before didFinish.
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            guard !self.isStopped else {
                self.lock.unlock()
                return
            }
            self.lock.unlock()
            self.schemeTask.didFinish()
        }
    }

    func fail(with error: Error) {
        lock.lock()
        if isStopped || isFinished {
            lock.unlock()
            return
        }
        isFinished = true
        lock.unlock()

        // BUG #155 & BUG #156: Verify not stopped on Main Thread before didFailWithError.
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.lock.lock()
            guard !self.isStopped else {
                self.lock.unlock()
                return
            }
            self.lock.unlock()
            self.schemeTask.didFailWithError(error)
        }
    }
}

private final class StreamDelegate: NSObject, URLSessionDataDelegate {

    private let lock = NSLock()
    private var taskStates: [Int: StreamState] = [:]
    private var allStates: [StreamState] = []

    func register(_ state: StreamState) {
        lock.lock()
        defer { lock.unlock() }
        allStates.append(state)
    }

    func bind(_ state: StreamState, to task: URLSessionTask) {
        lock.lock()
        defer { lock.unlock() }
        taskStates[task.taskIdentifier] = state
    }

    private func state(for task: URLSessionTask) -> StreamState? {
        lock.lock()
        defer { lock.unlock() }
        return taskStates[task.taskIdentifier]
    }

    func stop(task schemeTask: WKURLSchemeTask) {
        lock.lock()
        let matching = allStates.filter { $0.schemeTask === schemeTask }
        allStates.removeAll { $0.schemeTask === schemeTask }
        for s in matching {
            if let id = s.urlSessionTask?.taskIdentifier {
                taskStates.removeValue(forKey: id)
            }
        }
        lock.unlock()

        for s in matching {
            s.stop()
        }
    }

    func remove(_ state: StreamState) {
        lock.lock()
        defer { lock.unlock() }
        if let id = state.urlSessionTask?.taskIdentifier {
            taskStates.removeValue(forKey: id)
        }
        allStates.removeAll { $0 === state }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let state = state(for: dataTask) else {
            completionHandler(.cancel)
            return
        }
        if state.isStopped || state.isFinished {
            completionHandler(.cancel)
            return
        }

        // Pass the upstream headers through: content type, length and the
        // content-range that makes seeking work.
        if let http = response as? HTTPURLResponse {
            var headers: [String: String] = [:]
            for (key, value) in http.allHeaderFields {
                if let key = key as? String, let value = value as? String {
                    headers[key] = value
                }
            }
            if headers["Accept-Ranges"] == nil && headers["accept-ranges"] == nil {
                headers["Accept-Ranges"] = "bytes"
            }
            if headers["Access-Control-Allow-Origin"] == nil && headers["access-control-allow-origin"] == nil {
                headers["Access-Control-Allow-Origin"] = "*"
            }
            if let proxied = HTTPURLResponse(
                url: state.schemeTask.request.url ?? response.url ?? URL(string: "turkifystream://stream/")!,
                statusCode: http.statusCode,
                httpVersion: "HTTP/1.1",
                headerFields: headers) {
                state.didReceive(proxied)
            } else {
                state.didReceive(response)
            }
        } else {
            state.didReceive(response)
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let state = state(for: dataTask) else { return }
        state.didReceive(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let state = state(for: task) else { return }
        remove(state)
        if let error = error {
            // A cancelled stream is WebKit's own doing; only real failures report.
            if (error as NSError).code != NSURLErrorCancelled {
                state.fail(with: error)
            }
            // BUG #156: If cancelled by WebKit, do not call state.finish()
        } else {
            state.finish()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        // BUG #025: CDN and YouTube streams redirect (HTTP 302/307). Follow them.
        var newReq = request
        if newReq.url?.host != response.url?.host {
            newReq.setValue(nil, forHTTPHeaderField: "Cookie")
            newReq.setValue(nil, forHTTPHeaderField: "Authorization")
            newReq.setValue(nil, forHTTPHeaderField: "X-Turkify-Token")
        }
        // BUG #154: Carry Range header across redirects so seeking works seamlessly.
        if let st = state(for: task) {
            if let range = st.schemeTask.request.value(forHTTPHeaderField: "Range") {
                newReq.setValue(range, forHTTPHeaderField: "Range")
            } else if let headers = st.schemeTask.request.allHTTPHeaderFields {
                for (k, v) in headers where k.caseInsensitiveCompare("Range") == .orderedSame {
                    newReq.setValue(v, forHTTPHeaderField: "Range")
                }
            }
        }
        completionHandler(newReq)
    }
}
