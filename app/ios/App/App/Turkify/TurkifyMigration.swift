import Foundation

/// Format migration for the tracks already on the phone.
///
/// Same contract as the desktop's `/api/codec-migration` and Android's
/// `TurkifyMigration`: a persisted job file, `start`/`retry`/`dismiss` actions
/// and a status shape the existing hook already renders - so no web change was
/// needed.
///
/// Two deliberate simplifications, both reported honestly instead of answering
/// 501:
///
///  - Only `aac` migrates. The phone's own downloader writes AAC/M4A and
///    nothing else, so an opus migration has no engine here; asking for it is
///    refused with the same message downloads already use.
///  - Format match is decided by file extension (.m4a counts as migrated).
///    The desktop inspects codecs with ffprobe, which the phone does not ship.
final class TurkifyMigration {

    static let shared = TurkifyMigration()

    static let jobFileName = ".turkify-codec-migration.json"
    static let stagingDirName = ".turkify-codec-staging"
    private static let minReplacementBytes = 1_024
    private static let maxReplacementBytes = 80 * 1024 * 1024

    enum MigrationError: Error {
        case conflict(String)
        case badState(String)
        case invalidFormat(String)
    }

    private let lock = NSLock()
    private var running = false
    private let workerQueue = DispatchQueue(label: "turkify.migration", qos: .utility)

    private init() {}

    // MARK: - Actions

    /// Current job for GET; resumes a run orphaned by a restart.
    func status(storage: TurkifyStorage) throws -> [String: Any]? {
        let job = try readJob(storage)
        if let job = job, (job["state"] as? String) == "running" {
            lock.lock()
            startWorkerLocked(job["id"] as? String ?? "", storage: storage)
            lock.unlock()
        }
        return job
    }

    func start(format: String, storage: TurkifyStorage) throws -> [String: Any] {
        guard format == "aac" || format == "opus" else {
            throw MigrationError.badState("Format dönüştürme kaydı okunamadı.")
        }
        if format == "opus" {
            throw MigrationError.invalidFormat("iOS paketi indirmeleri AAC/M4A olarak saklar.")
        }

        lock.lock()
        defer { lock.unlock() }
        if running { throw MigrationError.conflict("Başka bir format dönüştürme işlemi zaten devam ediyor.") }
        let existing = try readJob(storage)
        if let existing = existing, (existing["state"] as? String) == "running" {
            throw MigrationError.conflict("Başka bir format dönüştürme işlemi zaten devam ediyor.")
        }

        let metadata = storage.metaSnapshot()
        let files = audioFiles(storage)
        var tracks: [[String: Any]] = []
        for fileName in files {
            guard let entry = metadata[fileName] as? [String: Any] else { continue }
            let libraryId = entry["libraryId"] as? String ?? ""
            let origin = entry["origin"] as? String ?? ""
            let externalId = entry["externalId"] as? String ?? ""
            if libraryId.isEmpty || (origin != "spotify" && origin != "youtube") || externalId.isEmpty {
                continue
            }
            tracks.append([
                "libraryId": libraryId,
                "title": entry["title"] as? String ?? fileName,
                "artist": entry["artist"] as? String ?? "",
                "origin": origin,
                "externalId": externalId,
                "oldFileName": fileName,
                "state": "pending",
            ])
        }

        let now = Int64(Date().timeIntervalSince1970 * 1000)
        var job: [String: Any] = [
            "version": 1,
            "id": UUID().uuidString,
            "format": format,
            "state": "running",
            "createdAt": now,
            "updatedAt": now,
            "manualCount": max(0, files.count - tracks.count),
            "tracks": tracks,
            "currentTitle": NSNull(),
        ]
        // Files an earlier run could not delete stay on the list: only the job
        // that named them is being replaced here.
        if let orphans = existing?["orphans"] as? [Any], !orphans.isEmpty {
            job["orphans"] = orphans
        }
        save(storage, job)
        startWorkerLocked(job["id"] as? String ?? "", storage: storage)
        return TurkifyMigration.statusView(job)
    }

