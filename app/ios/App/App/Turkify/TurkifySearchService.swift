import Foundation

/// Swift twin of Android's `TurkifySearchService`: Spotify through its web
/// player's own search (no key) and the YouTube Data API v3 with the key the
/// page passes along in headers, results interleaved. No pairing token is
/// involved - these calls go straight to the providers over https.
///
/// Spotify's Web API refuses every call from an app whose owner has no
/// Premium (since March 2026), so no Spotify keys exist any more: an embed
/// page hands out an anonymous token, and each web player query is named by a
/// hash that sits in the player's JS files. A rejected hash (412) is looked up
/// again once, an expired token (401) renewed once.
final class TurkifySearchService {

    struct Result {
        let status: Int
        let body: String
    }

    private static let youtubeSearchUrl = "https://www.googleapis.com/youtube/v3/search"

    // The home page lists the web player bundles only to a desktop browser.
    private static let desktopUserAgent =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36"
    private static let spotifyHomeUrl = "https://open.spotify.com/"
    private static let spotifyChunkBaseUrl = "https://open.spotifycdn.com/cdn/build/web-player/"
    private static let pathfinderUrl = "https://api-partner.spotify.com/pathfinder/v2/query"
    // Any public embed page carries the anonymous token; a long-lived classic keeps it stable.
    private static let tokenEmbedUrl = "https://open.spotify.com/embed/track/4u7EnebtmKWzUH433cf5Qv"
    // The search queries are not in the main file but in this lazily loaded chunk.
    private static let searchChunk = "xpui-routes-search"
    // Spotify's 640 px album cover id; used when the sizes are not given.
    private static let largeCoverMark = "ab67616d0000b273"
    private static let defaultCover = "/covers/demo-01.svg"

    private let session: URLSession
    private let spotifyLock = NSLock()
    private var spotifyToken = ""
    private var spotifyTokenExpiresMs: Double = 0
    private var operationHashes: [String: String] = [:]

