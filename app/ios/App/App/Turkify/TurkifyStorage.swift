import Foundation

/// Swift twin of Android's `TurkifyStorage`: one `Musics` folder owning the
/// audio files, the per-file metadata map, the library state and the settings
/// bundle a transfer pulled from the main device. Every mutating call is
/// serialized through one lock; every write is atomic.
final class TurkifyStorage {

    static let shared = TurkifyStorage()

    static let libraryFileName = ".turkify-library.json"
    static let metaFileName = ".turkify-meta.json"
    static let durationFileName = ".turkify-durations.json"
    static let sharedSettingsFileName = ".turkify-shared-settings.json"
    static let stagedSettingsFileName = ".turkify-staged-settings.json"
    static let maxLibraryBytes = 60 * 1024 * 1024

    // BUG #024: Dynamically resolve DocumentDirectory on every access because
    // iOS sandbox container UUID changes on app updates/reinstalls.
    var musicDirectory: URL {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = documents.appendingPathComponent("Musics", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            Self.excludeFromBackup(dir)
        }
        return dir
    }

    private let lock = NSLock()

    // BUG #150: Mark files as excluded from iCloud backup (NSURLIsExcludedFromBackupKey)
    static func excludeFromBackup(_ url: URL) {
        var mutableUrl = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableUrl.setResourceValues(values)
    }

    init() {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let dir = documents.appendingPathComponent("Musics", isDirectory: true)
        if !FileManager.default.fileExists(atPath: dir.path) {
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }
        Self.excludeFromBackup(dir)
    }

    // MARK: - Library state

