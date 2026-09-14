import Foundation

/// Swift twin of Android's `TurkifySearchService`: Spotify Web API and the
/// YouTube Data API v3 searched with the keys the page passes along in
/// headers, results interleaved. No pairing token is involved - these calls
/// go straight to the providers over https.
final class TurkifySearchService {

    struct Result {
        let status: Int
        let body: String
    }

    private static let spotifyTokenUrl = "https://accounts.spotify.com/api/token"
    private static let spotifySearchUrl = "https://api.spotify.com/v1/search"
    private static let youtubeSearchUrl = "https://www.googleapis.com/youtube/v3/search"

    private let session: URLSession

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
            return Result(status: failure.status, body: TurkifySupport.jsonString(["error": "Arama başarısız oldu."]))
        } catch {
            return Result(status: 500, body: TurkifySupport.jsonString(["error": "Arama başarısız oldu."]))
        }
    }

    private func searchThrows(_ requestUrl: String, _ headers: [String: Any]) throws -> Result {
        let params = queryParameters(requestUrl)
        let query = (params["q"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let sources = params["sources"] ?? "spotify,youtube"
        guard query.count >= 2 else {
            return Result(status: 200, body: TurkifySupport.jsonString(baseResponse(query, [])))
        }

        let spotifyId = header(headers, "x-spotify-client-id")
        let spotifySecret = header(headers, "x-spotify-client-secret")
        let youtubeKey = header(headers, "x-youtube-api-key")
        let wantsSpotify = sources.contains("spotify")
        let wantsYoutube = sources.contains("youtube")
        if spotifyId.isEmpty && youtubeKey.isEmpty {
            return Result(status: 503, body: TurkifySupport.jsonString(
                ["error": "Arama için Spotify veya YouTube API anahtarı gerekli."]))
        }

        var spotify: [[String: Any]] = []
        var youtube: [[String: Any]] = []
        var errors: [Any] = []
        var spotifyAuthFailed = false
        var youtubeAuthFailed = false
        var youtubeQuotaExceeded = false
        var nextYoutubeToken = ""
        let spotifyOffset = Int(params["spotifyOffset"] ?? "") ?? 0
        let limit = wantsSpotify && wantsYoutube ? 5 : 10

        if wantsSpotify && !spotifyId.isEmpty && !spotifySecret.isEmpty {
            do {
                spotify = try self.spotify(query, spotifyId, spotifySecret, spotifyOffset, limit)
            } catch let failure as HttpFailure {
                spotifyAuthFailed = failure.status == 400 || failure.status == 401 || failure.status == 403
                errors.append("Spotify hatası (\(failure.status)).")
            } catch {
                errors.append("Spotify hatası.")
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
                    errors.append("YouTube hatası (\(failure.status)).")
                }
            } catch {
                errors.append("YouTube hatası.")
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
        if wantsSpotify && (spotifyId.isEmpty || spotifySecret.isEmpty || spotifyAuthFailed) {
            body["needsSpotifyKeys"] = true
        }
        if wantsYoutube && (youtubeKey.isEmpty || youtubeAuthFailed) {
            body["needsYoutubeKey"] = true
        }
        if !spotify.isEmpty { body["nextSpotifyOffset"] = spotifyOffset + spotify.count }
        if !nextYoutubeToken.isEmpty { body["nextYoutubePageToken"] = nextYoutubeToken }
        return Result(status: 200, body: TurkifySupport.jsonString(body))
    }

    // MARK: - Spotify

    private func spotify(_ query: String, _ clientId: String, _ clientSecret: String,
                         _ offset: Int, _ limit: Int) throws -> [[String: Any]] {
        let credentials = Data("\(clientId):\(clientSecret)".utf8).base64EncodedString()
        var tokenRequest = URLRequest(url: URL(string: TurkifySearchService.spotifyTokenUrl)!)
        tokenRequest.httpMethod = "POST"
        tokenRequest.setValue("Basic \(credentials)", forHTTPHeaderField: "Authorization")
        tokenRequest.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        tokenRequest.httpBody = "grant_type=client_credentials".data(using: .utf8)
        let (tokenData, tokenResponse) = try perform(tokenRequest)
        guard (200..<300).contains(tokenResponse.statusCode) else {
            throw HttpFailure(tokenResponse.statusCode)
        }
        let token = TurkifySupport.parseObject(String(data: tokenData, encoding: .utf8))["access_token"] as? String ?? ""
        if token.isEmpty { throw HttpFailure(401) }

        var url = URLComponents(string: TurkifySearchService.spotifySearchUrl)!
        url.queryItems = [
            URLQueryItem(name: "q", value: query),
            URLQueryItem(name: "type", value: "track"),
            URLQueryItem(name: "limit", value: String(limit)),
            URLQueryItem(name: "offset", value: String(offset)),
        ]
        var searchRequest = URLRequest(url: url.url!)
        searchRequest.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (searchData, searchResponse) = try perform(searchRequest)
        guard (200..<300).contains(searchResponse.statusCode) else {
            throw HttpFailure(searchResponse.statusCode)
        }
        let tracks = TurkifySupport.parseObject(String(data: searchData, encoding: .utf8))["tracks"] as? [String: Any]
        let items = tracks?["items"] as? [Any] ?? []

        var result: [[String: Any]] = []
        for item in items {
            guard let item = item as? [String: Any] else { continue }
            let album = item["album"] as? [String: Any]
            var artist = ""
            if let artists = item["artists"] as? [Any] {
                artist = artists.compactMap { ($0 as? [String: Any])?["name"] as? String }.joined(separator: ", ")
            }
            var cover = "/covers/demo-01.svg"
            if let images = album?["images"] as? [Any], let first = images.first as? [String: Any],
               let imageUrl = first["url"] as? String {
                cover = imageUrl
            }
            let durationMs = (item["duration_ms"] as? NSNumber)?.doubleValue ?? 0
            let externalUrls = item["external_urls"] as? [String: Any]
            result.append([
                "id": "spotify-\(item["id"] as? String ?? "")",
                "title": item["name"] as? String ?? "Unknown",
                "artist": artist.isEmpty ? "Unknown artist" : artist,
                "album": album?["name"] as? String ?? "Spotify",
                "duration": Int((durationMs / 1000.0).rounded()),
                "cover": cover,
                "source": "spotify",
                "externalUrl": externalUrls?["spotify"] as? String ?? "",
                "previewUrl": item["preview_url"] as? String ?? NSNull(),
            ])
        }
        return result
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

    private func perform(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let (data, response) = try session.data(for: request)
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
