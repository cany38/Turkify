import Foundation
import Darwin
import Security

/// Lets this phone be the source of a transfer instead of only the receiver.
///
/// Until now only a computer could give: the desktop runs Next.js on a real
/// port, so `TurkifyTransfer` could dial it. The phone had no listening socket
/// at all - every `/api/*` call it answers goes through the Capacitor bridge,
/// which lives inside its own WebView and is invisible to the network. Two
/// phones therefore had nothing to talk to.
///
/// This is that missing half: a small HTTP server over the phone's own Musics
/// folder, serving exactly the four endpoints the puller reads, in exactly the
/// shapes the desktop serves them. Nothing on the receiving side changes - the
/// other phone adds this one as a device and pulls with the code it already
/// has.
///
/// What is deliberately NOT here:
///
///  - No write endpoint. A paired phone may read this library; it may never
///    change it. Every route is GET, and an unknown path is 404 rather than
///    falling through to the bridge's much larger handler set.
///  - No host rights. The desktop separates "the person at the keyboard" from
///    "a paired phone"; this server only ever has the paired-phone half, so
///    there is nothing here to escalate into.
///  - No connections from outside a trusted network. A peer is accepted only
///    when its address is loopback, RFC1918 or Tailscale's 100.64.0.0/10 - the
///    same rule `TurkifyTransfer` enforces outbound.
///  - No pairing without the token. It is generated once per install, kept in
///    private defaults and shown only on this phone's own settings screen.
///    `/api/server` answers unauthenticated because the puller probes it for
///    reachability and it discloses nothing.
///
/// One iOS-only difference, stated plainly: the platform suspends a
/// backgrounded app and closes its sockets, so this listener lives only while
/// the app is in front. Android keeps it alive with a foreground service; here
/// a transfer has to happen with both phones on this screen.
final class TurkifyLanServer {

    static let shared = TurkifyLanServer()

    /// 3400 is the desktop's; the phone takes the next one so both can run on one LAN.
    static let preferredPort: UInt16 = 3401
    private static let portAttempts = 8
    private static let backlog: Int32 = 16
    private static let socketTimeoutMs = 20_000
    private static let maxRequestLine = 8 * 1024
    private static let maxHeaders = 48
    private static let maxServedBytes: Int64 = 200 * 1024 * 1024
    /// Video podcasts run far larger; the download route allows up to 4 GB.
    private static let maxServedVideoBytes: Int64 = 4096 * 1024 * 1024
    /// Containers a video can land as, so the size cap can follow the kind.
    private static let videoExtensions: Set<String> = ["mp4", "m4v", "webm", "mkv", "mov", "3gp"]
    private static let tokenDefaultsKey = "turkify.lan.token"

    private let lock = NSLock()
    private var listenFD: Int32 = -1
    private var port: UInt16 = 0
    private var startedAt: Date?
    private var token = ""
    private var storage: TurkifyStorage?
    private let acceptQueue = DispatchQueue(label: "turkify.lan.accept", qos: .utility)
    private let workers = DispatchQueue(label: "turkify.lan.workers", qos: .utility, attributes: .concurrent)

    private init() {}

    // MARK: - Lifecycle

