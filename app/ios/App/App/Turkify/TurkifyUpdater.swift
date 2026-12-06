import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import UIKit

/// Reads the iOS release manifest and opens the official release page.
///
/// There is deliberately no install path: iOS cannot install an unsigned IPA
/// from inside the app. The check compares the manifest's `versionCode` with
/// the running `CFBundleVersion`; a newer build is reported to the page, and
/// the user finishes the install through SideStore/AltStore or a signed IPA
/// from the official GitHub release.
final class TurkifyUpdater {

    static let manifestURL =
        "https://github.com/cany38/Turkify/releases/latest/download/ios.json"
    static let releasesURL = "https://github.com/cany38/Turkify/releases/latest"
    static let allowedReleasePrefix = "https://github.com/cany38/Turkify/releases/"

    private static let maxManifestBytes = 64 * 1024
    private static let requestTimeout: TimeInterval = 15
    private static let resourceTimeout: TimeInterval = 30

    struct Manifest {
        let versionCode: Int
        let versionName: String
        let url: String
        let notes: String
        let date: String?
    }

    enum UpdateError: LocalizedError {
        case invalidManifest(String)
        case openFailed

        var errorDescription: String? {
            switch self {
            case .invalidManifest(let reason): return reason
            case .openFailed: return "Sürüm sayfası açılamadı."
            }
        }
    }

    private init() {}

    static func currentVersion(_ bundle: Bundle = .main) -> String {
        let raw = bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "0" : trimmed
    }

    static func currentBuild(_ bundle: Bundle = .main) -> Int {
        let raw = bundle.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
        return Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
    }

    /// The same monotonic key Android's versionCode uses. Names are display
    /// text; a build is newer only when its number is strictly greater.
    static func isNewer(build remote: Int, than current: Int) -> Bool {
        remote > 0 && remote > current
    }

    static func status() throws -> [String: Any] {
        let manifest = try fetchManifest()
        let build = currentBuild()
        let available = isNewer(build: manifest.versionCode, than: build)
        var body: [String: Any] = [
            "current": currentVersion(),
            "currentVersionCode": build,
            "available": available,
            // iOS cannot install an IPA in-app. The card must not show an
            // install button or claim a completed install.
            "supported": false,
        ]
        if available {
            body["version"] = manifest.versionName
            body["versionCode"] = manifest.versionCode
            body["notes"] = manifest.notes
            body["url"] = manifest.url
            if let date = manifest.date { body["date"] = date }
        }
        return body
    }

    /// Opens the official release URL the page received from the validated
    /// manifest. The URL is checked again here so a bridge caller can never
    /// point Safari at another host. No manifest fetch is needed at this point:
    /// the user has already seen the check result.
    static func openRelease(_ requested: String?) throws -> [String: Any] {
        let trimmed = requested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let address = trimmed.isEmpty ? releasesURL : trimmed
        guard address.hasPrefix(allowedReleasePrefix), let url = URL(string: address) else {
            throw UpdateError.invalidManifest("Güncelleme adresi doğrulanamadı.")
        }
        let state = OpenState()
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { success in
                state.finish(success)
            }
        }
        if state.semaphore.wait(timeout: .now() + 10) == .timedOut {
            throw UpdateError.openFailed
        }
        guard state.opened else { throw UpdateError.openFailed }
        return ["ok": true, "opened": true, "url": url.absoluteString]
    }

    static func parseManifest(_ data: Data) throws -> Manifest {
        guard !data.isEmpty, data.count <= maxManifestBytes else {
            throw UpdateError.invalidManifest("Sürüm bilgisi okunamadı.")
        }
        let object: Any
        do {
            object = try JSONSerialization.jsonObject(with: data)
        } catch {
            throw UpdateError.invalidManifest("Sürüm bilgisi çözümlenemedi.")
        }
        guard let json = object as? [String: Any] else {
            throw UpdateError.invalidManifest("Sürüm bilgisi geçersiz.")
        }
        guard let versionCode = json["versionCode"] as? Int, versionCode > 0 else {
            throw UpdateError.invalidManifest("Geçersiz sürüm numarası.")
        }
        let versionName = (json["versionName"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !versionName.isEmpty else {
            throw UpdateError.invalidManifest("Geçersiz sürüm adı.")
        }
        let url = (json["url"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard url.hasPrefix(allowedReleasePrefix) else {
            throw UpdateError.invalidManifest("Güncelleme adresi doğrulanamadı.")
        }
        let notes = (json["notes"] as? String) ?? ""
        let date = (json["date"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return Manifest(
            versionCode: versionCode, versionName: versionName, url: url,
            notes: notes, date: (date?.isEmpty == false) ? date : nil)
    }

    private static func fetchManifest() throws -> Manifest {
        guard let url = URL(string: manifestURL) else {
            throw UpdateError.invalidManifest("Güncelleme adresi geçersiz.")
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = requestTimeout
        configuration.timeoutIntervalForResource = resourceTimeout
        let session = URLSession(
            configuration: configuration,
            delegate: UpdateRedirectGuard(),
            delegateQueue: nil)
        var request = URLRequest(url: url)
        request.timeoutInterval = requestTimeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        let state = ManifestFetchState()
        let task = session.dataTask(with: request) { data, response, error in
            state.lock.lock()
            state.data = data
            state.response = response
            state.error = error
            state.lock.unlock()
            state.semaphore.signal()
        }
        task.resume()
        if state.semaphore.wait(timeout: .now() + resourceTimeout) == .timedOut {
            task.cancel()
            session.invalidateAndCancel()
            throw UpdateError.invalidManifest("Sürüm bilgisi zaman aşımına uğradı.")
        }
        session.finishTasksAndInvalidate()

        state.lock.lock()
        defer { state.lock.unlock() }
        if let error = state.error {
            throw UpdateError.invalidManifest(
                "Sürüm bilgisi alınamadı: \(error.localizedDescription)")
        }
        guard let http = state.response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            throw UpdateError.invalidManifest("Sürüm bilgisi alınamadı.")
        }
        guard http.expectedContentLength <= Int64(maxManifestBytes) else {
            throw UpdateError.invalidManifest("Sürüm bilgisi çok büyük.")
        }
        guard let data = state.data else {
            throw UpdateError.invalidManifest("Sürüm bilgisi boş.")
        }
        return try parseManifest(data)
    }
}

private final class ManifestFetchState {
    let lock = NSLock()
    let semaphore = DispatchSemaphore(value: 0)
    var data: Data?
    var response: URLResponse?
    var error: Error?
}

private final class OpenState {
    let semaphore = DispatchSemaphore(value: 0)
    private let lock = NSLock()
    private var value = false

    func finish(_ opened: Bool) {
        lock.lock()
        value = opened
        lock.unlock()
        semaphore.signal()
    }

    var opened: Bool {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

/// Manifest redirects must stay on HTTPS; the release feed never needs the
/// LAN cleartext exception the cover downloader has.
private final class UpdateRedirectGuard: NSObject, URLSessionTaskDelegate {

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        guard let url = request.url, url.scheme?.lowercased() == "https" else {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }
}