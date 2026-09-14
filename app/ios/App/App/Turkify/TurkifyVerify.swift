import Foundation

/// API key verification for the phone's own settings panels.
///
/// The desktop verifies keys server side and streams the steps as NDJSON; the
/// panels were built around that contract, so this answers the very same
/// shape natively: one POST in, newline-delimited {"step","status"} events
/// out. Same URLs, same probe calls, same Turkish messages.
///
/// No pairing token is attached anywhere here: these calls go straight to
/// Spotify/Google over https, never to a paired device.
final class TurkifyVerify {

    private static let spotifyTokenUrl = "https://accounts.spotify.com/api/token"
    private static let spotifySearchUrl = "https://api.spotify.com/v1/search"
    private static let youtubeVideosUrl = "https://www.googleapis.com/youtube/v3/videos"
    /// Fixed, ever-present video id to keep the quota cheap (same probe as desktop).
    private static let probeVideoId = "dQw4w9WgXcQ"

    private let session: URLSession

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 12
        configuration.timeoutIntervalForResource = 20
        session = URLSession(configuration: configuration)
    }

    /// Spotify client id + secret check: token, then a 1-result search.
    func verifySpotify(_ requestBody: String?) -> String {
        let body = TurkifySupport.parseObject(requestBody)
        let clientId = (body["clientId"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let clientSecret = (body["clientSecret"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        var out = ""
        if clientId.isEmpty || clientSecret.isEmpty {
            return event(&out, "token", "fail", "Client ID ve Client Secret boş olamaz.")
        }

        event(&out, "token", "running", nil)
        var token = ""
        var tokenError = ""
        do {
            let credentials = Data("\(clientId):\(clientSecret)".utf8).base64EncodedString()
            var request = URLRequest(url: URL(string: TurkifyVerify.spotifyTokenUrl)!)
            request.httpMethod = "POST"
            request.setValue("Basic \(credentials)", forHTTPHeaderField: "Authorization")
            request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            request.httpBody = "grant_type=client_credentials".data(using: .utf8)
            let (data, response) = try session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(status) {
                token = TurkifySupport.parseObject(String(data: data, encoding: .utf8))["access_token"] as? String ?? ""
                if token.isEmpty { tokenError = "Spotify yanıtında access_token yok." }
            } else {
                tokenError = describeTokenError(status, String(data: data, encoding: .utf8) ?? "")
            }
        } catch {
            tokenError = "Spotify'a bağlanılamadı."
        }
        if token.isEmpty {
            return event(&out, "token", "fail", tokenError)
        }
        event(&out, "token", "ok", nil)

        event(&out, "search", "running", nil)
        do {
            var request = URLRequest(url: URL(string: "\(TurkifyVerify.spotifySearchUrl)?q=test&type=track&limit=1")!)
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            let (data, response) = try session.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(status) {
                event(&out, "search", "ok", nil)
            } else {
                let bodyText = String(data: data, encoding: .utf8) ?? ""
                event(&out, "search", "fail", "Arama isteği reddedildi (\(status)). \(bodyText)".trimmingCharacters(in: .whitespaces))
            }
        } catch {
            event(&out, "search", "fail", "Arama denemesi başarısız.")
        }
        return out
    }

    /// YouTube API key check: a single 1-unit videos.list call.
    func verifyYoutube(_ requestBody: String?) -> String {
        let body = TurkifySupport.parseObject(requestBody)
        let apiKey = (body["apiKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        var out = ""
        if apiKey.isEmpty {
            return event(&out, "key", "fail", "API anahtarı boş olamaz.")
        }

        event(&out, "key", "running", nil)
        do {
            let encodedKey = apiKey.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? apiKey
            let url = URL(string: "\(TurkifyVerify.youtubeVideosUrl)?part=id&id=\(TurkifyVerify.probeVideoId)&key=\(encodedKey)")!
            let (data, response) = try session.data(for: URLRequest(url: url))
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200..<300).contains(status) {
                event(&out, "key", "ok", nil)
            } else {
                event(&out, "key", "fail", describeKeyError(status, String(data: data, encoding: .utf8) ?? ""))
            }
        } catch {
            event(&out, "key", "fail", "YouTube'a bağlanılamadı.")
        }
        return out
    }

    // MARK: - Error wording (kept identical to the desktop)

    private func describeTokenError(_ status: Int, _ body: String) -> String {
        if status == 400 || status == 401 {
            return "Spotify bu Client ID / Secret ikilisini kabul etmedi. Değerleri Settings sayfasından yeniden kopyalayın."
        }
        if status == 429 {
            return "Spotify çok fazla istek aldı (429). Biraz bekleyip tekrar deneyin."
        }
        let clipped = String(body.prefix(200))
        return "Spotify token hatası (\(status)). \(clipped)".trimmingCharacters(in: .whitespaces)
    }

    private func describeKeyError(_ status: Int, _ body: String) -> String {
        var reason = ""
        var apiMessage = ""
        if let error = TurkifySupport.parseObject(body)["error"] as? [String: Any] {
            apiMessage = error["message"] as? String ?? ""
            if let errors = error["errors"] as? [Any], let first = errors.first as? [String: Any] {
                reason = first["reason"] as? String ?? ""
            }
        }
        if reason == "accessNotConfigured" || apiMessage.contains("has not been used in project") {
            return "Anahtar geçerli ama bu projede YouTube Data API v3 açık değil. Google Cloud → APIs & Services → Library → YouTube Data API v3 → Enable adımını yapın."
        }
        if reason == "quotaExceeded" || reason == "dailyLimitExceeded" {
            return "Bu anahtarın günlük kotası dolmuş. Kota Pasifik saatiyle gece yarısı sıfırlanır."
        }
        if reason == "ipRefererBlocked" || reason == "forbidden" {
            return "Anahtara kısıtlama konmuş ve bu sunucudan çağrıyı kabul etmiyor. Google Cloud'da anahtarın Application restrictions ayarını None yapın."
        }
        if reason == "keyInvalid" || status == 400 {
            return "Anahtar geçersiz. Google Cloud → Credentials sayfasından yeniden kopyalayın."
        }
        let clipped = String(apiMessage.prefix(200))
        return "YouTube anahtarı reddedildi (\(status)). \(clipped)".trimmingCharacters(in: .whitespaces)
    }

    private func event(_ out: inout String, _ step: String, _ status: String, _ message: String?) -> String {
        var payload: [String: Any] = ["step": step, "status": status]
        if let message = message {
            payload["message"] = message
        }
        out += TurkifySupport.jsonString(payload) + "\n"
        return out
    }
}