    func retry(id: String, storage: TurkifyStorage) throws -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        if running { throw MigrationError.conflict("Başka bir format dönüştürme işlemi zaten devam ediyor.") }
        guard var job = try readJob(storage), (job["id"] as? String) == id else {
            throw MigrationError.badState("Format dönüştürme kaydı okunamadı.")
        }
        if (job["state"] as? String) == "running" {
            throw MigrationError.conflict("Başka bir format dönüştürme işlemi zaten devam ediyor.")
        }
        var tracks = job["tracks"] as? [[String: Any]] ?? []
        for index in tracks.indices where (tracks[index]["state"] as? String) == "failed" {
            tracks[index]["state"] = "pending"
            tracks[index].removeValue(forKey: "error")
        }
        job["tracks"] = tracks
        job["state"] = "running"
        job.removeValue(forKey: "currentTitle")
        save(storage, job)
        startWorkerLocked(job["id"] as? String ?? "", storage: storage)
        return TurkifyMigration.statusView(job)
    }

    /// Returns nothing on success, mirroring the desktop's `{job: null}`.
    func dismiss(id: String, storage: TurkifyStorage) throws {
        lock.lock()
        defer { lock.unlock() }
        if running { throw MigrationError.conflict("Başka bir format dönüştürme işlemi zaten devam ediyor.") }
        guard let job = try readJob(storage), (job["id"] as? String) == id else {
            throw MigrationError.badState("Format dönüştürme kaydı okunamadı.")
        }
        if (job["state"] as? String) == "running" {
            throw MigrationError.conflict("Başka bir format dönüştürme işlemi zaten devam ediyor.")
        }
        deleteRecursively(stagingDir(storage, id: id))
        // Closing the report is the last cleanup the list can get; without this
        // the leftovers would lose their name here and stay forever.
        deleteOrphans(storage, job)
        if let file = jobFile(storage) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    // MARK: - Worker

    /// Starts the worker when it is idle. The caller must already hold `lock`:
    /// `start` and `retry` reach it with the lock taken, and taking it again
    /// here would deadlock an `NSLock`.
    private func startWorkerLocked(_ id: String, storage: TurkifyStorage) {
        if running { return }
        running = true
        workerQueue.async { [weak self] in
            self?.run(id, storage: storage)
        }
    }

    private func run(_ id: String, storage: TurkifyStorage) {
        defer {
            lock.lock()
            running = false
            lock.unlock()
        }
        while true {
            guard var job = try? readJob(storage), (job["id"] as? String) == id else { return }
            // Files an earlier track could not delete are retried before every
            // download; the pass before "completed" is the last one.
            pruneOrphans(storage, &job)
            guard let next = firstPending(job) else {
                job["state"] = "completed"
                job.removeValue(forKey: "currentTitle")
                save(storage, job)
                deleteRecursively(stagingDir(storage, id: id))
                return
            }
            do {
                try processTrack(storage, &job, next)
            } catch {
                failTrack(storage, &job, next, code: "download_failed")
            }
        }
    }

    /// First non-terminal track, or nil when the job is drained.
    private func firstPending(_ job: [String: Any]) -> [String: Any]? {
        let tracks = job["tracks"] as? [[String: Any]] ?? []
        return tracks.first { !isTerminal($0["state"] as? String) }
    }

    private func isTerminal(_ state: String?) -> Bool {
        state == "completed" || state == "skipped" || state == "failed"
    }

    private func processTrack(_ storage: TurkifyStorage, _ job: inout [String: Any],
                              _ track: [String: Any]) throws {
        let oldFileName = track["oldFileName"] as? String ?? ""
        let origin = track["origin"] as? String ?? ""
        let externalId = track["externalId"] as? String ?? ""
        let title = track["title"] as? String ?? oldFileName
        let libraryId = track["libraryId"] as? String ?? ""

        if isMigratedExtension(oldFileName) {
            updateTrack(&job, id: libraryId) { entry in
                entry["state"] = "skipped"
                entry.removeValue(forKey: "error")
            }
            job.removeValue(forKey: "currentTitle")
            save(storage, job)
            return
        }

        // The record already moved to a migrated file and only the job file
        // lost track of it (a save that failed, a run the app was killed in the
        // middle of). Downloading again would end where it ended last time:
        // replaceTrackMeta's "Eski kayıt bulunamadı.", the fresh copy dropped
        // and the track back in metadata_failed - a whole download per retry,
        // forever. The replacement is on the phone already, so only the
        // leftover bookkeeping is left to do.
        if alreadyMigrated(storage, track) {
            finishTrack(storage, &job, track)
            return
        }

        let staging = stagingDir(storage, id: job["id"] as? String ?? "")
        deleteRecursively(staging)
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true)

        updateTrack(&job, id: libraryId) { entry in
            entry["state"] = "downloading"
            entry.removeValue(forKey: "error")
        }
        job["currentTitle"] = title
        save(storage, job)

        let downloadedName: String
        do {
            downloadedName = try downloadOne(storage, origin: origin, externalId: externalId,
                                             title: title, artist: track["artist"] as? String ?? "",
                                             staging: staging)
        } catch {
            deleteRecursively(staging)
            failTrack(storage, &job, track, code: "download_failed")
            return
        }

        let downloaded = staging.appendingPathComponent(downloadedName)
        let size = (try? FileManager.default.attributesOfItem(atPath: downloaded.path)[.size] as? Int) ?? 0
        if !FileManager.default.fileExists(atPath: downloaded.path)
            || size < TurkifyMigration.minReplacementBytes
            || size > TurkifyMigration.maxReplacementBytes
            || !isMigratedExtension(downloadedName) {
            try? FileManager.default.removeItem(at: downloaded)
            deleteRecursively(staging)
            failTrack(storage, &job, track, code: "invalid_replacement")
            return
        }

        let replacementName = try chooseReplacementName(storage, oldFileName: oldFileName)
        guard let replacement = storage.safeChild(replacementName) else {
            try? FileManager.default.removeItem(at: downloaded)
            deleteRecursively(staging)
            failTrack(storage, &job, track, code: "invalid_replacement")
            return
        }
        do {
            try? FileManager.default.removeItem(at: replacement)
            try FileManager.default.moveItem(at: downloaded, to: replacement)
        } catch {
            try? FileManager.default.removeItem(at: downloaded)
            deleteRecursively(staging)
            failTrack(storage, &job, track, code: "invalid_replacement")
            return
        }
        deleteRecursively(staging)

        do {
            try storage.replaceTrackMeta(oldFileName, replacementName, libraryId)
        } catch {
            try? FileManager.default.removeItem(at: replacement)
            failTrack(storage, &job, track, code: "metadata_failed")
            return
        }

        finishTrack(storage, &job, track)
    }

    /// True when this track's record already moved to a migrated file.
    ///
    /// The shape `replaceTrackMeta` leaves behind: the old name is gone from
    /// the metadata, another entry carries this track's library id under a
    /// migrated extension, and that file is really on the phone. Anything short
    /// of that is not taken as migrated - the download runs again, because only
    /// the real record can be renamed onto.
    private func alreadyMigrated(_ storage: TurkifyStorage, _ track: [String: Any]) -> Bool {
        let oldFileName = track["oldFileName"] as? String ?? ""
        let libraryId = track["libraryId"] as? String ?? ""
        if oldFileName.isEmpty || libraryId.isEmpty { return false }
        let metadata = storage.metaSnapshot()
        if metadata[oldFileName] != nil { return false }
        for (fileName, value) in metadata where fileName != oldFileName {
            guard let entry = value as? [String: Any],
                  (entry["libraryId"] as? String ?? "") == libraryId,
                  isMigratedExtension(fileName),
                  let file = storage.safeChild(fileName),
                  FileManager.default.fileExists(atPath: file.path) else { continue }
            return true
        }
        return false
    }

    /// The bookkeeping that follows the record onto its new file: the old copy
    /// goes where the phone allows it, otherwise the leftover is reported as a
    /// warning and remembered for the next pass.
    private func finishTrack(_ storage: TurkifyStorage, _ job: inout [String: Any], _ track: [String: Any]) {
        let oldFileName = track["oldFileName"] as? String ?? ""
        let libraryId = track["libraryId"] as? String ?? ""
        var warning: [String: Any]?
        if let oldAudio = storage.safeChild(oldFileName), FileManager.default.fileExists(atPath: oldAudio.path) {
            do {
                try FileManager.default.removeItem(at: oldAudio)
            } catch {
                // The record already points at the replacement, so a delete the
                // phone refuses (a player still holding it, a missing
                // permission) must not turn a track that really migrated into a
                // failure: it finishes, the leftover is reported as a warning
                // and the next pass tries the delete again.
                warning = trackWarning(track, code: "cleanup_failed")
                queueOrphan(&job, fileName: oldFileName)
            }
        }
        updateTrack(&job, id: libraryId) { entry in
            if let warning = warning {
                entry["warning"] = warning
            } else {
                entry.removeValue(forKey: "warning")
            }
            entry["state"] = "completed"
            entry.removeValue(forKey: "error")
        }
        job.removeValue(forKey: "currentTitle")
        save(storage, job)
    }

    /// Remembers a file the phone would not delete yet.
    private func queueOrphan(_ job: inout [String: Any], fileName: String) {
        var orphans = job["orphans"] as? [String] ?? []
        if !orphans.contains(fileName) { orphans.append(fileName) }
        job["orphans"] = orphans
    }

    /// Retries the deletes the phone refused earlier.
    ///
    /// A leftover usually goes as soon as whatever held it lets go, so it is
    /// tried again before every track and forgotten the moment it is gone. A
    /// name a fresh download has taken over is dropped from the list instead of
    /// deleted: the migration is done with it, the library is not.
    private func pruneOrphans(_ storage: TurkifyStorage, _ job: inout [String: Any]) {
        guard let queued = job["orphans"] as? [String], !queued.isEmpty else { return }
        let metadata = storage.metaSnapshot()
        var left: [String] = []
        var cleared = false
        for fileName in queued {
            let file = TurkifySupport.safePulledAudioFileName(fileName) == nil
                ? nil : storage.safeChild(fileName)
            let exists = file.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
            let retaken = exists && metadata[fileName] != nil
            let gone: Bool
            if retaken || file == nil || !exists {
                gone = true
            } else {
                gone = (try? FileManager.default.removeItem(at: file!)) != nil
            }
            if !gone {
                left.append(fileName)
                continue
            }
            cleared = true
            clearWarning(&job, fileName: fileName)
        }
        if !cleared { return }
        if left.isEmpty {
            job.removeValue(forKey: "orphans")
        } else {
            job["orphans"] = left
        }
        save(storage, job)
    }

    /// The leftover is gone, so the track stops carrying its warning.
    private func clearWarning(_ job: inout [String: Any], fileName: String) {
        guard var tracks = job["tracks"] as? [[String: Any]] else { return }
        for index in tracks.indices where (tracks[index]["oldFileName"] as? String) == fileName {
            tracks[index].removeValue(forKey: "warning")
        }
        job["tracks"] = tracks
    }

    /// The last try: closing the job deletes what it still lists. A name the
    /// library has taken over again is left alone, like in `pruneOrphans`.
    private func deleteOrphans(_ storage: TurkifyStorage, _ job: [String: Any]) {
        guard let queued = job["orphans"] as? [String], !queued.isEmpty else { return }
        let metadata = storage.metaSnapshot()
        for fileName in queued {
            guard TurkifySupport.safePulledAudioFileName(fileName) != nil,
                  let file = storage.safeChild(fileName),
                  FileManager.default.fileExists(atPath: file.path),
                  metadata[fileName] == nil else { continue }
            try? FileManager.default.removeItem(at: file)
        }
    }

    /// Re-downloads one track into the staging dir; returns the plain file name.
    private func downloadOne(_ storage: TurkifyStorage, origin: String, externalId: String,
                             title: String, artist: String, staging: URL) throws -> String {
        let outcome: TurkifyPython.Outcome
        if origin == "youtube" {
            let videoId = externalId.hasPrefix("youtube-")
                ? String(externalId.dropFirst("youtube-".count)) : ""
            guard !videoId.isEmpty else { throw MigrationError.badState("Geçersiz kayıt.") }
            outcome = TurkifyPython.shared.downloadAudio(
                url: "https://www.youtube.com/watch?v=\(videoId)",
                title: title, directory: staging.path, progressPath: "", format: "aac")
        } else if origin == "spotify" {
            let query = "\(title) \(artist)".trimmingCharacters(in: .whitespaces)
            guard !query.isEmpty else { throw MigrationError.badState("Geçersiz kayıt.") }
            outcome = TurkifyPython.shared.downloadSearch(
                query: query, title: title, directory: staging.path,
                progressPath: "", format: "aac", expectedDuration: 0)
        } else {
            throw MigrationError.badState("Geçersiz kayıt.")
        }

        switch outcome {
        case .failed(let message):
            throw MigrationError.badState(message)
        case .ok(let json):
            let result = TurkifySupport.parseObject(json)
            guard let safe = TurkifySupport.safeAudioFileName(result["fileName"] as? String) else {
                throw MigrationError.badState("İndirici beklenmeyen dosya adı döndü.")
            }
            return safe
        }
    }

    private func failTrack(_ storage: TurkifyStorage, _ job: inout [String: Any],
                           _ track: [String: Any], code: String) {
        let libraryId = track["libraryId"] as? String ?? ""
        updateTrack(&job, id: libraryId) { entry in
            entry["state"] = "failed"
            entry["error"] = trackWarning(track, code: code)
        }
        job.removeValue(forKey: "currentTitle")
        save(storage, job)
    }

    /// Applies a change to one track inside the job, keyed by library id.
    private func updateTrack(_ job: inout [String: Any], id: String,
                             _ change: (inout [String: Any]) -> Void) {
        guard var tracks = job["tracks"] as? [[String: Any]] else { return }
        for index in tracks.indices where (tracks[index]["libraryId"] as? String) == id {
            change(&tracks[index])
        }
        job["tracks"] = tracks
    }

    /// The problem shape failures and warnings share, so the page reads both alike.
    private func trackWarning(_ track: [String: Any], code: String) -> [String: Any] {
        return [
            "libraryId": track["libraryId"] as? String ?? "",
            "title": track["title"] as? String ?? "",
            "code": code,
            "message": failureMessage(code),
        ]
    }

    private func failureMessage(_ code: String) -> String {
        switch code {
        case "download_failed": return "Kaynak indirilemedi."
        case "invalid_replacement": return "İndirilen yeni dosya doğrulanamadı."
        case "metadata_failed": return "Şarkı bilgileri güvenli biçimde güncellenemedi."
        case "cleanup_failed": return "Eski dosya güvenli biçimde kaldırılamadı."
        default: return "Dönüştürme başarısız."
        }
    }

    private func isMigratedExtension(_ fileName: String) -> Bool {
        guard let dot = fileName.lastIndex(of: "."), dot != fileName.startIndex else { return false }
        let ext = fileName[dot...].lowercased()
        return ext == ".m4a" || ext == ".aac" || ext == ".mp4"
    }

    private func chooseReplacementName(_ storage: TurkifyStorage, oldFileName: String) throws -> String {
        let stem: String
        if let dot = oldFileName.lastIndex(of: "."), dot != oldFileName.startIndex {
            stem = String(oldFileName[..<dot])
        } else {
            stem = oldFileName
        }
        for index in 0..<10_000 {
            let candidate = stem + (index == 0 ? "" : " (\(index + 1))") + ".m4a"
            if candidate == oldFileName { continue }
            guard let probe = storage.safeChild(candidate) else { continue }
            if !FileManager.default.fileExists(atPath: probe.path) { return candidate }
        }
        throw MigrationError.badState("Yedek ad bulunamadı.")
    }

    private func audioFiles(_ storage: TurkifyStorage) -> [String] {
        let entries = (try? FileManager.default.contentsOfDirectory(
            at: storage.musicDirectory,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles])) ?? []
        return entries.compactMap { entry -> String? in
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: entry.path, isDirectory: &isDirectory),
                  !isDirectory.boolValue,
                  !entry.lastPathComponent.hasPrefix("."),
                  TurkifySupport.safePulledAudioFileName(entry.lastPathComponent) != nil else {
                return nil
            }
            return entry.lastPathComponent
        }
    }

    // MARK: - Wire view

    /// Wire view of a stored job; what GET and the action replies carry.
    static func statusView(_ job: [String: Any]) -> [String: Any] {
        let tracks = job["tracks"] as? [[String: Any]] ?? []
        let total = tracks.count
        var completed = 0
        var succeeded = 0
        var skipped = 0
        var failures: [[String: Any]] = []
        // Work left behind - a file the phone would not delete yet. Not a
        // failure: the track plays from its replacement, the copy is retried.
        var warnings: [[String: Any]] = []
        for track in tracks {
            let state = track["state"] as? String
            if state == "completed" || state == "skipped" || state == "failed" { completed += 1 }
            if state == "completed" { succeeded += 1 }
            if state == "skipped" { skipped += 1 }
            if let error = track["error"] as? [String: Any] { failures.append(error) }
            if let warning = track["warning"] as? [String: Any] { warnings.append(warning) }
        }
        // Return a detached view: the stored job keeps its own counters fresh
        // on every save, the public shape only for the wire.
        var view = job
        view["total"] = total
        view["completed"] = completed
        view["succeeded"] = succeeded
        view["skipped"] = skipped
        view["failed"] = failures.count
        view["percent"] = total == 0 ? 100 : (completed * 100) / total
        view["failures"] = failures
        view["warnings"] = warnings
        if view["currentTitle"] == nil { view["currentTitle"] = NSNull() }
        if view["manualCount"] == nil { view["manualCount"] = 0 }
        return view
    }

    // MARK: - Job file

    private func jobFile(_ storage: TurkifyStorage) -> URL? {
        return storage.safeChild(TurkifyMigration.jobFileName)
    }

    private func stagingDir(_ storage: TurkifyStorage, id: String) -> URL {
        let root = storage.musicDirectory
            .appendingPathComponent(TurkifyMigration.stagingDirName)
            .appendingPathComponent(safeSegment(id))
        return root
    }

    private func safeSegment(_ id: String) -> String {
        var clean = ""
        for character in id.prefix(64) {
            if character.isLetter && character.isASCII || character.isNumber && character.isASCII
                || character == "-" || character == "_" {
                clean.append(character)
            } else {
                clean.append("_")
            }
        }
        return clean.isEmpty ? "job" : clean
    }

    private func readJob(_ storage: TurkifyStorage) throws -> [String: Any]? {
        guard let file = jobFile(storage), FileManager.default.fileExists(atPath: file.path) else {
            return nil
        }
        guard let data = try? Data(contentsOf: file),
              let job = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw MigrationError.badState("Format dönüştürme kaydı okunamadı.")
        }
        guard (job["version"] as? Int) == 1,
              !(job["id"] as? String ?? "").isEmpty,
              (job["format"] as? String) == "aac" || (job["format"] as? String) == "opus",
              (job["state"] as? String) == "running" || (job["state"] as? String) == "completed",
              (job["tracks"] as? [[String: Any]]) != nil else {
            throw MigrationError.badState("Format dönüştürme kaydı okunamadı.")
        }
        return job
    }

    private func save(_ storage: TurkifyStorage, _ job: [String: Any]) {
        guard let target = jobFile(storage) else { return }
        let text = TurkifySupport.jsonString(job)
        do {
            try storage.writeAtomically(target, data: text.data(using: .utf8) ?? Data())
        } catch {
            // Status persistence is best-effort; the in-memory job continues.
        }
    }

    private func deleteRecursively(_ url: URL) {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        try? FileManager.default.removeItem(at: url)
    }
}
