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

    override init() {
        super.init()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 600
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: configuration, delegate: StreamDelegate(), delegateQueue: nil)
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              url.host == TurkifyStreamHandler.schemeHost,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let encoded = components.queryItems?.first(where: { $0.name == "u" })?.value,
              let upstream = URL(string: encoded),
              let scheme = upstream.scheme, scheme == "http" || scheme == "https",
              upstream.host != nil, upstream.path.hasPrefix("/api/") else {
            fail(urlSchemeTask, code: URLError(.badURL))
            return
        }

        // Cleartext follows the same rule as the transfer engine: only
        // addresses that cannot leave a trusted network may use http.
        if scheme == "http" && !TurkifySupport.isTrustworthyCleartextHost(upstream.host) {
            fail(urlSchemeTask, code: URLError(.appTransportSecurityRequiresSecureConnection))
            return
        }

        // The token exists only for paired origins; an unknown origin gets
        // nothing, exactly like the page's other calls.
        guard let token = TurkifyDeviceStore.shared.tokenForOrigin(upstream) else {
            fail(urlSchemeTask, code: URLError(.userAuthenticationRequired))
            return
        }

        var request = URLRequest(url: upstream)
        request.setValue("turkify_lan=\(token)", forHTTPHeaderField: "Cookie")
        if let range = urlSchemeTask.request.value(forHTTPHeaderField: "Range") {
            request.setValue(range, forHTTPHeaderField: "Range")
        }

        let state = StreamState(task: urlSchemeTask)
        let task = session.dataTask(with: request)
        state.urlSessionTask = task
        (session.delegate as? StreamDelegate)?.register(state, for: task)
        task.resume()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        (session.delegate as? StreamDelegate)?.stop(task: urlSchemeTask)
    }

    private func fail(_ urlSchemeTask: WKURLSchemeTask, code: URLError) {
        urlSchemeTask.didFailWithError(code)
    }
}

/// Per-request bookkeeping so URLSession callbacks can feed the scheme task
/// without ever touching it after WebKit stopped it.
private final class StreamState {
    let schemeTask: WKURLSchemeTask
    var urlSessionTask: URLSessionDataTask?
    var stopped = false
    var finished = false
    private let lock = NSLock()

    init(task: WKURLSchemeTask) {
        self.schemeTask = task
    }

    func safe(_ block: () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped, !finished else { return }
        block()
    }

    func stop() {
        lock.lock()
        stopped = true
        let task = urlSessionTask
        lock.unlock()
        task?.cancel()
    }

    func finish() {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped, !finished else { return }
        finished = true
        schemeTask.didFinish()
    }

    func abort(_ error: Error) {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped, !finished else { return }
        finished = true
        schemeTask.didFailWithError(error)
    }
}

private final class StreamDelegate: NSObject, URLSessionDataDelegate {

    private let lock = NSLock()
    private var states: [Int: StreamState] = [:]

    func register(_ state: StreamState, for task: URLSessionTask) {
        lock.lock()
        defer { lock.unlock() }
        states[task.taskIdentifier] = state
    }

    private func state(for task: URLSessionTask) -> StreamState? {
        lock.lock()
        defer { lock.unlock() }
        return states[task.taskIdentifier]
    }

    func stop(task schemeTask: WKURLSchemeTask) {
        lock.lock()
        let match = states.values.first { $0.schemeTask === schemeTask }
        lock.unlock()
        match?.stop()
        if let match = match {
            lock.lock()
            states.removeValue(forKey: match.urlSessionTask?.taskIdentifier ?? -1)
            lock.unlock()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let state = state(for: dataTask) else {
            completionHandler(.cancel)
            return
        }
        state.safe {
            // Pass the upstream headers through: content type, length and the
            // content-range that makes seeking work.
            if let http = response as? HTTPURLResponse {
                var headers: [String: String] = [:]
                for (key, value) in http.allHeaderFields {
                    if let key = key as? String, let value = value as? String {
                        headers[key] = value
                    }
                }
                if headers["Accept-Ranges"] == nil {
                    headers["Accept-Ranges"] = "bytes"
                }
                if let proxied = HTTPURLResponse(
                    url: state.schemeTask.request.url ?? response.url ?? URL(string: "turkifystream://stream/")!,
                    statusCode: http.statusCode,
                    httpVersion: nil,
                    headerFields: headers) {
                    state.schemeTask.didReceive(proxied)
                } else {
                    state.schemeTask.didReceive(response)
                }
            } else {
                state.schemeTask.didReceive(response)
            }
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard let state = state(for: dataTask) else { return }
        state.safe { state.schemeTask.didReceive(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let state = state(for: task) else { return }
        lock.lock()
        states.removeValue(forKey: task.taskIdentifier)
        lock.unlock()
        if let error = error {
            // A cancelled stream is WebKit's own doing; only real failures report.
            if (error as NSError).code != NSURLErrorCancelled {
                state.abort(error)
            } else {
                state.finish()
            }
        } else {
            state.finish()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        // The same rule as the transfer: a redirect must never carry the
        // pairing cookie somewhere else.
        completionHandler(nil)
    }
}