    var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return listenFD >= 0
    }

    /// What the settings screen renders: on/off, the address, the pairing URL.
    func status() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let running = listenFD >= 0
        let address = running ? TurkifyLanServer.lanAddress() : nil
        var out: [String: Any] = [
            "enabled": running,
            "port": Int(running ? port : TurkifyLanServer.preferredPort),
            "address": address ?? NSNull(),
            "uptimeSeconds": running ? Int(Date().timeIntervalSince(startedAt ?? Date())) : 0,
        ]
        if running, let address = address {
            let origin = "http://\(address):\(port)"
            out["url"] = origin
            out["pairingUrl"] = origin + "/?token=" + ensureToken()
        } else {
            out["url"] = NSNull()
            out["pairingUrl"] = NSNull()
        }
        return out
    }

    /// Opens or closes the socket, then reports the new state. Throws when no
    /// port in the range is free, so the settings screen can say why instead of
    /// showing a switch that silently did nothing.
    @discardableResult
    func setEnabled(_ wanted: Bool, storage: TurkifyStorage) throws -> [String: Any] {
        if wanted == isRunning {
            return status()
        }
        if wanted {
            try start(storage: storage)
        } else {
            stop()
        }
        return status()
    }

    private func start(storage: TurkifyStorage) throws {
        lock.lock()
        defer { lock.unlock() }
        if listenFD >= 0 { return }
        token = ensureToken()
        self.storage = storage

        var opened: Int32 = -1
        var bound: UInt16 = 0
        var lastError: Error?
        for offset in 0..<TurkifyLanServer.portAttempts {
            let candidate = TurkifyLanServer.preferredPort + UInt16(offset)
            do {
                opened = try bind(candidate)
                bound = candidate
                lastError = nil
                break
            } catch {
                lastError = error
            }
        }
        guard opened >= 0 else {
            throw lastError ?? TurkifyLanServerError.portUnavailable
        }
        listenFD = opened
        port = bound
        startedAt = Date()

        let fd = opened
        acceptQueue.async { [weak self] in self?.acceptLoop(fd) }
    }

    private func stop() {
        lock.lock()
        let fd = listenFD
        listenFD = -1
        port = 0
        startedAt = nil
        storage = nil
        lock.unlock()
        if fd >= 0 {
            // BUG-6-A9-04: wake the thread parked in accept() before the
            // descriptor goes away. A bare close() on a socket another thread
            // is accepting on is undefined, and the loop can stay parked on a
            // number a later start() hands out again.
            shutdown(fd, SHUT_RDWR)
            close(fd)
        }
    }

    /// Binds and listens on one port; throws when it is taken.
    private func bind(_ candidate: UInt16) throws -> Int32 {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw TurkifyLanServerError.socketFailed }

        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = candidate.bigEndian
        addr.sin_addr = in_addr(s_addr: INADDR_ANY)

        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0 else {
            close(fd)
            throw TurkifyLanServerError.portUnavailable
        }
        guard Darwin.listen(fd, TurkifyLanServer.backlog) == 0 else {
            close(fd)
            throw TurkifyLanServerError.socketFailed
        }
        return fd
    }

    private func acceptLoop(_ fd: Int32) {
        while true {
            // BUG-6-A9-04: a later start() may have replaced the listener. This
            // loop's descriptor is stale then, and accepting on it would serve
            // the new socket from two loops.
            lock.lock()
            let current = listenFD
            lock.unlock()
            if current != fd { return }

            var clientAddr = sockaddr_in()
            var length = socklen_t(MemoryLayout<sockaddr_in>.size)
            let client = withUnsafeMutablePointer(to: &clientAddr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(fd, $0, &length)
                }
            }
            if client < 0 {
                if errno == EINTR { continue }
                // Closed by stop(), or the interface went away.
                return
            }
            let peer = TurkifyLanServer.hostString(clientAddr.sin_addr)
            workers.async { [weak self] in self?.handle(client, peer: peer) }
        }
    }

    // MARK: - One request

    private func handle(_ client: Int32, peer: String?) {
        defer { close(client) }
        // Dropped before a byte is read: an address outside the trusted ranges
        // never gets to try tokens against us.
        guard let peer = peer, TurkifySupport.isTrustworthyCleartextHost(peer) else { return }

        var timeout = timeval(tv_sec: TurkifyLanServer.socketTimeoutMs / 1000,
                              tv_usec: 0)
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var one: Int32 = 1
        setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))

        guard let requestLine = readLine(client) else { return }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else {
            writeError(client, 400, "Gecersiz istek.")
            return
        }
        let method = parts[0].uppercased()
        let target = String(parts[1])

        guard let headers = readHeaders(client) else {
            writeError(client, 431, "Basliklar cok buyuk.")
            return
        }
        guard method == "GET" || method == "HEAD" || method == "OPTIONS" else {
            writeError(client, 405, "Yalnizca okuma istekleri kabul edilir.")
            return
        }

        route(client, method: method, target: target, headers: headers)
    }

    private func route(_ client: Int32, method: String, target: String, headers: [String: String]) {
        let mark = target.firstIndex(of: "?")
        let path = mark == nil ? target : String(target[..<mark!])
        let query = mark == nil ? "" : String(target[target.index(after: mark!)...])
        let bodyWanted = method == "GET"

        // Handle CORS Preflight OPTIONS requests
        if method == "OPTIONS" {
            writeHead(client, 204, contentType: "text/plain; charset=utf-8", length: 0, extra: [:])
            return
        }

        // Reachability probe: answered without a token on purpose. It says only
        // that a Turkify phone is here, which the prober already knows.
        if path == "/api/server" {
            let payload: [String: Any] = [
                "running": true,
                "device": "ios",
                "uptimeSeconds": Int(Date().timeIntervalSince(startedAt ?? Date())),
            ]
            writeJSON(client, 200, TurkifySupport.jsonString(payload), bodyWanted)
            return
        }

        guard authorized(headers, query: query) else {
            writeError(client, 403, "Eslesme anahtari gerekli.")
            return
        }

        lock.lock()
        let storage = self.storage
        lock.unlock()
        guard let storage = storage else {
            writeError(client, 503, "Sunucu kapaniyor.")
            return
        }

        switch path {
        case "/api/media/list":
            writeJSON(client, 200, TurkifySupport.jsonString(listedTracks(storage)), bodyWanted)
        case "/api/library":
            writeJSON(client, 200, TurkifySupport.jsonString(storage.readLibraryResponse()), bodyWanted)
        case "/api/device-keys":
            // What this phone offers, falling back to what it received so a
            // bundle can be passed along a chain of devices.
            let staged = storage.readStagedSettings()
            let bundle = staged ?? storage.readSharedSettings()
            let payload: [String: Any] = ["bundle": bundle ?? NSNull()]
            writeJSON(client, 200, TurkifySupport.jsonString(payload), bodyWanted)
        case "/api/media":
            serveFile(client, storage: storage, requested: Self.queryValue(query, "f"),
                      range: headers["range"], bodyWanted: bodyWanted)
        default:
            writeError(client, 404, "Bu adres yok.")
        }
    }

    /// The track list minus this phone's own absolute paths.
    ///
    /// `nativePath` and `coverNativePath` are how this phone's own WebView
    /// reaches its files; to another phone they are a filesystem layout it
    /// cannot use and should not learn. The receiver keys on `fileName` and
    /// builds its own paths.
    private func listedTracks(_ storage: TurkifyStorage) -> [[String: Any]] {
        return storage.listTracks().map { track in
            var copy = track
            copy.removeValue(forKey: "nativePath")
            copy.removeValue(forKey: "coverNativePath")
            return copy
        }
    }

    /// True when the info file carries a video height for this name: a `.webm`
    /// is either an audio download or a video podcast, and only its record
    /// says which.
    private func isRecordedVideo(_ storage: TurkifyStorage, _ fileName: String) -> Bool {
        for track in storage.listTracks() where track["fileName"] as? String == fileName {
            if let height = track["videoHeight"] as? NSNumber { return height.intValue > 0 }
        }
        return false
    }

    /// Audio and cover bytes, with Range so the endpoint behaves like the desktop's.
    private func serveFile(_ client: Int32, storage: TurkifyStorage, requested: String?,
                           range: String?, bodyWanted: Bool) {
        guard let requested = requested?.trimmingCharacters(in: .whitespaces), !requested.isEmpty else {
            writeError(client, 400, "Dosya adi gerekli.")
            return
        }
        let video = isRecordedVideo(storage, requested)
        guard let contentType = Self.contentTypeFor(requested, video: video) else {
            writeError(client, 400, "Desteklenmeyen dosya turu.")
            return
        }
        guard let file = storage.safeChild(requested),
              FileManager.default.fileExists(atPath: file.path) else {
            writeError(client, 404, "Dosya bulunamadi.")
            return
        }
        // A video podcast is allowed the size its download got; the audio cap
        // stays where it was for songs. A `.webm` may be either, and its own
        // size is the only thing that says which.
        let limit = TurkifyLanServer.videoExtensions.contains(TurkifySupport.pathExtension(requested))
            ? TurkifyLanServer.maxServedVideoBytes
            : TurkifyLanServer.maxServedBytes
        let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? Int64) ?? 0
        guard size > 0, size <= limit else {
            writeError(client, 404, "Dosya okunamadi.")
            return
        }

        var start: Int64 = 0
        var end: Int64 = size - 1
        var partial = false
        if let range = range {
            guard let parsed = TurkifyLanServer.parseRange(range, size: size) else {
                writeHead(client, 416, contentType: "text/plain; charset=utf-8", length: 0,
                          extra: ["Content-Range": "bytes */\(size)"])
                return
            }
            start = parsed.0
            end = parsed.1
            partial = true
        }

        let length = end - start + 1
        var extra: [String: String] = [
            "Accept-Ranges": "bytes",
            "Cache-Control": contentType.hasPrefix("image/")
                ? "public, max-age=31536000, immutable" : "no-store",
        ]
        if partial { extra["Content-Range"] = "bytes \(start)-\(end)/\(size)" }
        writeHead(client, partial ? 206 : 200, contentType: contentType, length: length, extra: extra)
        guard bodyWanted else { return }

        guard let handle = FileHandle(forReadingAtPath: file.path) else { return }
        defer { try? handle.close() }
        try? handle.seek(toOffset: UInt64(start))
        var remaining = length
        let bufferSize = 64 * 1024
        while remaining > 0 {
            let wanted = Int(min(Int64(bufferSize), remaining))
            guard let chunk = try? handle.read(upToCount: wanted), !chunk.isEmpty else { break }
            if writeAll(client, chunk) < 0 { break }
            remaining -= Int64(chunk.count)
        }
    }

    // MARK: - Auth

    private func authorized(_ headers: [String: String], query: String = "") -> Bool {
        lock.lock()
        let expected = token
        lock.unlock()
        guard !expected.isEmpty else { return false }

        // 1. Cookie: turkify_lan=<token>
        if let presented = TurkifyLanServer.cookieValue(headers["cookie"], name: "turkify_lan"),
           TurkifyLanServer.constantTimeEquals(expected, presented) {
            return true
        }

        // 2. Authorization: Bearer <token> or Authorization: <token>
        if let auth = headers["authorization"] {
            let trimmed = auth.trimmingCharacters(in: .whitespaces)
            if trimmed.lowercased().hasPrefix("bearer ") {
                let presented = String(trimmed.dropFirst(7)).trimmingCharacters(in: .whitespaces)
                if TurkifyLanServer.constantTimeEquals(expected, presented) {
                    return true
                }
            } else if TurkifyLanServer.constantTimeEquals(expected, trimmed) {
                return true
            }
        }

        // 3. X-Turkify-Token: <token>
        if let presented = headers["x-turkify-token"]?.trimmingCharacters(in: .whitespaces),
           TurkifyLanServer.constantTimeEquals(expected, presented) {
            return true
        }

        // 4. Query param fallback: ?token=<token>
        if let qToken = TurkifyLanServer.queryValue(query, "token"),
           TurkifyLanServer.constantTimeEquals(expected, qToken) {
            return true
        }

        return false
    }

    /// Generated once per install and kept private; never leaves this screen.
    private func ensureToken() -> String {
        if !token.isEmpty { return token }
        let defaults = UserDefaults.standard
        if let stored = defaults.string(forKey: TurkifyLanServer.tokenDefaultsKey), stored.count >= 16 {
            token = stored
            return token
        }
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let fresh = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        defaults.set(fresh, forKey: TurkifyLanServer.tokenDefaultsKey)
        token = fresh
        return fresh
    }

    static func cookieValue(_ header: String?, name: String) -> String? {
        guard let header = header else { return nil }
        for pair in header.split(separator: ";") {
            let entry = pair.trimmingCharacters(in: .whitespaces)
            guard let mark = entry.firstIndex(of: "="), mark != entry.startIndex else { continue }
            if entry[..<mark].trimmingCharacters(in: .whitespaces) == name {
                return String(entry[entry.index(after: mark)...]).trimmingCharacters(in: .whitespaces)
            }
        }
        return nil
    }

    /// Compare that does not return early, so a wrong token leaks nothing by
    /// timing. The loop runs over the expected token's length whatever was
    /// presented: a short value is padded rather than cut the work short, and
    /// the length difference is folded in before any of it.
    static func constantTimeEquals(_ left: String, _ right: String) -> Bool {
        let a = Array(left.utf8)
        let b = Array(right.utf8)
        var diff = a.count ^ b.count
        for index in 0..<a.count {
            diff |= Int(a[index]) ^ Int(index < b.count ? b[index] : 0)
        }
        return diff == 0
    }

    // MARK: - Wire helpers

    static func parseRange(_ header: String, size: Int64) -> (Int64, Int64)? {
        let value = header.trimmingCharacters(in: .whitespaces).lowercased()
        guard value.hasPrefix("bytes=") else { return nil }
        let spec = String(value.dropFirst("bytes=".count)).trimmingCharacters(in: .whitespaces)
        guard let dash = spec.firstIndex(of: "-"), !spec.contains(",") else { return nil }
        let left = String(spec[..<dash]).trimmingCharacters(in: .whitespaces)
        let right = String(spec[spec.index(after: dash)...]).trimmingCharacters(in: .whitespaces)
        var start: Int64
        var end: Int64
        if left.isEmpty {
            guard !right.isEmpty, let suffix = Int64(right), suffix > 0 else { return nil }
            start = max(0, size - suffix)
            end = size - 1
        } else {
            guard let parsedStart = Int64(left) else { return nil }
            start = parsedStart
            if right.isEmpty {
                end = size - 1
            } else {
                guard let parsedEnd = Int64(right) else { return nil }
                end = parsedEnd
            }
        }
        guard start >= 0, start < size, end >= start else { return nil }
        return (start, min(end, size - 1))
    }

    /// The same set the desktop's `/api/media` serves: tracks plus their covers,
    /// videos included. A `.webm` rides its own case: the dock's `<video>`
    /// refuses an `audio/webm` address, while the `<audio>` element plays either.
    static func contentTypeFor(_ fileName: String, video: Bool = false) -> String? {
        let ext = TurkifySupport.pathExtension(fileName)
        switch ext {
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "opus": return "audio/opus"
        case "ogg", "oga": return "audio/ogg"
        case "webm": return video ? "video/webm" : "audio/webm"
        case "wav": return "audio/wav"
        case "flac": return "audio/flac"
        case "aac": return "audio/aac"
        case "mp4", "m4v": return "video/mp4"
        case "mkv": return "video/x-matroska"
        case "mov": return "video/quicktime"
        case "3gp": return "video/3gpp"
        case "jpg", "jpeg": return "image/jpeg"
        case "png": return "image/png"
        case "webp": return "image/webp"
        default: return nil
        }
    }

    static func queryValue(_ query: String, _ name: String) -> String? {
        guard !query.isEmpty else { return nil }
        for pair in query.split(separator: "&") {
            guard let mark = pair.firstIndex(of: "="), mark != pair.startIndex else { continue }
            if pair[..<mark] != name { continue }
            let raw = String(pair[pair.index(after: mark)...]).replacingOccurrences(of: "+", with: " ")
            return raw.removingPercentEncoding ?? raw
        }
        return nil
    }

    private func readHeaders(_ fd: Int32) -> [String: String]? {
        var headers: [String: String] = [:]
        for count in 0...TurkifyLanServer.maxHeaders {
            guard let line = readLine(fd) else { return headers }
            if line.isEmpty { return headers }
            if count == TurkifyLanServer.maxHeaders { return nil }
            guard let mark = line.firstIndex(of: ":"), mark != line.startIndex else { continue }
            let name = line[..<mark].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: mark)...].trimmingCharacters(in: .whitespaces)
            headers[name] = value
        }
        return headers
    }

    /// One CRLF-terminated line, capped so a hostile peer cannot grow it without bound.
    private func readLine(_ fd: Int32) -> String? {
        var line = [UInt8]()
        var byte: UInt8 = 0
        while line.count < TurkifyLanServer.maxRequestLine {
            let count = Darwin.read(fd, &byte, 1)
            if count <= 0 { return line.isEmpty ? nil : String(decoding: line, as: UTF8.self) }
            if byte == 0x0A {
                if line.last == 0x0D { line.removeLast() }
                return String(decoding: line, as: UTF8.self)
            }
            line.append(byte)
        }
        return nil
    }

    private func writeAll(_ fd: Int32, _ data: Data) -> Int {
        var written = 0
        let bytes = [UInt8](data)
        while written < bytes.count {
            let count = bytes.withUnsafeBytes { buffer -> Int in
                Darwin.write(fd, buffer.baseAddress!.advanced(by: written), bytes.count - written)
            }
            if count <= 0 { return -1 }
            written += count
        }
        return written
    }

    private func writeJSON(_ fd: Int32, _ status: Int, _ body: String, _ bodyWanted: Bool) {
        let bytes = Data(body.utf8)
        writeHead(fd, status, contentType: "application/json; charset=utf-8",
                  length: Int64(bytes.count), extra: ["Cache-Control": "no-store"])
        if bodyWanted { _ = writeAll(fd, bytes) }
    }

    private func writeError(_ fd: Int32, _ status: Int, _ message: String) {
        writeJSON(fd, status, TurkifySupport.jsonString(["error": message]), true)
    }

    private func writeHead(_ fd: Int32, _ status: Int, contentType: String, length: Int64,
                           extra: [String: String]) {
        var head = "HTTP/1.1 \(status) \(TurkifyLanServer.reason(status))\r\n"
        head += "Content-Type: \(contentType)\r\n"
        head += "Content-Length: \(length)\r\n"
        head += "Access-Control-Allow-Origin: *\r\n"
        head += "Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n"
        head += "Access-Control-Allow-Headers: Authorization, X-Turkify-Token, Range, Content-Type, Cookie\r\n"
        head += "Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n"
        for (name, value) in extra { head += "\(name): \(value)\r\n" }
        // One request per connection: no keep-alive bookkeeping, and a stalled
        // reader cannot hold a worker thread past its own socket timeout.
        head += "Connection: close\r\n\r\n"
        _ = writeAll(fd, Data(head.utf8))
    }

    private static func reason(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 204: return "No Content"
        case 206: return "Partial Content"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 416: return "Range Not Satisfiable"
        case 431: return "Request Header Fields Too Large"
        case 503: return "Service Unavailable"
        default: return "Error"
        }
    }

    // MARK: - Address

    /// This phone's address on the local network.
    ///
    /// Only an address the puller would accept over cleartext counts, which
    /// rules out a carrier's public IPv4: a phone on mobile data has no
    /// business advertising itself as a transfer source.
    static func lanAddress() -> String? {
        var fallback: String?
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0, let first = head else { return nil }
        defer { freeifaddrs(head) }

        var pointer: UnsafeMutablePointer<ifaddrs>? = first
        while let entry = pointer {
            defer { pointer = entry.pointee.ifa_next }
            guard let address = entry.pointee.ifa_addr,
                  address.pointee.sa_family == sa_family_t(AF_INET) else { continue }
            let flags = Int32(entry.pointee.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0 else { continue }
            let host = TurkifyLanServer.hostString(address.withMemoryRebound(
                to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr })
            guard let host = host, TurkifySupport.isTrustworthyCleartextHost(host) else { continue }
            let name = String(cString: entry.pointee.ifa_name).lowercased()
            // Wi-Fi first; a hotspot's "ap0"/"swlan0" is the fallback, which is
            // what the other phone sees when this one shares.
            if name.hasPrefix("en") { return host }
            if fallback == nil { fallback = host }
        }
        return fallback
    }

    private static func hostString(_ address: in_addr) -> String? {
        var address = address
        var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        guard inet_ntop(AF_INET, &address, &buffer, socklen_t(INET_ADDRSTRLEN)) != nil else {
            return nil
        }
        return String(cString: buffer)
    }
}

enum TurkifyLanServerError: Error, LocalizedError {
    case socketFailed
    case portUnavailable

    var errorDescription: String? {
        switch self {
        case .socketFailed: return "Soket açılamadı."
        case .portUnavailable: return "Uygun port bulunamadı."
        }
    }
}
