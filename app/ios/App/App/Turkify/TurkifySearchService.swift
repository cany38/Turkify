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
    private static let youtubeVideosUrl = "https://www.googleapis.com/youtube/v3/videos"

    // --- Keyless YouTube (InnerTube) ---------------------------------------
    //
    // The same road youtube.com's own web player uses: the public web client
    // key, no account, no daily quota. The response shape is undocumented, so
    // every field is read defensively and an unusable row is dropped instead
    // of throwing.
    private static let innerTubeBase = "https://www.youtube.com/youtubei/v1"
    private static let innerTubeWebKey = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8"
    private static let innerTubeClientVersion = "2.20240701.00.00"
    /// InnerTube answers about twenty rows a page; a longer video is not a song.
    private static let maxPageTracks = 20
    private static let maxTrackSeconds = 1800
    /// Podcast episodes run long; the podcast road accepts up to six hours.
    private static let maxPodcastSeconds = 6 * 3600
    private static let youtubeVideoIdPattern = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{6,20}$")
    private static let mixTrackLimit = 25
    private static let mixTtlMs: Double = 60 * 60 * 1000
    private static let mixEmptyTtlMs: Double = 5 * 60 * 1000
    private static let mixCacheMaxEntries = 100
    private static let mixInitialDataMarker = "var ytInitialData = "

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
    private let mixLock = NSLock()
    private var mixCache: [String: (expiresMs: Double, tracks: [[String: Any]])] = [:]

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

    /// `/api/youtube/trending`: the items Discover sprinkles through its feed.
    /// Keyless, so it is a search for Turkey's trending songs or videos; a
    /// failure answers 502 with its reason, never an empty list.
    func trending(_ requestUrl: String) -> Result {
        let music = queryParameters(requestUrl)["kind"] == "music"
        let query = music ? "Türkiye trend şarkılar" : "Türkiye trend videolar"
        do {
            let page = try innerTubeSearch(query, "", false)
            return Result(status: 200, body: TurkifySupport.jsonString(["results": page.items]))
        } catch {
            let reason = String(String(describing: error).prefix(160))
            return Result(status: 502, body: TurkifySupport.jsonString([
                "results": [],
                "error": "YouTube trend listesine ulaşılamadı (\(reason)).",
            ]))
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
        // The podcast (video) road is a YouTube search that also keeps long
        // uploads; it stands in for the music road when ticked.
        let podcast = sources.contains("podcast")
        let wantsYoutube = sources.contains("youtube") || podcast

        var spotify: [[String: Any]] = []
        var youtube: [[String: Any]] = []
        var errors: [Any] = []
        var youtubeQuotaExceeded = false
        var usedBackupKey = false
        var nextYoutubeToken = ""
        var nextSpotifyOffset: Int?
        let spotifyOffset = Int(params["spotifyOffset"] ?? "") ?? 0
        let limit = 20
        // A page turn without a Spotify cursor means Spotify already ran out;
        // asking again would only repeat its first page (same rule as desktop).
        let pageTurn = params["spotifyOffset"] != nil || params["youtubePageToken"] != nil

        let group = DispatchGroup()
        var spotifyError: String?
        if wantsSpotify && (!pageTurn || params["spotifyOffset"] != nil) {
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { group.leave() }
                do {
                    let page = try self.spotify(query, spotifyOffset, limit)
                    spotify = page.items
                    nextSpotifyOffset = page.nextOffset
                } catch let failure as SpotifyWebError {
                    spotifyError = "Spotify araması başarısız: \(failure.message)"
                } catch {
                    spotifyError = "Spotify araması başarısız: \(error.localizedDescription)"
                }
            }
        }

        // Keyless first: InnerTube needs no key and no quota. The stored key is
        // the backup road, dialled only when the keyless road throws or comes
        // back empty (which is what a silent shape change looks like).
        if wantsYoutube {
            let pageToken = params["youtubePageToken"] ?? ""
            var keylessFailed = false
            do {
                let page = try innerTubeSearch(query, pageToken, podcast)
                if !page.items.isEmpty || youtubeKey.isEmpty {
                    youtube = page.items
                    nextYoutubeToken = page.nextPageToken
                } else {
                    keylessFailed = true
                }
            } catch {
                if youtubeKey.isEmpty {
                    errors.append("YOUTUBE_ERROR:0")
                } else {
                    keylessFailed = true
                }
            }
            if keylessFailed {
                do {
                    let page = try self.youtube(query, youtubeKey, pageToken, limit, podcast)
                    youtube = page.items
                    nextYoutubeToken = page.nextPageToken
                    usedBackupKey = true
                } catch let failure as HttpFailure {
                    // A spent quota (429) travels on its own flag, like desktop:
                    // the page shows the short red warning with the hours until reset.
                    if failure.status == 429 {
                        youtubeQuotaExceeded = true
                    } else {
                        errors.append("YOUTUBE_ERROR:\(failure.status)")
                    }
                } catch {
                    errors.append("YOUTUBE_ERROR:0")
                }
            }
        }

        group.wait()
        if let spotifyError = spotifyError { errors.append(spotifyError) }

        var interleaved: [Any] = []
        let longest = max(spotify.count, youtube.count)
        for index in 0..<longest {
            if index < spotify.count { interleaved.append(spotify[index]) }
            if index < youtube.count { interleaved.append(youtube[index]) }
        }

        var body = baseResponse(query, interleaved)
        if !errors.isEmpty { body["errors"] = errors }
        if youtubeQuotaExceeded { body["youtubeQuotaExceeded"] = true }
        if usedBackupKey { body["usedBackupKey"] = true }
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

    // MARK: - YouTube Mix fallback

    static func isVideoId(_ value: String) -> Bool {
        let range = NSRange(value.startIndex..., in: value)
        return youtubeVideoIdPattern.firstMatch(in: value, range: range) != nil
    }

    /// The watch page whose playlist panel holds the radio list for this video.
    private static func mixUrl(_ videoId: String) -> String {
        let id = videoId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? videoId
        return "https://www.youtube.com/watch?v=\(id)&list=RD\(id)"
    }

    /// Spotify's rows first, then fresh Mix rows, each song once.
    func mergeSimilarResults(_ spotify: [[String: Any]], _ mix: [[String: Any]],
                             seedVideoId: String, limit: Int) -> [[String: Any]] {
        var merged: [[String: Any]] = []
        var seen = Set<String>()
        for track in spotify {
            let id = track["id"] as? String ?? ""
            if seen.insert(id).inserted { merged.append(track) }
        }
        for track in mix {
            if (track["videoId"] as? String ?? "") == seedVideoId { continue }
            let id = track["id"] as? String ?? ""
            if seen.insert(id).inserted { merged.append(track) }
        }
        return Array(merged.prefix(max(0, limit)))
    }

    /// The cached Mix for a video, or an empty list when the page cannot be read.
    func youtubeMix(_ videoId: String, _ limit: Int) -> [[String: Any]] {
        let id = videoId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard TurkifySearchService.isVideoId(id) else { return [] }
        let nowMs = Date().timeIntervalSince1970 * 1000
        mixLock.lock()
        if let cached = mixCache[id] {
            if cached.expiresMs > nowMs {
                mixLock.unlock()
                return cached.tracks
            }
            mixCache.removeValue(forKey: id)
        }
        mixLock.unlock()

        var tracks: [[String: Any]] = []
        if let page = try? fetchText(TurkifySearchService.mixUrl(id)), page.status == 200 {
            tracks = parseYoutubeMixPage(page.text, id, limit)
        }

        mixLock.lock()
        mixCache[id] = (nowMs + (tracks.isEmpty ? TurkifySearchService.mixEmptyTtlMs
                                                : TurkifySearchService.mixTtlMs), tracks)
        while mixCache.count > TurkifySearchService.mixCacheMaxEntries,
              let oldest = mixCache.keys.first {
            mixCache.removeValue(forKey: oldest)
        }
        mixLock.unlock()
        return tracks
    }

    /// Every `playlistPanelVideoRenderer` in the tree, in document order.
    private static func collectMixVideos(_ node: Any, _ out: inout [[String: Any]]) {
        if let array = node as? [Any] {
            for item in array { collectMixVideos(item, &out) }
            return
        }
        guard let object = node as? [String: Any] else { return }
        if let video = object["playlistPanelVideoRenderer"] as? [String: Any] { out.append(video) }
        for value in object.values { collectMixVideos(value, &out) }
    }

    /// The JSON object that starts at `index`, brace by brace, strings skipped.
    private static func jsonObjectPrefix(_ text: String, from index: String.Index) -> String? {
        var depth = 0
        var inString = false
        var escaped = false
        var start: String.Index?
        var cursor = index
        while cursor < text.endIndex {
            let character = text[cursor]
            if inString {
                if escaped {
                    escaped = false
                } else if character == "\\" {
                    escaped = true
                } else if character == "\"" {
                    inString = false
                }
            } else if character == "\"" {
                inString = true
            } else if character == "{" {
                if depth == 0 { start = cursor }
                depth += 1
            } else if character == "}" {
                depth -= 1
                if depth == 0, let first = start { return String(text[first...cursor]) }
            }
            cursor = text.index(after: cursor)
        }
        return nil
    }

    /// The Mix rows from a watch page's embedded `ytInitialData`.
    private func parseYoutubeMixPage(_ html: String, _ seedVideoId: String, _ limit: Int) -> [[String: Any]] {
        guard let marker = html.range(of: TurkifySearchService.mixInitialDataMarker),
              let json = TurkifySearchService.jsonObjectPrefix(html, from: marker.upperBound),
              let data = json.data(using: .utf8),
              let root = try? JSONSerialization.jsonObject(with: data) else {
            return []
        }
        var videos: [[String: Any]] = []
        TurkifySearchService.collectMixVideos(root, &videos)
        var tracks: [[String: Any]] = []
        var seen = Set<String>()
        let maxTracks = max(1, min(limit, TurkifySearchService.mixTrackLimit))
        for video in videos {
            guard let track = mapInnerTubeVideo(video, false) else { continue }
            let videoId = track["videoId"] as? String ?? ""
            if videoId.isEmpty || videoId == seedVideoId { continue }
            let id = track["id"] as? String ?? ""
            if !seen.insert(id).inserted { continue }
            tracks.append(track)
            if tracks.count >= maxTracks { break }
        }
        return tracks
    }

    // MARK: - YouTube

    private func youtube(_ query: String, _ apiKey: String, _ pageToken: String,
                         _ limit: Int, _ podcast: Bool) throws -> (items: [[String: Any]], nextPageToken: String) {
        var components = URLComponents(string: TurkifySearchService.youtubeSearchUrl)!
        var queryItems = [
            URLQueryItem(name: "part", value: "snippet"),
            URLQueryItem(name: "type", value: "video"),
            URLQueryItem(name: "maxResults", value: String(limit)),
            URLQueryItem(name: "q", value: query),
            URLQueryItem(name: "key", value: apiKey),
        ]
        // The music road restricts to the Music category; the podcast road
        // must not, or long uploads never surface.
        if !podcast { queryItems.append(URLQueryItem(name: "videoCategoryId", value: "10")) }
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
            var track: [String: Any] = [
                "id": "youtube-\(videoId)",
                "title": snippet["title"] as? String ?? "Unknown",
                "artist": snippet["channelTitle"] as? String ?? "YouTube",
                "album": "YouTube",
                "duration": 0,
                "cover": cover,
                "source": "youtube",
                "videoId": videoId,
                "externalUrl": "https://www.youtube.com/watch?v=\(videoId)",
            ]
            if podcast { track["podcast"] = true }
            result.append(track)
        }
        return (result, root["nextPageToken"] as? String ?? "")
    }

    private func thumbnail(_ thumbnails: [String: Any]?, _ key: String, _ fallback: String) -> String {
        guard let value = thumbnails?[key] as? [String: Any] else { return fallback }
        return value["url"] as? String ?? fallback
    }

    // MARK: - Keyless YouTube (InnerTube)

    private func innerTubeContext() -> [String: Any] {
        return ["client": [
            "clientName": "WEB",
            "clientVersion": TurkifySearchService.innerTubeClientVersion,
            "hl": "tr",
            "gl": "TR",
        ]]
    }

    private func innerTubePost(_ path: String, _ body: [String: Any]) throws -> [String: Any] {
        guard let url = URL(string: "\(TurkifySearchService.innerTubeBase)/\(path)?key=\(TurkifySearchService.innerTubeWebKey)") else {
            throw HttpFailure(0)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(TurkifySearchService.desktopUserAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("tr-TR,tr;q=0.9,en;q=0.6", forHTTPHeaderField: "Accept-Language")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try perform(request)
        guard (200..<300).contains(response.statusCode) else {
            throw HttpFailure(response.statusCode)
        }
        return TurkifySupport.parseObject(String(data: data, encoding: .utf8))
    }

    /// Every `videoRenderer` in the tree, in document order.
    private func collectVideos(_ node: Any, _ out: inout [[String: Any]]) {
        if let array = node as? [Any] {
            for item in array { collectVideos(item, &out) }
            return
        }
        guard let object = node as? [String: Any] else { return }
        if let video = (object["videoRenderer"] ?? object["gridVideoRenderer"]) as? [String: Any] { out.append(video) }
        for value in object.values { collectVideos(value, &out) }
    }

    /// The first continuation token in the tree; the last page carries none.
    private func firstContinuation(_ node: Any) -> String? {
        if let array = node as? [Any] {
            for item in array {
                if let found = firstContinuation(item) { return found }
            }
            return nil
        }
        guard let object = node as? [String: Any] else { return nil }
        if let command = object["continuationCommand"] as? [String: Any],
           let token = command["token"] as? String, !token.isEmpty {
            return token
        }
        for value in object.values {
            if let found = firstContinuation(value) { return found }
        }
        return nil
    }

    /// `simpleText`, or the concatenated `runs`; YouTube alternates between them.
    private func textOf(_ node: Any?) -> String {
        guard let object = node as? [String: Any] else { return "" }
        if let simple = object["simpleText"] as? String, !simple.isEmpty {
            return simple.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard let runs = object["runs"] as? [Any] else { return "" }
        var text = ""
        for run in runs {
            if let item = run as? [String: Any], let piece = item["text"] as? String { text += piece }
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// "3:45" or "1:02:33" to seconds; 0 when unreadable.
    private func durationOf(_ node: Any?) -> Int {
        let text = textOf(node)
        if text.isEmpty { return 0 }
        var total = 0
        for part in text.split(separator: ":") {
            guard let value = Int(part.trimmingCharacters(in: .whitespaces)), value >= 0 else { return 0 }
            total = total * 60 + value
        }
        return total
    }

    /// Cover URLs, smallest first, as the renderer lists them.
    private func thumbnailsOf(_ node: Any?) -> [String] {
        guard let object = node as? [String: Any], let list = object["thumbnails"] as? [Any] else { return [] }
        var urls: [String] = []
        for item in list {
            if let entry = item as? [String: Any], let url = entry["url"] as? String, !url.isEmpty {
                urls.append(url)
            }
        }
        return urls
    }

    /// Live broadcasts carry a live badge or LIVE thumbnail overlay and never play cleanly as tracks.
    private func isLiveVideo(_ video: [String: Any]) -> Bool {
        if let badges = video["badges"] as? [[String: Any]] {
            for badge in badges {
                if let renderer = badge["metadataBadgeRenderer"] as? [String: Any],
                   (renderer["style"] as? String) == "BADGE_STYLE_TYPE_LIVE_NOW" {
                    return true
                }
            }
        }
        if let overlays = video["thumbnailOverlays"] as? [[String: Any]] {
            for overlay in overlays {
                guard let renderer = overlay["thumbnailOverlayTimeStatusRenderer"] as? [String: Any] else { continue }
                if (renderer["style"] as? String) == "LIVE" { return true }
                let text = textOf(renderer["text"]).uppercased()
                if text == "LIVE" || text == "CANLI" { return true }
            }
        }
        return false
    }

    /// Reads duration from `lengthText`, `thumbnailOverlays`, or `lengthSeconds`.
    private func extractVideoDuration(_ video: [String: Any]) -> Int {
        let fromText = durationOf(video["lengthText"])
        if fromText > 0 { return fromText }
        if let overlays = video["thumbnailOverlays"] as? [[String: Any]] {
            for overlay in overlays {
                if let renderer = overlay["thumbnailOverlayTimeStatusRenderer"] as? [String: Any] {
                    let fromOverlay = durationOf(renderer["text"])
                    if fromOverlay > 0 { return fromOverlay }
                }
            }
        }
        if let secInt = video["lengthSeconds"] as? Int, secInt > 0 { return secInt }
        if let secStr = video["lengthSeconds"] as? String, let sec = Int(secStr), sec > 0 { return sec }
        return 0
    }

    /// A `videoRenderer` to the search-result shape; nil for anything unusable.
    private func mapInnerTubeVideo(_ video: [String: Any], _ podcast: Bool) -> [String: Any]? {
        let videoId = video["videoId"] as? String ?? ""
        let title = textOf(video["title"])
        if videoId.isEmpty || title.isEmpty || isLiveVideo(video) { return nil }
        let duration = extractVideoDuration(video)
        // The music road skips long uploads; the podcast road keeps them.
        let maxSeconds = podcast ? TurkifySearchService.maxPodcastSeconds : TurkifySearchService.maxTrackSeconds
        if duration > 0 && duration > maxSeconds { return nil }
        var artist = textOf(video["ownerText"])
        if artist.isEmpty { artist = textOf(video["longBylineText"]) }
        if artist.isEmpty { artist = textOf(video["shortBylineText"]) }
        if artist.isEmpty { artist = "YouTube" }
        let cover = thumbnailsOf(video["thumbnail"]).last ?? TurkifySearchService.defaultCover
        var track: [String: Any] = [
            "id": "youtube-\(videoId)",
            "title": title,
            "artist": artist,
            "album": "YouTube",
            "duration": duration,
            "cover": cover,
            "source": "youtube",
            "videoId": videoId,
            "externalUrl": "https://www.youtube.com/watch?v=\(videoId)",
        ]
        if podcast { track["podcast"] = true }
        return track
    }

    private func innerTubeSearch(_ query: String, _ continuation: String, _ podcast: Bool) throws -> (items: [[String: Any]], nextPageToken: String) {
        var body: [String: Any] = ["context": innerTubeContext()]
        if continuation.isEmpty { body["query"] = query } else { body["continuation"] = continuation }
        let payload = try innerTubePost("search", body)

        var videos: [[String: Any]] = []
        collectVideos(payload, &videos)

        var tracks: [[String: Any]] = []
        var seen = Set<String>()
        for video in videos {
            guard let track = mapInnerTubeVideo(video, podcast) else { continue }
            let id = track["id"] as? String ?? ""
            if !seen.insert(id).inserted { continue }
            tracks.append(track)
            if tracks.count >= TurkifySearchService.maxPageTracks { break }
        }
        // A page that yields no usable row also yields no cursor, so a shape
        // change cannot loop the client forever.
        let next = tracks.isEmpty ? nil : firstContinuation(payload)
        return (tracks, next ?? "")
    }

    static func pickInnerTubeMatch(_ tracks: [[String: Any]], _ expectedDuration: Int) -> String? {
        var first: String?
        var closest: String?
        var closestDelta = Int.max
        for track in tracks {
            guard let videoId = track["videoId"] as? String, !videoId.isEmpty else { continue }
            if first == nil { first = videoId }
            let duration = track["duration"] as? Int ?? 0
            if expectedDuration <= 0 || duration <= 0 { continue }
            let delta = abs(duration - expectedDuration)
            if delta <= 3 { return videoId }
            if delta < closestDelta {
                closestDelta = delta
                closest = videoId
            }
        }
        return expectedDuration > 0 ? closest ?? first : first
    }

    func matchVideoId(title: String, artist: String, expectedDuration: Int) -> String? {
        let query = "\(title.trimmingCharacters(in: .whitespaces)) \(artist.trimmingCharacters(in: .whitespaces))"
            .trimmingCharacters(in: .whitespaces)
        if query.count < 2 { return nil }
        guard let page = try? innerTubeSearch(query, "", false) else { return nil }
        return TurkifySearchService.pickInnerTubeMatch(page.items, expectedDuration)
    }

    /// One video's metadata through the player endpoint; nil when unusable.
    private func innerTubeVideo(_ videoId: String) throws -> [String: Any]? {
        let body: [String: Any] = [
            "context": innerTubeContext(),
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true,
        ]
        let payload = try innerTubePost("player", body)
        // The player endpoint reports UNPLAYABLE for many videos that still
        // carry full metadata: it wants a signature and a PO token for the
        // stream itself, which yt-dlp supplies at playback time. Only a missing
        // videoDetails means "no such video".
        guard let details = payload["videoDetails"] as? [String: Any] else { return nil }
        let title = (details["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if title.isEmpty { return nil }
        var author = (details["author"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if author.isEmpty { author = "YouTube" }
        let seconds = Int((details["lengthSeconds"] as? String ?? "0").trimmingCharacters(in: .whitespaces)) ?? 0
        let cover = thumbnailsOf(details["thumbnail"]).last ?? TurkifySearchService.defaultCover
        return [
            "id": "youtube-\(videoId)",
            "title": title,
            "artist": author,
            "album": "YouTube",
            "duration": max(0, seconds),
            "cover": cover,
            "source": "youtube",
            "videoId": videoId,
            "externalUrl": "https://www.youtube.com/watch?v=\(videoId)",
        ]
    }

    /// The backup road: one `videos.list` call with the key from Settings.
    private func youtubeVideoWithKey(_ videoId: String, _ apiKey: String) throws -> [String: Any]? {
        var components = URLComponents(string: TurkifySearchService.youtubeVideosUrl)!
        components.queryItems = [
            URLQueryItem(name: "part", value: "snippet,contentDetails"),
            URLQueryItem(name: "id", value: videoId),
            URLQueryItem(name: "key", value: apiKey),
        ]
        let (data, response) = try perform(URLRequest(url: components.url!))
        guard (200..<300).contains(response.statusCode) else {
            throw HttpFailure(response.statusCode)
        }
        let root = TurkifySupport.parseObject(String(data: data, encoding: .utf8))
        guard let item = (root["items"] as? [Any])?.first as? [String: Any],
              let snippet = item["snippet"] as? [String: Any] else { return nil }
        let title = (snippet["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if title.isEmpty { return nil }
        var artist = (snippet["channelTitle"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if artist.isEmpty { artist = "YouTube" }
        let thumbnails = snippet["thumbnails"] as? [String: Any]
        let cover = thumbnail(thumbnails, "high", thumbnail(thumbnails, "medium", TurkifySearchService.defaultCover))
        let iso = (item["contentDetails"] as? [String: Any])?["duration"] as? String ?? ""
        return [
            "id": "youtube-\(videoId)",
            "title": title,
            "artist": artist,
            "album": "YouTube",
            "duration": Self.secondsFromIso8601(iso),
            "cover": cover,
            "source": "youtube",
            "videoId": videoId,
            "externalUrl": "https://www.youtube.com/watch?v=\(videoId)",
        ]
    }

    /// `PT#H#M#S` to seconds; 0 when unreadable.
    private static func secondsFromIso8601(_ iso: String) -> Int {
        guard let regex = try? NSRegularExpression(pattern: "^PT(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)S)?$") else { return 0 }
        let range = NSRange(iso.startIndex..., in: iso)
        guard let match = regex.firstMatch(in: iso, range: range) else { return 0 }
        func group(_ index: Int) -> Int {
            let groupRange = match.range(at: index)
            guard groupRange.location != NSNotFound, let swiftRange = Range(groupRange, in: iso) else { return 0 }
            return Int(iso[swiftRange]) ?? 0
        }
        return group(1) * 3600 + group(2) * 60 + group(3)
    }

    /// The video id for the supported YouTube watch/shorts/short-link forms.
    private static func youtubeVideoId(_ value: String) -> String? {
        let raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return nil }
        func valid(_ candidate: String) -> Bool {
            let range = NSRange(candidate.startIndex..., in: candidate)
            return youtubeVideoIdPattern.firstMatch(in: candidate, range: range) != nil
        }
        if valid(raw) { return raw }
        let normalized = raw.range(of: "^https?://", options: [.regularExpression, .caseInsensitive]) != nil
            ? raw
            : "https://\(raw)"
        guard let url = URL(string: normalized), let host = url.host?.lowercased() else { return nil }
        let bare = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        var candidate: String?
        if bare == "youtu.be" {
            candidate = url.path.split(separator: "/").first.map(String.init)
        } else if bare == "youtube.com" || bare == "m.youtube.com" || bare == "music.youtube.com" {
            if let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
               let queryId = components.queryItems?.first(where: { $0.name == "v" })?.value, !queryId.isEmpty {
                candidate = queryId
            } else {
                let parts = url.path.split(separator: "/").map(String.init)
                if let first = parts.first, first == "shorts" || first == "embed" || first == "live" {
                    candidate = parts.count > 1 ? parts[1] : nil
                }
            }
        }
        guard let found = candidate, valid(found) else { return nil }
        return found
    }

    /// Resolves a pasted YouTube link to a track row, keyless first.
    func youtubeLink(_ requestUrl: String, _ headers: [String: Any]) -> Result {
        let raw = queryParameters(requestUrl)["url"] ?? ""
        guard let videoId = Self.youtubeVideoId(raw) else {
            return Result(status: 400, body: TurkifySupport.jsonString([
                "code": "YOUTUBE_LINK_INVALID",
                "error": "Geçerli bir YouTube bağlantısı yapıştır.",
            ]))
        }
        let apiKey = header(headers, "x-youtube-api-key")

        // Keyless road (InnerTube player) first; the stored key is the backup.
        do {
            if let track = try innerTubeVideo(videoId) {
                return Result(status: 200, body: TurkifySupport.jsonString(["track": track]))
            }
            if apiKey.isEmpty {
                return Result(status: 404, body: TurkifySupport.jsonString([
                    "code": "YOUTUBE_LINK_NOT_FOUND",
                    "error": "Bu YouTube videosu bulunamadı veya erişilemiyor.",
                ]))
            }
        } catch {
            if apiKey.isEmpty {
                return Result(status: 502, body: TurkifySupport.jsonString([
                    "code": "YOUTUBE_LINK_UNAVAILABLE",
                    "error": "YouTube bağlantısı okunamadı.",
                ]))
            }
        }

        // The keyless road failed and a backup key is stored: take the second road.
        do {
            if let track = try youtubeVideoWithKey(videoId, apiKey) {
                return Result(status: 200, body: TurkifySupport.jsonString(["track": track, "usedBackupKey": true]))
            }
        } catch {
            return Result(status: 502, body: TurkifySupport.jsonString([
                "code": "YOUTUBE_LINK_UNAVAILABLE",
                "error": "YouTube bağlantısı okunamadı.",
                "usedBackupKey": true,
            ]))
        }
        return Result(status: 404, body: TurkifySupport.jsonString([
            "code": "YOUTUBE_LINK_NOT_FOUND",
            "error": "Bu YouTube videosu bulunamadı veya erişilemiyor.",
            "usedBackupKey": true,
        ]))
    }

    // MARK: - Instagram

    /// A validated Instagram link: shortcode plus the canonical public URL
    /// that is safe to hand to yt-dlp. Mirrors the closed parser in
    /// `src/lib/instagram-link.ts` (same host allowlist, same shapes) so the
    /// page and the shell agree on what counts as a link.
    struct InstagramLink {
        let shortcode: String
        let canonicalUrl: String
        let kind: String
    }

    static let instagramShortcodePattern = "^[A-Za-z0-9_-]{5,64}$"
    private static let instagramHosts: Set<String> = [
        "instagram.com", "www.instagram.com", "m.instagram.com",
        "instagr.am", "www.instagr.am",
    ]
    /// Media hosts the Instagram/Facebook CDNs use for images and video.
    /// Suffix match, never substring, so `fbcdn.net.evil.example` is rejected.
    private static let instagramMediaSuffixes = [
        "cdninstagram.com", "fbcdn.net", "instagram.com", "facebook.com", "fb.com",
    ]

    /// Parses every Instagram URL shape the page accepts, or nil. A bare
    /// shortcode is deliberately refused: the user pastes a real link.
    static func parseInstagramUrl(_ value: String) -> InstagramLink? {
        let raw = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty || raw.count > 2048 { return nil }

        let normalized = raw.range(of: "^https?://", options: [.regularExpression, .caseInsensitive]) != nil
            ? raw
            : "https://\(raw)"
        guard let components = URLComponents(string: normalized),
              let url = components.url else { return nil }
        guard url.scheme?.lowercased() == "https" || url.scheme?.lowercased() == "http" else { return nil }
        guard url.user == nil, url.password == nil else { return nil }
        if let port = components.port, port != 80, port != 443 { return nil }
        guard let host = url.host?.lowercased(), instagramHosts.contains(host) else { return nil }

        let parts = url.path.split(separator: "/").map(String.init).filter { !$0.isEmpty }
        guard !parts.isEmpty else { return nil }

        func canonical(_ kind: String, _ shortcode: String) -> InstagramLink {
            InstagramLink(
                shortcode: shortcode,
                canonicalUrl: "https://www.instagram.com/\(kind)/\(shortcode)/",
                kind: kind)
        }
        func clean(_ value: String?) -> String? {
            let shortcode = (value ?? "").trimmingCharacters(in: .whitespaces)
            guard shortcode.range(of: Self.instagramShortcodePattern, options: .regularExpression) != nil else {
                return nil
            }
            return shortcode
        }

        // instagr.am only has the /p/<shortcode> shape.
        if host == "instagr.am" || host == "www.instagr.am" {
            guard parts.count > 1, parts[0] == "p", let shortcode = clean(parts[1]) else { return nil }
            return canonical("p", shortcode)
        }

        let first = parts[0]
        let second = parts.count > 1 ? parts[1] : nil
        let third = parts.count > 2 ? parts[2] : nil
        if first == "reel" || first == "reels" {
            guard let shortcode = clean(second) else { return nil }
            return canonical("reel", shortcode)
        }
        if first == "p" {
            guard let shortcode = clean(second) else { return nil }
            return canonical("p", shortcode)
        }
        if first == "tv" {
            guard let shortcode = clean(second) else { return nil }
            return canonical("tv", shortcode)
        }
        if first == "share" {
            // /share/<shortcode> and /share/reel/<shortcode>; a share
            // shortcode has no reliable type, so /p/ is the safest form.
            guard let shortcode = clean(second == "reel" ? third : second) else { return nil }
            return canonical("p", shortcode)
        }
        return nil
    }

    /// True when a URL is an HTTPS media URL on an allowlisted Instagram CDN.
    static func isAllowedInstagramMediaUrl(_ value: String) -> Bool {
        guard let url = URL(string: value), url.scheme?.lowercased() == "https" else { return false }
        guard url.user == nil, url.password == nil else { return false }
        let host = url.host?.lowercased() ?? ""
        if host.isEmpty || host == "localhost" || host.hasSuffix(".localhost") { return false }
        return Self.instagramMediaSuffixes.contains { base in
            host == base || host.hasSuffix(".\(base)")
        }
    }

    /// Resolves a pasted Instagram link to a track row through yt-dlp.
    ///
    /// The same status codes and wording as the Windows `/api/instagram/link`
    /// route: 400 invalid, 504 timeout, 404 private/deleted, 502 otherwise.
    func instagramLink(_ requestUrl: String) -> Result {
        let raw = queryParameters(requestUrl)["url"] ?? ""
        guard let parsed = Self.parseInstagramUrl(raw) else {
            return Result(status: 400, body: TurkifySupport.jsonString([
                "code": "INVALID_URL",
                "error": "Geçerli bir Instagram bağlantısı yapıştır.",
            ]))
        }
        guard TurkifyPython.shared.start() else {
            return Result(status: 502, body: TurkifySupport.jsonString([
                "code": "FETCH_FAILED",
                "error": "Instagram içeriği okunamadı.",
            ]))
        }

        let outcome = TurkifyPython.shared.instagramInfo(url: parsed.canonicalUrl)
        switch outcome {
        case .failed(let message):
            let lower = message.lowercased()
            // yt-dlp words a private/deleted post as "empty media response" or
            // "logged-in"; both mean the same thing to the user.
            let missing = lower.range(
                of: "private|log ?ged.?in|login|sign in|not available|unavailable|empty media|404|forbidden",
                options: .regularExpression) != nil
            return Result(
                status: missing ? 404 : 502,
                body: TurkifySupport.jsonString([
                    "code": missing ? "UNAVAILABLE" : "FETCH_FAILED",
                    "error": missing
                        ? "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor."
                        : "Instagram içeriği okunamadı.",
                ]))
        case .ok(let json):
            let info = TurkifySupport.parseObject(json)
            guard !info.isEmpty, info["bridgeError"] == nil else {
                return Result(status: 404, body: TurkifySupport.jsonString([
                    "code": "UNAVAILABLE",
                    "error": "Bu Instagram içeriği gizli, silinmiş veya giriş istiyor.",
                ]))
            }
            return Result(status: 200, body: TurkifySupport.jsonString([
                "track": Self.instagramTrack(parsed: parsed, info: info),
            ]))
        }
    }

    /// The row the page renders. yt-dlp names the item differently per post
    /// type, so every known field is tried before the shortcode fallback.
    static func instagramTrack(parsed: InstagramLink, info: [String: Any]) -> [String: Any] {
        func text(_ value: Any?, _ max: Int = 300) -> String {
            guard let string = value as? String else { return "" }
            return String(string.trimmingCharacters(in: .whitespacesAndNewlines).prefix(max))
        }
        let title = text(info["track"]) != "" ? text(info["track"])
            : text(info["title"]) != "" ? text(info["title"])
            : "Instagram \(parsed.shortcode)"
        let artist = text(info["artist"]) != "" ? text(info["artist"])
            : text(info["creator"]) != "" ? text(info["creator"])
            : text(info["uploader"]) != "" ? text(info["uploader"])
            : text(info["channel"]) != "" ? text(info["channel"])
            : "Instagram"
        let rawDuration = info["duration"] as? Double ?? Double(info["duration"] as? Int ?? 0)
        let duration = rawDuration.isFinite && rawDuration > 0 ? Int(rawDuration.rounded()) : 0
        let thumbnail = text(info["thumbnail"], 2048)
        let cover = Self.isAllowedInstagramMediaUrl(thumbnail) ? thumbnail : "/covers/demo-01.svg"
        return [
            "id": "instagram-\(parsed.shortcode)",
            "title": title,
            "artist": artist,
            "album": "Instagram",
            "duration": duration,
            "cover": cover,
            "source": "instagram",
            "shortcode": parsed.shortcode,
            "externalUrl": parsed.canonicalUrl,
        ]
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
            URLQueryItem(name: "oe", value: "utf-8"),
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