    private struct SpotifyWebError: Error {
        let message: String
    }

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 20
        session = URLSession(configuration: configuration)
    }

    func search(_ requestUrl: String, _ headers: [String: Any]) -> Result {
        do {
            return try searchThrows(requestUrl, headers)
        } catch let failure as HttpFailure {
            // Reaching a provider must not crash the whole route; the
            // per-provider error handling happens inside, this is the last resort.
            return Result(status: failure.status, body: TurkifySupport.jsonString(["error": "SEARCH_FAILED:\(failure.status)"]))
        } catch {
            return Result(status: 500, body: TurkifySupport.jsonString(["error": "SEARCH_FAILED:500"]))
        }
    }

    private func searchThrows(_ requestUrl: String, _ headers: [String: Any]) throws -> Result {
        let params = queryParameters(requestUrl)
        let query = (params["q"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let sources = params["sources"] ?? "spotify,youtube"
        guard query.count >= 2 else {
            return Result(status: 200, body: TurkifySupport.jsonString(baseResponse(query, [])))
        }

        let youtubeKey = header(headers, "x-youtube-api-key")
        let wantsSpotify = sources.contains("spotify")
        let wantsYoutube = sources.contains("youtube")

        var spotify: [[String: Any]] = []
        var youtube: [[String: Any]] = []
        var errors: [Any] = []
        var youtubeAuthFailed = false
        var youtubeQuotaExceeded = false
        var nextYoutubeToken = ""
        var nextSpotifyOffset: Int?
        let spotifyOffset = Int(params["spotifyOffset"] ?? "") ?? 0
        let limit = wantsSpotify && wantsYoutube ? 5 : 10
        // A page turn without a Spotify cursor means Spotify already ran out;
        // asking again would only repeat its first page (same rule as desktop).
        let pageTurn = params["spotifyOffset"] != nil || params["youtubePageToken"] != nil

        // Spotify needs no key, so its failures always show.
        if wantsSpotify && (!pageTurn || params["spotifyOffset"] != nil) {
            do {
                let page = try self.spotify(query, spotifyOffset, limit)
                spotify = page.items
                nextSpotifyOffset = page.nextOffset
            } catch let failure as SpotifyWebError {
                errors.append("Spotify araması başarısız: \(failure.message)")
            } catch {
                errors.append("Spotify araması başarısız: \(error.localizedDescription)")
            }
        }

        if wantsYoutube && !youtubeKey.isEmpty {
            do {
                let page = try self.youtube(query, youtubeKey, params["youtubePageToken"] ?? "", limit)
                youtube = page.items
                nextYoutubeToken = page.nextPageToken
            } catch let failure as HttpFailure {
                youtubeAuthFailed = failure.status == 400 || failure.status == 403
                // A spent quota (429) travels on its own flag, like desktop: the
                // page shows the short red warning with the hours until reset.
                if failure.status == 429 {
                    youtubeQuotaExceeded = true
                } else {
                    errors.append("YOUTUBE_ERROR:\(failure.status)")
                }
            } catch {
                errors.append("YOUTUBE_ERROR:0")
            }
        }

        var interleaved: [Any] = []
        let longest = max(spotify.count, youtube.count)
        for index in 0..<longest {
            if index < spotify.count { interleaved.append(spotify[index]) }
            if index < youtube.count { interleaved.append(youtube[index]) }
        }

        var body = baseResponse(query, interleaved)
        if !errors.isEmpty { body["errors"] = errors }
        if youtubeQuotaExceeded { body["youtubeQuotaExceeded"] = true }
        if wantsYoutube && (youtubeKey.isEmpty || youtubeAuthFailed) {
            body["needsYoutubeKey"] = true
        }
        if let next = nextSpotifyOffset { body["nextSpotifyOffset"] = next }
        if !nextYoutubeToken.isEmpty { body["nextYoutubePageToken"] = nextYoutubeToken }
        return Result(status: 200, body: TurkifySupport.jsonString(body))
    }

    // MARK: - Spotify (web player, no key)

    /// One page of Spotify's track search. Pages overlap a little (Spotify
    /// re-ranks per page); `nextOffset` is Spotify's own cursor, nil at the end.
    private func spotify(_ query: String, _ offset: Int, _ limit: Int) throws -> (items: [[String: Any]], nextOffset: Int?) {
        let variables: [String: Any] = [
            "searchTerm": query,
            "offset": offset,
            "limit": limit,
            "numberOfTopResults": 5,
            "includeAudiobooks": false,
            "includePreReleases": false,
            "includeLocalConcertsField": false,
            "includeArtistHasConcertsField": false,
        ]
        let data = try pathfinder("searchTracks", variables)
        let page = (data["searchV2"] as? [String: Any])?["tracksV2"] as? [String: Any] ?? [:]
        var items: [[String: Any]] = []
        for entry in page["items"] as? [Any] ?? [] {
            let item = (entry as? [String: Any])?["item"] as? [String: Any]
            if let mapped = mapSpotifyTrack(item?["data"] as? [String: Any]) {
                items.append(mapped)
            }
        }
        let cursor = ((page["pagingInfo"] as? [String: Any])?["nextOffset"] as? NSNumber)?.intValue
        var following = offset + limit
        if let cursor = cursor, cursor > offset { following = cursor }
        let total = (page["totalCount"] as? NSNumber)?.intValue ?? 0
        return (items, !items.isEmpty && following < total ? following : nil)
    }

    /// One web player query; the `data` object of its answer.
    private func pathfinder(_ operation: String, _ variables: [String: Any]) throws -> [String: Any] {
        var token = try anonymousToken(fresh: false)
        var hash = try operationHash(operation, fresh: false)
        var renewedToken = false
        var renewedHash = false
        while true {
            var request = URLRequest(url: URL(string: TurkifySearchService.pathfinderUrl)!)
            request.httpMethod = "POST"
            request.setValue(TurkifySearchService.desktopUserAgent, forHTTPHeaderField: "User-Agent")
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            request.setValue("application/json;charset=UTF-8", forHTTPHeaderField: "Content-Type")
            request.setValue("WebPlayer", forHTTPHeaderField: "App-Platform")
            let payload: [String: Any] = [
                "operationName": operation,
                "variables": variables,
                "extensions": ["persistedQuery": ["version": 1, "sha256Hash": hash]],
            ]
            request.httpBody = try JSONSerialization.data(withJSONObject: payload)
            let (body, response) = try perform(request)
            if response.statusCode == 401 && !renewedToken {
                renewedToken = true
                token = try anonymousToken(fresh: true)
                continue
            }
            if response.statusCode == 412 && !renewedHash {
                renewedHash = true
                hash = try operationHash(operation, fresh: true)
                continue
            }
            let text = String(data: body, encoding: .utf8) ?? ""
            guard response.statusCode == 200 else {
                throw SpotifyWebError(message: "Spotify sorguyu reddetti (\(response.statusCode)) \(text.prefix(120))")
            }
            guard let data = TurkifySupport.parseObject(text)["data"] as? [String: Any] else {
                throw SpotifyWebError(message: "Spotify yanıtı beklenmedik biçimde: \(text.prefix(160))")
            }
            return data
        }
    }

    private func anonymousToken(fresh: Bool) throws -> String {
        spotifyLock.lock()
        defer { spotifyLock.unlock() }
        let nowMs = Date().timeIntervalSince1970 * 1000
        // The token lives about ten minutes; renew a little before it runs out.
        if !fresh && !spotifyToken.isEmpty && nowMs < spotifyTokenExpiresMs - 30_000 {
            return spotifyToken
        }
        let page = try fetchText(TurkifySearchService.tokenEmbedUrl)
        guard page.status == 200 else {
            throw SpotifyWebError(message: "Spotify oturumu açılamadı (embed \(page.status)).")
        }
        let nextData = TurkifySearchService.matches(
            #"<script id="__NEXT_DATA__" type="application/json">(.+?)</script>"#,
            page.text,
            options: [.dotMatchesLineSeparators]
        ).first?[1]
        let props = TurkifySupport.parseObject(nextData)["props"] as? [String: Any]
        let pageProps = props?["pageProps"] as? [String: Any]
        let state = pageProps?["state"] as? [String: Any]
        let settings = state?["settings"] as? [String: Any]
        let sessionInfo = settings?["session"] as? [String: Any]
        guard let token = sessionInfo?["accessToken"] as? String, !token.isEmpty else {
            throw SpotifyWebError(message: "Spotify embed sayfasında oturum anahtarı yok.")
        }
        spotifyToken = token
        spotifyTokenExpiresMs = (sessionInfo?["accessTokenExpirationTimestampMs"] as? NSNumber)?.doubleValue
            ?? nowMs + 5 * 60_000
        return token
    }

    private func operationHash(_ operation: String, fresh: Bool) throws -> String {
        spotifyLock.lock()
        defer { spotifyLock.unlock() }
        if fresh { operationHashes.removeAll() }
        if operationHashes[operation] == nil { try lookUpHashes() }
        guard let hash = operationHashes[operation] else {
            throw SpotifyWebError(message: "Spotify web oynatıcısında \(operation) sorgusu bulunamadı.")
        }
        return hash
    }

    /// Reads every query hash from the web player's main file and its search chunk.
    private func lookUpHashes() throws {
        let home = try fetchText(TurkifySearchService.spotifyHomeUrl)
        guard home.status == 200 else {
            throw SpotifyWebError(message: "Spotify ana sayfası açılamadı (\(home.status)).")
        }
        guard let mainUrl = TurkifySearchService.matches(
            #"https://open\.spotifycdn\.com/cdn/build/web-player/web-player\.[0-9a-f]+\.js"#, home.text
        ).first?[0] else {
            throw SpotifyWebError(message: "Spotify web oynatıcı dosyası bulunamadı.")
        }
        let main = try fetchText(mainUrl)
        guard main.status == 200 else {
            throw SpotifyWebError(message: "Spotify web oynatıcı dosyası açılamadı (\(main.status)).")
        }
        collectOperations(main.text)
        if let chunkUrl = TurkifySearchService.chunkUrl(main.text, TurkifySearchService.searchChunk) {
            let chunk = try fetchText(chunkUrl)
            if chunk.status == 200 { collectOperations(chunk.text) }
        }
    }

    private func collectOperations(_ script: String) {
        for groups in TurkifySearchService.matches(#""(\w+)","(?:query|mutation)","([0-9a-f]{64})""#, script) {
            operationHashes[groups[1]] = groups[2]
        }
    }

    /// Address of a lazily loaded route chunk, from the two id maps in the
    /// main file: one maps chunk ids to names, the other to content hashes.
    private static func chunkUrl(_ mainScript: String, _ chunk: String) -> String? {
        let maps: [[String: String]] = matches(#"\{\d+:"[^"]+"(?:,\d+:"[^"]+")*\}"#, mainScript).map { groups in
            var map: [String: String] = [:]
            for entry in matches(#"(\d+):"([^"]+)""#, groups[0]) {
                map[entry[1]] = entry[2]
            }
            return map
        }
        for (index, names) in maps.enumerated() {
            guard let id = names.first(where: { $0.value == chunk })?.key else { continue }
            for (other, hashes) in maps.enumerated() where other != index {
                if let hash = hashes[id], hash.range(of: "^[0-9a-f]{6,16}$", options: .regularExpression) != nil {
                    return "\(spotifyChunkBaseUrl)\(chunk).\(hash).js"
                }
            }
        }
        return nil
    }

    /// Every match of `pattern` in `text`, each as [whole, group 1, group 2...].
    private static func matches(_ pattern: String, _ text: String,
                                options: NSRegularExpression.Options = []) -> [[String]] {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return [] }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.matches(in: text, range: range).map { match in
            (0..<match.numberOfRanges).map { index in
                Range(match.range(at: index), in: text).map { String(text[$0]) } ?? ""
            }
        }
    }

    private func fetchText(_ url: String) throws -> (status: Int, text: String) {
        guard let target = URL(string: url) else {
            throw SpotifyWebError(message: "Geçersiz Spotify adresi.")
        }
        var request = URLRequest(url: target)
        request.setValue(TurkifySearchService.desktopUserAgent, forHTTPHeaderField: "User-Agent")
        let (data, response) = try perform(request)
        return (response.statusCode, String(data: data, encoding: .utf8) ?? "")
    }

    /// A web player track to the search result shape; nil for anything unusable.
    private func mapSpotifyTrack(_ track: [String: Any]?) -> [String: Any]? {
        guard let track = track else { return nil }
        let uri = track["uri"] as? String ?? ""
        var id = track["id"] as? String ?? ""
        if id.isEmpty && uri.hasPrefix("spotify:track:") {
            id = String(uri.dropFirst("spotify:track:".count))
        }
        let title = (track["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !id.isEmpty, !title.isEmpty else { return nil }
        let artistItems = (track["artists"] as? [String: Any])?["items"] as? [Any] ?? []
        let artists = artistItems.compactMap { entry -> String? in
            let profile = (entry as? [String: Any])?["profile"] as? [String: Any]
            let name = (profile?["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return name.isEmpty ? nil : name
        }
        let album = track["albumOfTrack"] as? [String: Any]
        let albumName = (album?["name"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let duration = (track["duration"] as? [String: Any]) ?? (track["trackDuration"] as? [String: Any])
        let milliseconds = (duration?["totalMilliseconds"] as? NSNumber)?.doubleValue ?? 0
        let sources = (album?["coverArt"] as? [String: Any])?["sources"] as? [Any] ?? []
        return [
            "id": "spotify-\(id)",
            "title": title,
            "artist": artists.isEmpty ? "Bilinmeyen sanatçı" : artists.joined(separator: ", "),
            "album": albumName.isEmpty ? "Spotify" : albumName,
            "duration": milliseconds > 0 ? Int((milliseconds / 1000.0).rounded()) : 0,
            "cover": bestCover(sources),
            "source": "spotify",
            "externalUrl": "https://open.spotify.com/track/\(id)",
            "previewUrl": NSNull(),
        ]
    }

    private func bestCover(_ sources: [Any]) -> String {
        let usable = sources.compactMap { $0 as? [String: Any] }.filter { !($0["url"] as? String ?? "").isEmpty }
        guard let first = usable.first else { return TurkifySearchService.defaultCover }
        func width(_ source: [String: Any]) -> Double { (source["width"] as? NSNumber)?.doubleValue ?? 0 }
        if let widest = usable.filter({ $0["width"] is NSNumber }).max(by: { width($0) < width($1) }) {
            return widest["url"] as? String ?? TurkifySearchService.defaultCover
        }
        let large = usable.first { ($0["url"] as? String ?? "").contains(TurkifySearchService.largeCoverMark) }
        return (large ?? first)["url"] as? String ?? TurkifySearchService.defaultCover
    }

    // MARK: - YouTube

    private func youtube(_ query: String, _ apiKey: String, _ pageToken: String,
                         _ limit: Int) throws -> (items: [[String: Any]], nextPageToken: String) {
        var components = URLComponents(string: TurkifySearchService.youtubeSearchUrl)!
        var queryItems = [
            URLQueryItem(name: "part", value: "snippet"),
            URLQueryItem(name: "type", value: "video"),
            URLQueryItem(name: "videoCategoryId", value: "10"),
            URLQueryItem(name: "maxResults", value: String(limit)),
            URLQueryItem(name: "q", value: query),
            URLQueryItem(name: "key", value: apiKey),
        ]
        if !pageToken.isEmpty {
            queryItems.append(URLQueryItem(name: "pageToken", value: pageToken))
        }
        components.queryItems = queryItems
        let (data, response) = try perform(URLRequest(url: components.url!))
        guard (200..<300).contains(response.statusCode) else {
            throw HttpFailure(response.statusCode)
        }
        let root = TurkifySupport.parseObject(String(data: data, encoding: .utf8))
        var result: [[String: Any]] = []
        for item in root["items"] as? [Any] ?? [] {
            guard let item = item as? [String: Any],
                  let id = item["id"] as? [String: Any],
                  let snippet = item["snippet"] as? [String: Any],
                  let videoId = id["videoId"] as? String, !videoId.isEmpty else { continue }
            let thumbnails = snippet["thumbnails"] as? [String: Any]
            let cover = thumbnail(thumbnails, "high", thumbnail(thumbnails, "medium", "/covers/demo-01.svg"))
            result.append([
                "id": "youtube-\(videoId)",
                "title": snippet["title"] as? String ?? "Unknown",
                "artist": snippet["channelTitle"] as? String ?? "YouTube",
                "album": "YouTube",
                "duration": 0,
                "cover": cover,
                "source": "youtube",
                "videoId": videoId,
                "externalUrl": "https://www.youtube.com/watch?v=\(videoId)",
            ])
        }
        return (result, root["nextPageToken"] as? String ?? "")
    }

    private func thumbnail(_ thumbnails: [String: Any]?, _ key: String, _ fallback: String) -> String {
        guard let value = thumbnails?[key] as? [String: Any] else { return fallback }
        return value["url"] as? String ?? fallback
    }

    // MARK: - Suggestions

    private static let suggestUrl = "https://suggestqueries.google.com/complete/search"
    private let suggestLock = NSLock()
    private var suggestCache: [String: (values: [String], expiresMs: Double)] = [:]
    private var suggestOrder: [String] = []

    /// Same service, parameters and cache rules as the desktop /api/suggest
    /// route. Suggestions must not block search: every failure answers an
    /// empty list and is never cached.
    func suggest(_ requestUrl: String) -> Result {
        let empty = Result(status: 200, body: TurkifySupport.jsonString(["suggestions": [String]()]))
        let query = (queryParameters(requestUrl)["q"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.count >= 2, query.count <= 200 else { return empty }
        let key = query.lowercased(with: Locale(identifier: "tr_TR"))
        let nowMs = Date().timeIntervalSince1970 * 1000
        suggestLock.lock()
        let hit = suggestCache[key]
        suggestLock.unlock()
        if let hit = hit, hit.expiresMs > nowMs {
            return Result(status: 200, body: TurkifySupport.jsonString(["suggestions": hit.values]))
        }

        guard var components = URLComponents(string: Self.suggestUrl) else { return empty }
        components.queryItems = [
            URLQueryItem(name: "client", value: "firefox"),
            URLQueryItem(name: "ds", value: "yt"),
            URLQueryItem(name: "hl", value: "tr"),
            URLQueryItem(name: "gl", value: "TR"),
            URLQueryItem(name: "q", value: query),
        ]
        guard let url = components.url else { return empty }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2.5
        guard let (data, response) = try? perform(request),
              (200..<300).contains(response.statusCode),
              let values = Self.parseSuggestions(Self.decodeSuggestBody(data)) else {
            return empty
        }

        suggestLock.lock()
        if suggestCache[key] == nil {
            if suggestOrder.count >= 300 {
                suggestCache.removeValue(forKey: suggestOrder.removeFirst())
            }
            suggestOrder.append(key)
        }
        suggestCache[key] = (values, nowMs + 300_000)
        suggestLock.unlock()
        return Result(status: 200, body: TurkifySupport.jsonString(["suggestions": values]))
    }

    /// The service mostly sends Turkish letters as windows-1254; strict UTF-8 first.
    static func decodeSuggestBody(_ data: Data) -> String {
        return String(data: data, encoding: .utf8)
            ?? String(data: data, encoding: .windowsCP1254)
            ?? ""
    }

    static func parseSuggestions(_ body: String) -> [String]? {
        guard let root = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [Any],
              root.count > 1 else { return nil }
        var values: [String] = []
        for case let item as String in (root[1] as? [Any]) ?? [] where item.count <= 200 && !values.contains(item) {
            values.append(item)
            if values.count == 8 { break }
        }
        return values
    }

    // MARK: - Shared helpers

    private func baseResponse(_ query: String, _ results: [Any]) -> [String: Any] {
        return ["source": "mixed", "query": query, "results": results]
    }

    private func header(_ headers: [String: Any], _ name: String) -> String {
        for (key, value) in headers {
            if key.lowercased() == name.lowercased() {
                return (value as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return ""
    }

    private func queryParameters(_ requestUrl: String) -> [String: String] {
        guard let url = URL(string: requestUrl.replacingOccurrences(of: " ", with: "%20")),
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems else {
            return [:]
        }
        var values: [String: String] = [:]
        for item in items {
            values[item.name] = item.value ?? ""
        }
        return values
    }

    /// Blocking request: plugin calls already run on a background work queue,
    /// and URLSession answers on its own queue, so waiting here is safe. (The
    /// async `data(for:)` cannot be called from these synchronous routes.)
    private func perform(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let semaphore = DispatchSemaphore(value: 0)
        var outcome: Swift.Result<(Data, URLResponse), Error> = .failure(HttpFailure(0))
        let task = session.dataTask(with: request) { data, response, error in
            if let error = error {
                outcome = .failure(error)
            } else if let response = response {
                outcome = .success((data ?? Data(), response))
            }
            semaphore.signal()
        }
        task.resume()
        semaphore.wait()
        let (data, response) = try outcome.get()
        guard let http = response as? HTTPURLResponse else {
            throw HttpFailure(0)
        }
        return (data, http)
    }
}

struct HttpFailure: Error {
    let status: Int
    init(_ status: Int) { self.status = status }
}
