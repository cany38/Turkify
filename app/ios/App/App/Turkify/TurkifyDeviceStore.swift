import Foundation

/// The known Turkify devices, persisted app-privately as the same
/// `.turkify-devices.json` the desktop keeps. One entry per origin, at most
/// twelve; tokens are validated and never sent back to the page - the API
/// reports `hasToken` instead. A save without a token for a URL the store
/// already knows keeps the stored token, so a remove or re-order cannot
/// silently forget how to reach a device.
final class TurkifyDeviceStore {

    static let shared = TurkifyDeviceStore()

    static let maxDevices = 12
    static let maxNameLength = 40
    static let maxUrlLength = 255
    static let storeFileName = ".turkify-devices.json"

    struct Device {
        let id: String
        let name: String
        let url: String
        let token: String?

        func hasToken() -> Bool { return token != nil }
    }

    private let lock = NSLock()
    private var storeURL: URL

    init() {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        storeURL = documents.appendingPathComponent(TurkifyDeviceStore.storeFileName)
    }

    /// Removes the pairing/token file; the app starts as an unpaired device.
    func clear() throws {
        lock.lock()
        defer { lock.unlock() }
        if FileManager.default.fileExists(atPath: storeURL.path) {
            try FileManager.default.removeItem(at: storeURL)
        }
    }

    // MARK: - Reading

    func read() -> [Device] {
        lock.lock()
        defer { lock.unlock() }
        return readLocked()
    }

    func readMainUrl() -> String {
        lock.lock()
        defer { lock.unlock() }
        let parsed = readJSONLocked()
        let mainUrl = TurkifyDeviceStore.normalizeDeviceUrl(parsed["mainUrl"] as? String) ?? ""
        if readLocked().contains(where: { $0.url == mainUrl }) {
            return mainUrl
        }
        return ""
    }

    /// The pairing token for an origin, used by the stream handler and the
    /// transfer engine; nil when the device was never paired.
    func tokenForOrigin(_ url: URL) -> String? {
        let origin = TurkifyDeviceStore.origin(host: url.host, port: url.port, scheme: url.scheme)
        lock.lock()
        defer { lock.unlock() }
        return readLocked().first(where: { $0.url == origin })?.token
    }

    // MARK: - Writing

    @discardableResult
    func write(_ requestBody: String?) throws -> [Device] {
        let body = TurkifySupport.parseObject(requestBody)
        let incoming = sanitizeList(body["devices"] as? [Any] ?? [])

        lock.lock()
        defer { lock.unlock() }
        var existingTokens: [String: String] = [:]
        for existing in readLocked() {
            if let token = existing.token {
                existingTokens[existing.url] = token
            }
        }

        var array: [[String: Any]] = []
        for device in incoming {
            var entry: [String: Any] = [
                "id": device.id,
                "name": device.name,
                "url": device.url,
            ]
            // A fresh token wins; otherwise hold on to the one already here.
            if let token = device.token ?? existingTokens[device.url] {
                entry["token"] = token
            }
            array.append(entry)
        }

        var mainUrl = TurkifyDeviceStore.normalizeDeviceUrl(body["mainUrl"] as? String) ?? ""
        if !incoming.contains(where: { $0.url == mainUrl }) {
            mainUrl = ""
        }

        let payload: [String: Any] = ["devices": array, "mainUrl": mainUrl]
        let data = TurkifySupport.jsonString(payload).data(using: .utf8) ?? Data()
        try TurkifyStorage.shared.writeAtomically(storeURL, data: data)
        return incoming
    }

    // MARK: - Sanitizing

    private func sanitizeList(_ input: [Any]) -> [Device] {
        var out: [Device] = []
        var seen = Set<String>()
        for item in input {
            guard out.count < TurkifyDeviceStore.maxDevices,
                  let record = item as? [String: Any] else { continue }
            guard let url = TurkifyDeviceStore.normalizeDeviceUrl(record["url"] as? String),
                  !seen.contains(url) else { continue }
            seen.insert(url)

            let providedId = record["id"] as? String ?? ""
            var id = idMatches(providedId)
                ? providedId
                : url.replacingOccurrences(of: "[^A-Za-z0-9]", with: "-", options: .regularExpression)
            if id.count > 64 {
                id = String(id.prefix(64))
            }

            var token = (record["token"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !tokenMatches(token) {
                token = ""
            }

            let name = sanitizeName(record["name"] as? String ?? "", url)
            out.append(Device(id: id, name: name, url: url, token: token.isEmpty ? nil : token))
        }
        return out
    }

    private func tokenMatches(_ token: String) -> Bool {
        return token.range(of: "^[A-Za-z0-9_-]{16,256}$", options: .regularExpression) != nil
    }

    private func idMatches(_ id: String) -> Bool {
        return id.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil
    }

    private func sanitizeName(_ input: String, _ url: String) -> String {
        let collapsed = input.replacingOccurrences(
            of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var name = collapsed.isEmpty ? url.replacingOccurrences(of: "^https?://", with: "", options: .regularExpression) : collapsed
        if name.count > TurkifyDeviceStore.maxNameLength {
            name = String(name.prefix(TurkifyDeviceStore.maxNameLength))
        }
        return name
    }

    /// Accepts what a person would actually type; only plain http/https
    /// origins survive, so a `file:` or `javascript:` entry can never land.
    static func normalizeDeviceUrl(_ input: String?) -> String? {
        guard let trimmed = input?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty, trimmed.count <= maxUrlLength else {
            return nil
        }
        var withScheme = trimmed
        if withScheme.range(of: "^https?://", options: [.regularExpression, .caseInsensitive]) == nil {
            withScheme = "http://" + withScheme
        }
        guard let url = URL(string: withScheme),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host, !host.isEmpty else {
            return nil
        }
        return origin(host: host, port: url.port, scheme: scheme)
    }

    private static func origin(host: String?, port: Int?, scheme: String?) -> String {
        let schemeLower = (scheme ?? "http").lowercased()
        let hostLower = (host ?? "").lowercased()
        let defaultPort = schemeLower == "https" ? 443 : 80
        if let port = port, port != defaultPort {
            return "\(schemeLower)://\(hostLower):\(port)"
        }
        return "\(schemeLower)://\(hostLower)"
    }

    // MARK: - File

    private func readLocked() -> [Device] {
        return sanitizeList(readJSONLocked()["devices"] as? [Any] ?? [])
    }

    private func readJSONLocked() -> [String: Any] {
        guard FileManager.default.fileExists(atPath: storeURL.path),
              let data = try? Data(contentsOf: storeURL),
              let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return parsed
    }
}
