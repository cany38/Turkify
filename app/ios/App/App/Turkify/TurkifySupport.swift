import Foundation

/// Small shared pieces every native module leans on: JSON round-trips,
/// file-name gates and the cleartext policy. Ports of the static helpers in
/// the Android `BridgeRequestValidator` and `TurkifyTransfer`.
enum TurkifySupport {

    // MARK: - JSON

    static func parseObject(_ text: String?) -> [String: Any] {
        guard let text = text, let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data),
              let dict = object as? [String: Any] else {
            return [:]
        }
        return dict
    }

    static func parseArray(_ text: String?) -> [[String: Any]] {
        guard let text = text, let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data),
              let array = object as? [Any] else {
            return []
        }
        return array.compactMap { $0 as? [String: Any] }
    }

    static func jsonString(_ object: Any) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object) else {
            return "{}"
        }
        return String(data: data, encoding: .utf8) ?? "{}"
    }

    static func jsonError(_ message: String) -> [String: Any] {
        return ["error": message]
    }

    /// Order-independent equality for decoded JSON trees; org.json's toString
    /// compare on Android leaned on stable insertion order, JSONSerialization
    /// does not, so the transfer's unchanged-record check compares deeply.
    static func jsonDeepEqual(_ a: Any, _ b: Any) -> Bool {
        switch (a, b) {
        case let (lhs as [String: Any], rhs as [String: Any]):
            guard lhs.count == rhs.count else { return false }
            for (key, value) in lhs {
                guard let other = rhs[key], jsonDeepEqual(value, other) else { return false }
            }
            return true
        case let (lhs as [Any], rhs as [Any]):
            guard lhs.count == rhs.count else { return false }
            return zip(lhs, rhs).allSatisfy { jsonDeepEqual($0, $1) }
        case let (lhs as NSNumber, rhs as NSNumber):
            return lhs == rhs
        case let (lhs as String, rhs as String):
            return lhs == rhs
        case (is NSNull, is NSNull):
            return true
        default:
            return false
        }
    }

    // MARK: - File names

    /// Lowercase extension of a file name, without the dot. "" when absent.
    static func pathExtension(_ name: String) -> String {
        let lowered = name.lowercased()
        guard let dot = lowered.lastIndex(of: "."), dot != lowered.startIndex else { return "" }
        return String(lowered[lowered.index(after: dot)...])
    }

    static let audioExtensions: Set<String> = [
        ".m4a", ".opus", ".mp3", ".mp2", ".ogg", ".oga", ".spx", ".webm", ".wav", ".flac", ".aac",
        ".wma", ".aiff", ".aif", ".alac", ".amr", ".awb", ".mka", ".caf", ".ac3", ".dts", ".wv",
        ".ape", ".mpc", ".3ga",
        ".mp4", ".m4v", ".mkv", ".mov", ".3gp", ".3g2", ".ogv", ".avi", ".wmv", ".flv", ".f4v",
        ".ts", ".mts", ".m2ts", ".mpg", ".mpeg", ".m2v", ".vob", ".divx",
    ]
    static let videoByExtensionSet: Set<String> = [
        ".mp4", ".m4v", ".mkv", ".mov", ".3gp", ".3g2", ".ogv", ".avi", ".wmv", ".flv", ".f4v",
        ".ts", ".mts", ".m2ts", ".mpg", ".mpeg", ".m2v", ".vob", ".divx",
    ]
    static let imageExtensions: Set<String> = [".jpg", ".jpeg", ".png", ".webp"]

    private static let audioFileNameRegex = try? NSRegularExpression(
        pattern: "^[a-z0-9][a-z0-9._-]{0,126}\\.(m4a|opus|mp3|mp2|ogg|oga|spx|webm|wav|flac|aac|wma|aiff|aif|alac|amr|awb|mka|caf|ac3|dts|wv|ape|mpc|3ga|mp4|m4v|mkv|mov|3gp|3g2|ogv|avi|wmv|flv|f4v|ts|mts|m2ts|mpg|mpeg|m2v|vob|divx)$")
    private static let tokenRegex = try? NSRegularExpression(pattern: "^[A-Za-z0-9_-]{16,256}$")
    private static let idRegex = try? NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,64}$")

    static func matches(_ regex: NSRegularExpression?, _ value: String) -> Bool {
        guard let regex = regex else { return false }
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        return regex.firstMatch(in: value, range: range) != nil
    }

    /// Lowercased extension (with dot) the transfer treats as audio.
    static func isAudioExtension(_ ext: String?) -> Bool {
        guard let ext = ext else { return false }
        return audioExtensions.contains(ext.lowercased())
    }

    /// The phone's own downloader wrote tidy lowercase names; kept for parity.
    static func safeAudioFileName(_ value: String?) -> String? {
        guard let value = value,
              !value.contains(".."), !value.contains("/"), !value.contains("\\") else {
            return nil
        }
        let normalized = value.lowercased()
        return matches(audioFileNameRegex, normalized) ? normalized : nil
    }

    /// Names that arrive from a paired device keep whatever the desktop's
    /// downloader wrote. The gate is traversal and dotfiles, not prettiness.
    static func safePulledAudioFileName(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty, trimmed.count <= 255,
              !trimmed.hasPrefix("."),
              !trimmed.contains("/"), !trimmed.contains("\\"), !trimmed.contains("\0") else {
            return nil
        }
        guard let dot = trimmed.lastIndex(of: "."), dot != trimmed.startIndex else { return nil }
        let ext = String(trimmed[dot...]).lowercased()
        return audioExtensions.contains(ext) ? trimmed : nil
    }

    /// Plain image file name only: covers land in Musics next to the audio.
    static func safeImageName(_ input: String?) -> String? {
        guard let trimmed = input?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty, trimmed.count <= 255,
              !trimmed.hasPrefix("."),
              !trimmed.contains("/"), !trimmed.contains("\\") else {
            return nil
        }
        guard let dot = trimmed.lastIndex(of: "."), dot != trimmed.startIndex else { return nil }
        let ext = String(trimmed[dot...]).lowercased()
        return imageExtensions.contains(ext) ? trimmed : nil
    }

    static func validId(_ input: String?) -> Bool {
        guard let input = input, !input.isEmpty, input.count <= 64 else { return false }
        return matches(idRegex, input)
    }

    /// Route gate for bridge requests: relative /api/ paths only, no traversal.
    static func routeFor(_ value: String?) -> String? {
        guard let value = value, !value.isEmpty, value.hasPrefix("/api/") else { return nil }
        guard let url = URL(string: value),
              url.host == nil, url.fragment == nil, !url.absoluteString.hasPrefix("http") else {
            return nil
        }
        let path = url.path
        guard path.hasPrefix("/api/") else { return nil }
        for segment in path.split(separator: "/") {
            if segment == "." || segment == ".." { return nil }
        }
        return path
    }

    // MARK: - Cleartext policy

    /**
     * Cleartext http is only ever allowed to addresses that stay inside a
     * trusted network: loopback, the RFC1918 private ranges and Tailscale's
     * CGNAT block (100.64.0.0/10, whose traffic WireGuard encrypts anyway).
     * Public hosts must use https. Hostnames are refused over http on
     * purpose - a name could resolve to anything, on any network.
     */
    static func isTrustworthyCleartextHost(_ host: String?) -> Bool {
        guard var literal = host, !literal.isEmpty else { return false }
        if literal.hasPrefix("[") && literal.hasSuffix("]") {
            literal = String(literal.dropFirst().dropLast())
        }
        if literal == "::1" || literal.lowercased() == "localhost" { return true }
        let parts = literal.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return false }
        var octets: [Int] = []
        for part in parts {
            guard let value = Int(part), value >= 0, value <= 255 else { return false }
            octets.append(value)
        }
        if octets[0] == 127 { return true }
        if octets[0] == 10 { return true }
        if octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31 { return true }
        if octets[0] == 192 && octets[1] == 168 { return true }
        if octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127 { return true }
        return false
    }
}