    /// GET /api/library body: `{"state": <json or null>}`.
    func readLibraryResponse() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        var response: [String: Any] = ["state": NSNull()]
        if let url = libraryURL(),
           let data = try? Data(contentsOf: url),
           let parsed = try? JSONSerialization.jsonObject(with: data) {
            response["state"] = parsed
        }
        return response
    }

    /// PUT /api/library: body is `{"state": {...}}`; the bare state is stored.
    func writeLibrary(_ requestBody: String?) throws -> [String: Any] {
        guard let requestBody = requestBody,
              requestBody.utf8.count <= TurkifyStorage.maxLibraryBytes else {
            throw TurkifyError.invalidBody
        }
        let state = TurkifySupport.parseObject(requestBody)["state"]
        guard let state = state as? [String: Any] else {
            throw TurkifyError.invalidBody
        }
        lock.lock()
        defer { lock.unlock() }
        try writeAtomically(libraryURL(), data: TurkifySupport.jsonString(state).data(using: .utf8) ?? Data())
        return ["state": state]
    }

    /// The stored library state (likes, playlists), or nil when there is none.
    func libraryStateOrNull() -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        return libraryStateLocked()
    }

    /// Deletes only what this app owns: the contents of Documents/Musics.
    /// The folder itself stays, and nothing outside the app sandbox is touched.
    func clearAppManagedData() throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        let fileManager = FileManager.default
        let directory = musicDirectory
        let entries = (try? fileManager.contentsOfDirectory(
            at: directory, includingPropertiesForKeys: nil)) ?? []
        var deleted = 0
        for entry in entries {
            try fileManager.removeItem(at: entry)
            deleted += 1
        }
        return ["ok": true, "deleted": deleted]
    }

    /// Read-modify-write of the library file under a single lock, so a page's
    /// save racing the transfer's closing merge cannot slip between the read
    /// and the write and be silently dropped.
    func updateLibraryAtomically(_ build: ([String: Any]?) -> [String: Any]) throws {
        lock.lock()
        defer { lock.unlock() }
        let local = libraryStateLocked()
        let merged = build(local)
        try writeAtomically(libraryURL(), data: TurkifySupport.jsonString(merged).data(using: .utf8) ?? Data())
    }

    private func libraryStateLocked() -> [String: Any]? {
        guard let url = libraryURL(),
              let data = try? Data(contentsOf: url),
              let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        // writeLibrary() stores the bare state object, while callers send it
        // wrapped as {"state": ...}. Accept both shapes.
        if let nested = parsed["state"] as? [String: Any] { return nested }
        if parsed["likedIds"] != nil || parsed["playlists"] != nil || parsed["removedTrackIds"] != nil {
            return parsed
        }
        return nil
    }

    private func libraryURL() -> URL? {
        return safeChild(TurkifyStorage.libraryFileName)
    }

    // MARK: - Track listing

    /// GET /api/media/list body: one record per audio file, the exact shape
    /// `use-disk-library.ts` maps into playable tracks.
    func listTracks() -> [[String: Any]] {
        lock.lock()
        defer { lock.unlock() }
        let metadata = readJSONLocked(metaURL())
        let cachedDurations = readJSONLocked(durationURL())
        var nextDurations: [String: Any] = [:]
        var durationsChanged = false

        var result: [[String: Any]] = []
        let entries = (try? FileManager.default.contentsOfDirectory(
            at: musicDirectory, includingPropertiesForKeys: [.fileSizeKey, .contentModificationDateKey])) ?? []
        for entry in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: entry.path, isDirectory: &isDirectory),
                  !isDirectory.boolValue,
                  !entry.lastPathComponent.hasPrefix("."),
                  let dot = entry.lastPathComponent.lastIndex(of: "."),
                  TurkifySupport.isAudioExtension(String(entry.lastPathComponent[dot...])) else {
                continue
            }
            let fileName = entry.lastPathComponent
            let stem = String(fileName[..<dot])
            let meta = metadata[fileName] as? [String: Any]
            let size = (try? entry.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
            let modified = ((try? entry.resourceValues(forKeys: [.contentModificationDateKey]))?
                .contentModificationDate?.timeIntervalSince1970 ?? 0) * 1000

            var item: [String: Any] = [
                "duration": 0,
                "fileName": fileName,
                "title": (meta?["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? stem,
                "artist": meta?["artist"] as? String ?? "",
                "album": meta?["album"] as? String ?? "",
                "size": size,
                "modifiedAt": Int(modified),
                "nativePath": entry.path,
            ]
            var duration = (meta?["duration"] as? NSNumber)?.doubleValue ?? 0
            if duration <= 0 {
                let known = cachedDurations[fileName] as? [String: Any]
                let knownSize = (known?["size"] as? NSNumber)?.int64Value
                let knownModified = (known?["modifiedAt"] as? NSNumber)?.int64Value
                let knownDuration = (known?["duration"] as? NSNumber)?.doubleValue ?? 0
                if knownSize == Int64(size), knownModified == Int64(modified), knownDuration > 0 {
                    duration = knownDuration
                    if let known = known { nextDurations[fileName] = known }
                } else {
                    duration = TurkifyDurationProbe.seconds(for: entry)
                    if duration > 0 {
                        nextDurations[fileName] = ["size": size, "modifiedAt": Int(modified), "duration": duration]
                        durationsChanged = true
                    }
                }
            }
            item["duration"] = duration
            if let meta = meta {
                for key in ["origin", "externalId", "libraryId"] {
                    if let value = meta[key] as? String, !value.isEmpty {
                        item[key] = value
                    }
                }
                if let height = meta["videoHeight"] as? NSNumber, height.intValue > 0 {
                    item["videoHeight"] = height.intValue
                    item["podcast"] = true
                }
                if meta["podcast"] as? Bool == true {
                    item["podcast"] = true
                }
                if let previous = meta["previousFileNames"] as? [Any], !previous.isEmpty {
                    item["previousFileNames"] = previous
                }
                let previousIds = (meta["previousLibraryIds"] as? [Any] ?? [])
                    .compactMap { $0 as? String }
                    .filter { TurkifySupport.validId($0) }
                if !previousIds.isEmpty {
                    item["previousLibraryIds"] = previousIds
                }
                if let coverFile = meta["coverFile"] as? String, !coverFile.isEmpty,
                   let cover = safeChildLocked(coverFile),
                   FileManager.default.fileExists(atPath: cover.path) {
                    item["coverFile"] = coverFile
                    item["coverNativePath"] = cover.path
                }
            }
            let ext = ".\((fileName as NSString).pathExtension.lowercased())"
            let entryMeta = metadata[fileName] as? [String: Any]
            let metaVideo = entryMeta?["video"] as? Bool == true
            let metaVideoHeight = (entryMeta?["videoHeight"] as? NSNumber)?.intValue ?? 0
            if TurkifySupport.videoByExtensionSet.contains(ext) || metaVideo || metaVideoHeight > 0 {
                item["video"] = true
            }
            result.append(item)
        }
        if durationsChanged || nextDurations.count != cachedDurations.count {
            if let data = TurkifySupport.jsonString(nextDurations).data(using: .utf8) {
                try? writeAtomically(durationURL(), data: data)
            }
        }
        return result
    }

    /// The whole per-file metadata map, for read-modify passes like transfer.
    func metaSnapshot() -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        return readJSONLocked(metaURL())
    }

    /// Writes one metadata entry for a pulled track; the record arrives fully formed.
    func writeMetaEntry(_ fileName: String, _ meta: [String: Any]) throws {
        guard TurkifySupport.safePulledAudioFileName(fileName) != nil else {
            throw TurkifyError.invalidName
        }
        lock.lock()
        defer { lock.unlock() }
        var metadata = try readMetaForWriteLocked()
        var entry = meta
        entry["updatedAt"] = Int64(Date().timeIntervalSince1970 * 1000)
        metadata[fileName] = entry
        try writeAtomically(metaURL(), data: TurkifySupport.jsonString(metadata).data(using: .utf8) ?? Data())
    }

    func saveTrackMetadata(_ fileName: String, _ payload: [String: Any], _ coverFile: String?, _ libraryId: String) throws {
        guard TurkifySupport.safeAudioFileName(fileName) != nil else {
            throw TurkifyError.invalidName
        }
        lock.lock()
        defer { lock.unlock() }
        var metadata = try readMetaForWriteLocked()
        var entry: [String: Any] = [
            "title": payload["title"] as? String ?? fileName,
            "artist": payload["artist"] as? String ?? "Downloaded",
            "album": payload["album"] as? String ?? "Downloads",
            "duration": payload["duration"] as? NSNumber ?? 0,
            "libraryId": libraryId,
            "updatedAt": Int64(Date().timeIntervalSince1970 * 1000),
        ]
        let source = payload["source"] as? String ?? ""
        if source == "spotify" || source == "youtube" {
            entry["origin"] = source
        }
        let externalId = source == "youtube"
            ? "youtube-\(payload["videoId"] as? String ?? "")"
            : "spotify-\(payload["spotifyId"] as? String ?? "")"
        if !externalId.hasSuffix("-") {
            entry["externalId"] = externalId
        }
        if let coverFile = coverFile {
            entry["coverFile"] = coverFile
        }
        if payload["podcast"] as? Bool == true {
            entry["podcast"] = true
        }
        if payload["mode"] as? String == "video" {
            let height = Int(payload["quality"] as? String ?? "") ?? 0
            if height > 0 { entry["videoHeight"] = height }
        }
        metadata[fileName] = entry
        try writeAtomically(metaURL(), data: TurkifySupport.jsonString(metadata).data(using: .utf8) ?? Data())
    }

    /// Flags an uploaded media track (such as a .webm video) as carrying video.
    func markUploadedVideo(fileName: String) throws {
        lock.lock()
        defer { lock.unlock() }
        var metadata = (try? readMetaForWriteLocked()) ?? [:]
        var entry = metadata[fileName] as? [String: Any] ?? [:]
        if entry["title"] == nil {
            let stem = (fileName as NSString).deletingPathExtension
            entry["title"] = stem.isEmpty ? fileName : stem
        }
        entry["video"] = true
        entry["updatedAt"] = Int(Date().timeIntervalSince1970 * 1000)
        metadata[fileName] = entry
        try writeAtomically(metaURL(), data: TurkifySupport.jsonString(metadata).data(using: .utf8) ?? Data())
    }

    /// Points an existing record at a replacement file (codec migration): the
    /// new name gains the old record (plus the old name in
    /// `previousFileNames`, so likes and lists survive the rename) and the old
    /// key disappears, atomically.
    func replaceTrackMeta(_ oldFileName: String, _ newFileName: String, _ libraryId: String) throws {
        guard TurkifySupport.safePulledAudioFileName(oldFileName) != nil,
              TurkifySupport.safePulledAudioFileName(newFileName) != nil else {
            throw TurkifyError.invalidName
        }
        lock.lock()
        defer { lock.unlock() }
        var metadata = try readMetaForWriteLocked()
        guard let oldEntry = metadata[oldFileName] as? [String: Any],
              (oldEntry["libraryId"] as? String ?? "") == libraryId else {
            throw TurkifyError.notFound
        }
        var updated = oldEntry
        var previous = (updated["previousFileNames"] as? [Any] ?? []).compactMap { $0 as? String }
        if !previous.contains(oldFileName) { previous.append(oldFileName) }
        updated["previousFileNames"] = previous
        updated["updatedAt"] = Int64(Date().timeIntervalSince1970 * 1000)
        metadata[newFileName] = updated
        metadata.removeValue(forKey: oldFileName)
        try writeAtomically(metaURL(), data: TurkifySupport.jsonString(metadata).data(using: .utf8) ?? Data())
    }

    /// Drops a track: audio file, its cover and the metadata entry, together.
    func deleteTrack(_ fileName: String) throws -> Bool {
        guard let safeName = TurkifySupport.safePulledAudioFileName(fileName),
              let audio = safeChild(safeName),
              FileManager.default.fileExists(atPath: audio.path) else {
            return false
        }
        lock.lock()
        defer { lock.unlock() }
        guard var metadata = try? readMetaForWriteLocked() else {
            // The song still goes; the unreadable record file is left as it is.
            try FileManager.default.removeItem(at: audio)
            return true
        }
        let entry = metadata[safeName] as? [String: Any]
        try FileManager.default.removeItem(at: audio)
        // A transfer can hand two songs the same picture; it goes with the last one.
        if let entry = entry, let coverFile = entry["coverFile"] as? String,
           !metadata.contains(where: { element in
               guard element.key != safeName,
                     let other = element.value as? [String: Any],
                     let otherCover = other["coverFile"] as? String else { return false }
               return otherCover.caseInsensitiveCompare(coverFile) == .orderedSame
           }),
           let cover = safeChildLocked(coverFile),
           FileManager.default.fileExists(atPath: cover.path) {
            try? FileManager.default.removeItem(at: cover)
        }
        metadata.removeValue(forKey: safeName)
        try writeAtomically(metaURL(), data: TurkifySupport.jsonString(metadata).data(using: .utf8) ?? Data())
        return true
    }

    // MARK: - Shared settings

    /// Settings bundle pulled from the main device (keys, format, eq); nil when never pulled.
    func readSharedSettings() -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        return readJSONLocked(sharedSettingsURL())
    }

    func writeSharedSettings(_ bundle: [String: Any]) throws {
        lock.lock()
        defer { lock.unlock() }
        try writeAtomically(
            sharedSettingsURL(),
            data: TurkifySupport.jsonString(bundle).data(using: .utf8) ?? Data())
    }

    /// This phone's own snapshot, waiting to be handed to another device.
    ///
    /// Kept apart from the pulled bundle on purpose: writing the phone's own
    /// offer over what a transfer brought it would erase the keys it just
    /// adopted, which is exactly the bug the two slots exist to prevent.
    func readStagedSettings() -> [String: Any]? {
        lock.lock()
        defer { lock.unlock() }
        return readJSONLocked(stagedSettingsURL())
    }

    func writeStagedSettings(_ bundle: [String: Any]) throws {
        lock.lock()
        defer { lock.unlock() }
        try writeAtomically(
            stagedSettingsURL(),
            data: TurkifySupport.jsonString(bundle).data(using: .utf8) ?? Data())
    }

    private func sharedSettingsURL() -> URL? {
        return safeChild(TurkifyStorage.sharedSettingsFileName)
    }

    private func stagedSettingsURL() -> URL? {
        return safeChild(TurkifyStorage.stagedSettingsFileName)
    }

    private func metaURL() -> URL? {
        return safeChild(TurkifyStorage.metaFileName)
    }

    private func durationURL() -> URL? {
        return safeChild(TurkifyStorage.durationFileName)
    }

    // MARK: - Path safety

    /// Jails a plain file name inside the music directory; ".." inside a
    /// display name is harmless, the containment check is what matters.
    func safeChild(_ fileName: String?) -> URL? {
        guard let fileName = fileName, !fileName.isEmpty,
              !fileName.contains("/"), !fileName.contains("\\") else {
            return nil
        }
        lock.lock()
        defer { lock.unlock() }
        return safeChildLocked(fileName)
    }

    private func safeChildLocked(_ fileName: String) -> URL? {
        let candidate = musicDirectory.appendingPathComponent(fileName)
        let standardized = candidate.standardizedFileURL.path
        let jail = musicDirectory.standardizedFileURL.path
        return standardized.hasPrefix(jail + "/") ? candidate : nil
    }

    // MARK: - Atomic writes

    func writeAtomically(_ target: URL?, data: Data) throws {
        guard let target = target else { throw TurkifyError.invalidName }
        let temporary = target.deletingLastPathComponent()
            .appendingPathComponent(target.lastPathComponent + "." + UUID().uuidString + ".tmp")
        try data.write(to: temporary, options: .atomic)
        Self.excludeFromBackup(temporary)
        do {
            if FileManager.default.fileExists(atPath: target.path) {
                _ = try FileManager.default.replaceItemAt(target, withItemAt: temporary)
            } else {
                try FileManager.default.moveItem(at: temporary, to: target)
            }
            Self.excludeFromBackup(target)
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }

    private func readJSONLocked(_ url: URL?) -> [String: Any] {
        guard let url = url,
              FileManager.default.fileExists(atPath: url.path),
              let data = try? Data(contentsOf: url),
              let parsed = try? JSONSerialization.jsonObject(with: TurkifyStorage.withoutBom(data)) as? [String: Any] else {
            return [:]
        }
        return parsed
    }

    /// The metadata map for a read-modify-write pass. A file that is there but
    /// will not parse is refused rather than read as empty: writing an empty
    /// map plus one entry back wiped every other title, cover and library id.
    private func readMetaForWriteLocked() throws -> [String: Any] {
        guard let url = metaURL(), FileManager.default.fileExists(atPath: url.path) else { return [:] }
        let data = TurkifyStorage.withoutBom(try Data(contentsOf: url))
        if data.allSatisfy({ $0 == 0x20 || $0 == 0x0A || $0 == 0x0D || $0 == 0x09 }) { return [:] }
        guard let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw TurkifyError.unreadableMetadata
        }
        return parsed
    }

    /// A file saved by a Windows editor may start with a UTF-8 byte-order mark.
    private static func withoutBom(_ data: Data) -> Data {
        return data.starts(with: [0xEF, 0xBB, 0xBF]) ? data.dropFirst(3) : data
    }
}

enum TurkifyError: Error {
    case invalidBody
    case invalidName
    case notFound
    case conflict
    case unreadableMetadata
}

extension TurkifyError: LocalizedError {
    var errorDescription: String? {
        switch self {
        case .unreadableMetadata:
            return "Müzik kayıt dosyası okunamadı; üzerine yazılmadı."
        default:
            return nil
        }
    }
}