import MediaPlayer
import AVFoundation
import UIKit

/// Bridge helpers shared by the plugin router and the scheme handler.
enum TurkifyRuntime {

    /// Finds the pairing token stored for an origin (host + optional port).
    static func pairingToken(for url: URL) -> String? {
        return TurkifyDeviceStore.shared.tokenForOrigin(url)
    }

    /// Resolves a cover file name from the web payload to an existing image
    /// inside the music folder; anything else keeps the default artwork.
    static func coverURL(for coverFile: String?) -> URL? {
        guard let safe = TurkifySupport.safeImageName(coverFile),
              let url = TurkifyStorage.shared.safeChild(safe),
              FileManager.default.fileExists(atPath: url.path),
              let size = try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int,
              size > 0, size <= 5 * 1024 * 1024 else {
            return nil
        }
        return url
    }
}

/// The extra time iOS grants a running job once the app leaves the screen.
/// Roughly half a minute; a download still going after that waits for the app
/// to come back unless music keeps the app awake.
final class TurkifyBackgroundGrace {
    private let lock = NSLock()
    private var task = UIBackgroundTaskIdentifier.invalid

    init(name: String) {
        task = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            self?.end()
        }
    }

    func end() {
        lock.lock()
        let current = task
        task = .invalid
        lock.unlock()
        if current != .invalid {
            UIApplication.shared.endBackgroundTask(current)
        }
    }
}

/// Joins the picture and sound a video download arrives as, without re-encoding.
enum TurkifyVideoMerger {

    /// Blocks until the join ends: nil when it worked, otherwise the reason.
    static func merge(video: URL, audio: URL, output: URL) -> String? {
        let options: [String: Any] = [AVURLAssetPreferPreciseDurationAndTimingKey: true]
        let videoAsset = AVURLAsset(url: video, options: options)
        let audioAsset = AVURLAsset(url: audio, options: options)
        guard let picture = videoAsset.tracks(withMediaType: .video).first else {
            return "Görüntü izi okunamadı."
        }
        guard let sound = audioAsset.tracks(withMediaType: .audio).first else {
            return "Ses izi okunamadı."
        }

        let composition = AVMutableComposition()
        guard let pictureOut = composition.addMutableTrack(
                withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid),
              let soundOut = composition.addMutableTrack(
                withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            return "İzler hazırlanamadı."
        }
        do {
            try pictureOut.insertTimeRange(picture.timeRange, of: picture, at: .zero)
            try soundOut.insertTimeRange(sound.timeRange, of: sound, at: .zero)
        } catch {
            return error.localizedDescription
        }
        pictureOut.preferredTransform = picture.preferredTransform

        guard let export = AVAssetExportSession(
                asset: composition, presetName: AVAssetExportPresetPassthrough) else {
            return "Bu dosyalar birleştirilemiyor."
        }
        try? FileManager.default.removeItem(at: output)
        export.outputURL = output
        export.outputFileType = .mp4
        let finished = DispatchSemaphore(value: 0)
        export.exportAsynchronously { finished.signal() }
        finished.wait()

        guard export.status == .completed else {
            try? FileManager.default.removeItem(at: output)
            return export.error?.localizedDescription ?? "Birleştirme tamamlanamadı."
        }
        return nil
    }
}
